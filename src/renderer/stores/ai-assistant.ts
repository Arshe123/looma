import { defineStore } from 'pinia'
import type { AgentEvent, AgentPendingFileReview, AgentSource } from '../../shared/types/agent-events'
import type { AgentContextUsage } from '../../shared/types/agent-context'
import { getChatContextLimits } from '../../shared/utils/app-settings'
import { serializeAgentUserInput, snapshotAgentReferences, type AgentReference } from '../../shared/utils/agent-references'
import { useSettingsStore } from './settings'
import { useWorkspaceStore } from './workspace'
import type { AiAssistantMessage, AiAssistantTimelineStep } from './workspace'
import {
  applyRagTimelineEvent,
  createIndexTimeline,
  failAiTimelineStep,
  formatAiRuntimeError,
} from '../components/ai/aiTimeline'
import { foldAgentState } from '../../shared/utils/agent-event-projections'
import { projectMemoryUpdates } from '../../shared/utils/agent-memory-net'
import { isArtifactBackedFilePatchBridgeInterruption, projectAgentDisplayEvents, projectAgentRunView } from './agent-event-view'
import {
  flattenAgentHistoryForSummary,
  normalizeAgentConversationHistory,
  type AgentHistoryMessage,
} from './agent-history'

type RagSourcePayload = {
  score: number | null
  text: string
  metadata: Record<string, unknown>
}

type RagStreamEventPayload =
  | { requestId: string; type: 'timeline'; stepId?: string; status?: 'pending' | 'active' | 'completed' | 'error'; title?: string; description?: string; detail?: string; outputs?: unknown[]; step?: Record<string, unknown> }
  | { requestId: string; type: 'progress'; stepId: string; current: number; total?: number; message?: string }
  | { requestId: string; type: 'delta'; text: string }
  | { requestId: string; type: 'sources'; sources: RagSourcePayload[] }
  | { requestId: string; type: 'done'; result?: Record<string, unknown>; status?: string; document_count?: number; exists?: boolean; persist_dir?: string }
  | { requestId: string; type: 'error'; error: string; stepId?: string }

type AiIndexStreamState = {
  requestId: string
  workspaceId: string
  conversationId: string
  messageId: number
  timeline: AiAssistantTimelineStep[]
  status: 'starting' | 'streaming' | 'done' | 'error' | 'cancelled'
  startedAt: number
  error?: string
}

type AiIndexResultState = {
  exists: boolean
  documentCount: number
}

type AgentToolName = 'rag_search' | 'workspace_list' | 'workspace_search' | 'file_read' | 'file_patch' | 'user_profile_read' | 'user_profile_update' | 'workspace_memory_read' | 'workspace_memory_update'

export type AgentRecoveryState = {
  recoverable: boolean
  checkpointAvailable: boolean
  reason: string
  resuming?: boolean
  continuedToRunId?: string
}

export type AgentApprovalState = {
  approvalId: string
  stepId: string
  path: string
  operation: 'create' | 'update'
  diff: string
  requestedAt: string
  deadlineAt: string
  status: 'pending' | 'resolving' | 'approved' | 'rejected' | 'expired' | 'cancelled' | 'error'
  error?: string
}

export type PendingFileReviewState = AgentPendingFileReview & {
  status: 'pending' | 'resolving' | 'error'
  error?: string
}

type AgentStreamEventData =
  | { requestId: string; type: 'memory_updated'; runId: string }
  | { requestId: string; type: 'run_started'; runId: string; startedAt: string }
  | { requestId: string; type: 'timeline'; runId: string; step: number; stepId: string; status: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled'; summary: string }
  | { requestId: string; type: 'tool_call'; runId: string; step: number; stepId: string; callId: string; tool: AgentToolName; arguments: Record<string, unknown>; thought_summary: string }
  | { requestId: string; type: 'tool_result'; runId: string; step: number; stepId: string; callId: string; result: Record<string, any> }
  | { requestId: string; type: 'approval_required'; runId: string; step: number; stepId: string; callId: string; approvalId: string; tool: 'file_patch'; proposal: { path: string; operation: 'create' | 'update'; unified_diff: string }; requestedAt: string; deadlineAt: string }
  | { requestId: string; type: 'approval_resolved'; runId: string; step: number; stepId: string; callId: string; approvalId: string; resolution: { status: 'approved' | 'rejected' | 'expired' | 'cancelled'; reason?: string | null; applied?: boolean | null } }
  | { requestId: string; type: 'sources'; runId: string; sources: Array<Record<string, unknown>> }
  | { requestId: string; type: 'delta'; runId: string; text: string; content: string }
  | { requestId: string; type: 'done'; runId: string; status: 'completed' | 'cancelled'; answer?: string }
  | { requestId: string; type: 'usage_updated'; runId: string; operationId: string; phase: 'decision' | 'tool' | 'finalization' | 'continuation'; provider?: string | null; model?: string | null; inputTokens?: number | null; outputTokens?: number | null; totalTokens?: number | null; latencyMs: number; cost?: { amount: number; currency: 'USD'; estimated: boolean } | null }
  | ({ requestId: string; type: 'context_usage'; runId: string } & AgentContextUsage)
  | { requestId: string; type: 'continuation_created' | 'run_interrupted' | 'recovery_failed'; runId: string; parentRunId?: string; reason?: string; message?: string }
  | { requestId: string; type: 'error'; runId: string; error: { code: string; message: string; technical_detail?: string | null; retryable: boolean } }

type AgentStreamEventPayload = AgentStreamEventData & {
  agentEvents?: AgentEvent[]
  agentSources?: AgentSource[]
}

type AgentConversationRunState = {
  requestId: string
  taskId?: string
  runId?: string
  workspaceId: string
  conversationId: string
  assistantMessageId: number
  assistantText: string
  status: 'starting' | 'streaming' | 'cancelling'
  startedAt: number
  approvalResolutionInFlight: Record<string, boolean>
}

type ConversationPreparingState = {
  workspaceId: string
  cancelled: boolean
}

const compactText = (value: unknown, maxLength: number) => (
  typeof value === 'string' ? value.trim().slice(0, maxLength) : ''
)

const getAgentDisplayMessageKey = (conversationId: string, messageId: number) => `${conversationId}:${messageId}`

const estimateTokenCount = (text: string) => {
  const normalized = text.trim()
  if (!normalized) return 0
  const cjkChars = normalized.match(/[\u3400-\u9fff\uf900-\ufaff]/g)?.length ?? 0
  const nonCjkText = normalized.replace(/[\u3400-\u9fff\uf900-\ufaff]/g, ' ')
  const asciiTokenEstimate = Math.ceil(nonCjkText.replace(/\s+/g, ' ').trim().length / 4)
  return Math.max(1, cjkChars + asciiTokenEstimate)
}

const estimateMessageTokens = (message: AgentHistoryMessage) => {
  const toolMetadata = message.tool_calls?.length
    ? JSON.stringify(message.tool_calls)
    : `${message.name || ''}${message.tool_call_id || ''}`
  return estimateTokenCount(`${message.content}${toolMetadata}`) + 4
}

// Matches normalizeAgentRunOptions in main, including JSON escaping and metadata.
const MAX_AGENT_INPUT_CHARS = 32_000

const getEstimatedAgentInputLimit = ({ contextWindowTokens, maxInputTokens, maxOutputTokens }: ReturnType<typeof getChatContextLimits>) => {
  const reserve = maxOutputTokens ?? Math.min(4096, Math.max(1, Math.floor(contextWindowTokens / 4)))
  return Math.min(contextWindowTokens - Math.min(reserve, Math.max(1, contextWindowTokens - 1)), maxInputTokens ?? Infinity)
}

const CONVERSATION_SUMMARY_PREFIX = '系统：已压缩早期对话'
const CONVERSATION_SUMMARY_PENDING_TEXT = '系统：正在压缩早期对话，请稍候...'
const CONVERSATION_SUMMARY_MAX_CHARS = 1200

const isConversationSummaryMessage = (message: AiAssistantMessage) =>
  message.role === 'system' && message.text.trim().startsWith(CONVERSATION_SUMMARY_PREFIX)

const getConversationSummaryContent = (text: string) => {
  const value = text.trim()
  const divider = value.indexOf('\n\n')
  return divider >= 0 ? value.slice(divider + 2).trim() : value.replace(CONVERSATION_SUMMARY_PREFIX, '').trim()
}

const getConversationSummaryTurnIndex = (text: string) => {
  const match = text.match(/已总结至第\s*(\d+)\s*次用户对话/)
  return match ? Number(match[1]) : 0
}

const findLatestConversationSummaryIndex = (sourceMessages: AiAssistantMessage[]) => {
  for (let index = sourceMessages.length - 1; index >= 0; index -= 1) {
    if (isConversationSummaryMessage(sourceMessages[index])) return index
  }
  return -1
}

const countUserTurns = (history: AgentHistoryMessage[]) => history.filter((message) => message.role === 'user').length

const selectBudgetedHistory = (messages: AgentHistoryMessage[], maxTokens: number, summary?: AgentHistoryMessage) => {
  const summaryTokens = summary ? estimateMessageTokens(summary) : 0
  const prefix = summaryTokens <= maxTokens ? summary : undefined
  let tokens = prefix ? summaryTokens : 0
  let end = messages.length
  while (end > 0) {
    let start = end - 1
    // Summary boundaries are user-turn ordinals, so never split a question
    // from its answer or the tool exchanges belonging to that answer.
    while (start > 0 && messages[start].role !== 'user') start -= 1
    const group = messages.slice(start, end)
    const nextTokens = group.reduce((sum, message) => sum + estimateMessageTokens(message), tokens)
    if (nextTokens > maxTokens) break
    tokens = nextTokens
    end = start
  }
  return [...(prefix ? [prefix] : []), ...messages.slice(end)]
}

const EMPTY_AGENT_ANSWER = 'Agent 没有返回可展示的回答。'

export const useAiAssistantStore = defineStore('aiAssistant', {
  state: () => ({
    indexStreamsByWorkspaceId: {} as Record<string, AiIndexStreamState>,
    indexRequestIdToWorkspaceId: {} as Record<string, string>,
    indexResultsByWorkspaceId: {} as Record<string, AiIndexResultState>,
    indexStatusRequestIdsByWorkspaceId: {} as Record<string, string>,
    subscribeIndexStreamEvents: null as null | (() => void),
    agentRunsByConversationId: {} as Record<string, AgentConversationRunState>,
    contextUsageByConversationId: {} as Record<string, AgentContextUsage>,
    agentRequestIdToConversationId: {} as Record<string, string>,
    agentEventsByMessageKey: {} as Record<string, AgentEvent[]>,
    agentHistoryByMessageKey: {} as Record<string, AgentHistoryMessage[]>,
    agentSourcesByMessageKey: {} as Record<string, AgentSource[]>,
    agentRecoveryByMessageKey: {} as Record<string, AgentRecoveryState>,
    subscribeAgentStreamEvents: null as null | (() => void),
    agentStartingConversationIds: {} as Record<string, ConversationPreparingState>,
    conversationTitleRequests: {} as Record<string, string>,
    pendingFileReviewsByWorkspaceId: {} as Record<string, PendingFileReviewState[]>,
  }),
  getters: {
    isBuildIndexDisabled: (state) => (workspaceId: string | null | undefined) => (
      !workspaceId || Boolean(
        state.indexStatusRequestIdsByWorkspaceId[workspaceId]
        || state.indexStreamsByWorkspaceId[workspaceId]
        || state.indexResultsByWorkspaceId[workspaceId]?.exists,
      )
    ),
    isConversationRunningAgent: (state) => (conversationId: string | null | undefined) => (
      Boolean(conversationId && (state.agentRunsByConversationId[conversationId] || state.agentStartingConversationIds[conversationId]))
    ),
    getConversationAgentRun: (state) => (conversationId: string | null | undefined) => (
      conversationId ? state.agentRunsByConversationId[conversationId] || null : null
    ),
    getConversationAgentApprovals: (state) => (conversationId: string | null | undefined) => {
      if (!conversationId) return []
      const run = state.agentRunsByConversationId[conversationId]
      if (!run) return []
      const key = getAgentDisplayMessageKey(conversationId, run.assistantMessageId)
      return projectAgentRunView(state.agentEventsByMessageKey[key] || [], state.agentSourcesByMessageKey[key] || [])
        .approvals.map((approval): AgentApprovalState => ({
          ...approval,
          status: run.approvalResolutionInFlight[approval.approvalId] ? 'resolving' : approval.status,
        }))
    },
    getWorkspacePendingFileReviews: (state) => (workspaceId: string | null | undefined) => (
      workspaceId ? state.pendingFileReviewsByWorkspaceId[workspaceId] || [] : []
    ),
    getPendingFileReview: (state) => (approvalId: string | null | undefined) => (
      approvalId
        ? Object.values(state.pendingFileReviewsByWorkspaceId).flat().find(item => item.approvalId === approvalId) || null
        : null
    ),
    getMessageAgentRecovery: (state) => (conversationId: string | null | undefined, messageId: number | undefined, runId?: string): AgentRecoveryState | null => {
      if (!conversationId || messageId === undefined || !runId) return null
      const key = getAgentDisplayMessageKey(conversationId, messageId)
      const events = state.agentEventsByMessageKey[key] || []
      if (isArtifactBackedFilePatchBridgeInterruption(events)) return null
      const projection = projectAgentRunView(events, state.agentSourcesByMessageKey[key] || [])
      if (!['failed', 'cancelled'].includes(projection.state.status)) return null
      const cached = state.agentRecoveryByMessageKey[key]
      if (cached) return cached
      return { recoverable: true, checkpointAvailable: false, reason: '将从已确认的事件和消息继续。' }
    },
    getMessageMemoryUpdates: (state) => (conversationId: string | null | undefined, messageId: number, runId?: string) => {
      if (!conversationId || !runId) return []
      const events = (state.agentEventsByMessageKey[getAgentDisplayMessageKey(conversationId, messageId)] || [])
        .filter(event => event.runId === runId)
      if (!['completed', 'failed', 'cancelled'].includes(foldAgentState(events).status)) return []
      return projectMemoryUpdates(events).map(update => {
        const source = events.find(event => event.id === update.id)
        return source?.type === 'memory_updated' && source.payload.net ? { ...update, kind: source.payload.kind } : update
      })
    },
    getMessageAgentDisplayEvents: (state) => (conversationId: string | null | undefined, messageId: number | undefined) => {
      if (!conversationId || messageId === undefined) return []
      const key = getAgentDisplayMessageKey(conversationId, messageId)
      return projectAgentDisplayEvents(state.agentEventsByMessageKey[key] || [])
    },
    isWorkspaceIndexing: (state) => (workspaceId: string | null | undefined) => (
      Boolean(workspaceId && state.indexStreamsByWorkspaceId[workspaceId])
    ),
    getWorkspaceIndexStream: (state) => (workspaceId: string | null | undefined) => (
      workspaceId ? state.indexStreamsByWorkspaceId[workspaceId] || null : null
    ),
    getWorkspaceIndexResult: (state) => (workspaceId: string | null | undefined) => (
      workspaceId ? state.indexResultsByWorkspaceId[workspaceId] || null : null
    ),
  },
  actions: {
    createStreamRequestId() {
      return `${Date.now()}_${Math.random().toString(36).slice(2)}`
    },

    async refreshPendingFileReviews(workspaceId: string | null | undefined) {
      if (!workspaceId) return []
      const result = await (window as any).electronAPI.agent.listApprovals(workspaceId)
      if (!result?.success || !Array.isArray(result.data)) return this.pendingFileReviewsByWorkspaceId[workspaceId] || []
      const previous = new Map((this.pendingFileReviewsByWorkspaceId[workspaceId] || []).map(item => [item.approvalId, item]))
      this.pendingFileReviewsByWorkspaceId[workspaceId] = result.data.map((item: AgentPendingFileReview) => ({
        ...item,
        status: previous.get(item.approvalId)?.status === 'resolving' ? 'resolving' : 'pending',
      }))
      return this.pendingFileReviewsByWorkspaceId[workspaceId]
    },

    appendCanonicalAgentFacts(run: Pick<AgentConversationRunState, 'conversationId' | 'assistantMessageId' | 'runId'>, payload: AgentStreamEventPayload) {
      const key = getAgentDisplayMessageKey(run.conversationId, run.assistantMessageId)
      const existingEvents = this.agentEventsByMessageKey[key] || []
      const knownEventIds = new Set(existingEvents.map((event) => event.id))
      const nextEvents = (payload.agentEvents || []).filter((event) => event.runId === (run.runId || event.runId) && !knownEventIds.has(event.id))
      if (nextEvents.length) {
        this.agentEventsByMessageKey[key] = [...existingEvents, ...nextEvents].sort((a, b) => a.sequence - b.sequence)
        delete this.agentHistoryByMessageKey[key]
      }

      const existingSources = this.agentSourcesByMessageKey[key] || []
      const knownSourceIds = new Set(existingSources.map((source) => source.sourceId))
      const nextSources = (payload.agentSources || []).filter((source) => !knownSourceIds.has(source.sourceId))
      if (nextSources.length) this.agentSourcesByMessageKey[key] = [...existingSources, ...nextSources]
    },

    syncAgentProjection(run: AgentConversationRunState) {
      const key = getAgentDisplayMessageKey(run.conversationId, run.assistantMessageId)
      const projection = projectAgentRunView(this.agentEventsByMessageKey[key] || [], this.agentSourcesByMessageKey[key] || [])
      const status = projection.state.status === 'failed'
        ? 'error'
        : projection.state.status === 'cancelled'
          ? 'cancelled'
          : projection.state.status === 'completed'
            ? 'completed'
            : 'running'
      const workspaceStore = useWorkspaceStore()
      workspaceStore.updateAiAssistantMessageTimelineInConversation(run.conversationId, run.assistantMessageId, projection.timeline, { persist: false })
      workspaceStore.updateAiAssistantMessageMetaInConversation(run.conversationId, run.assistantMessageId, {
        taskId: run.taskId,
        runId: run.runId,
        agentSummary: {
          status,
          toolCallCount: projection.toolCallCount,
          sourceCount: projection.sourceCount,
          ...(projection.state.status === 'failed' ? { error: { message: projection.state.currentStep } } : {}),
        },
      }, { persist: false })
      return projection
    },

    async hydrateAgentHistory(workspaceId: string, conversations: Array<{ id: string; messages: AiAssistantMessage[] }>) {
      const workspaceStore = useWorkspaceStore()
      const activeWorkspaceAtStart = workspaceStore.activeWorkspaceId
      const isCurrentWorkspace = () => activeWorkspaceAtStart === null || workspaceStore.activeWorkspaceId === workspaceId
      const getRun = (window as any).electronAPI?.agent?.getRun
      const getRuns = (window as any).electronAPI?.agent?.getRuns
      if (typeof getRun !== 'function' && typeof getRuns !== 'function') return
      const entries = conversations.flatMap(conversation => conversation.messages
        .filter(message => message.mode === 'agent' && typeof message.runId === 'string' && Boolean(message.runId))
        .map(message => ({ conversationId: conversation.id, message })))
      const applyRunHistory = (conversationId: string, message: AiAssistantMessage, data: any) => {
        if (!isCurrentWorkspace() || !data) return
        const key = getAgentDisplayMessageKey(conversationId, message.id)
        this.agentEventsByMessageKey[key] = data.events
        this.agentHistoryByMessageKey[key] = (data.history || []).map((message: AgentHistoryMessage) => ({
          ...message, content: message.content ?? '',
        }))
        this.agentSourcesByMessageKey[key] = data.sources
        const projection = projectAgentRunView(data.events, data.sources)
        if (['failed', 'cancelled'].includes(projection.state.status) && !isArtifactBackedFilePatchBridgeInterruption(data.events)) {
          this.agentRecoveryByMessageKey[key] = data.recovery
        } else {
          delete this.agentRecoveryByMessageKey[key]
        }
        workspaceStore.updateAiAssistantMessageTimelineInConversation(conversationId, message.id, projection.timeline, {
          persist: false,
          touchConversation: false,
        })
        workspaceStore.updateAiAssistantMessageMetaInConversation(conversationId, message.id, {
          taskId: data.run.taskId,
          runId: data.run.id,
          agentSummary: {
            status: projection.state.status === 'failed'
              ? 'error'
              : projection.state.status === 'cancelled'
                ? 'cancelled'
                : projection.state.status === 'completed'
                  ? 'completed'
                  : 'running',
            toolCallCount: projection.toolCallCount,
            sourceCount: projection.sourceCount,
            ...(projection.state.status === 'failed' ? { error: { message: projection.state.currentStep } } : {}),
          },
        }, { persist: false, touchConversation: false })
      }

      if (typeof getRuns === 'function' && entries.length > 0) {
        const runIds = [...new Set(entries.map(({ message }) => message.runId as string))]
        const result = await getRuns(workspaceId, runIds)
        if (!isCurrentWorkspace()) return
        if (result?.success && result.data?.runs) {
          for (const { conversationId, message } of entries) {
            applyRunHistory(conversationId, message, result.data.runs[message.runId as string])
          }
          return
        }
      }

      if (typeof getRun !== 'function') return
      await Promise.all(entries.map(async ({ conversationId, message }) => {
        const result = await getRun(workspaceId, message.runId)
        if (!result?.success || !result.data) return
        applyRunHistory(conversationId, message, result.data)
      }))
    },

    async refreshAgentRunHistoryById(workspaceId: string, runId: string) {
      const workspaceStore = useWorkspaceStore()
      const conversation = workspaceStore.aiAssistant.conversations.find(item => (
        item.messages.some(message => message.runId === runId)
      ))
      if (!conversation) return
      await this.hydrateAgentHistory(workspaceId, [{
        id: conversation.id,
        messages: conversation.messages.filter(message => message.runId === runId),
      }])
    },

    ensureAgentStreamEventSubscription() {
      if (this.subscribeAgentStreamEvents) return
      this.subscribeAgentStreamEvents = (window as any).electronAPI.agent.runStream.onEvent((payload: AgentStreamEventPayload) => {
        this.handleAgentStreamEvent(payload)
      })
    },

    disposeAgentStreamEventSubscription() {
      this.subscribeAgentStreamEvents?.()
      this.subscribeAgentStreamEvents = null
    },

    ensureIndexStreamEventSubscription() {
      if (this.subscribeIndexStreamEvents) return
      this.subscribeIndexStreamEvents = (window as any).electronAPI.rag.indexStream.onEvent((payload: RagStreamEventPayload) => {
        this.handleIndexStreamEvent(payload)
      })
    },

    disposeIndexStreamEventSubscription() {
      this.subscribeIndexStreamEvents?.()
      this.subscribeIndexStreamEvents = null
    },

    setWorkspaceIndexResult(workspaceId: string, result: AiIndexResultState) {
      delete this.indexStatusRequestIdsByWorkspaceId[workspaceId]
      this.indexResultsByWorkspaceId[workspaceId] = result
    },

    async refreshWorkspaceIndexStatus(workspaceId: string | null | undefined) {
      if (!workspaceId) return
      const requestId = this.createStreamRequestId()
      this.indexStatusRequestIdsByWorkspaceId[workspaceId] = requestId
      try {
        const result = await window.electronAPI.rag.status(workspaceId)
        if (this.indexStatusRequestIdsByWorkspaceId[workspaceId] !== requestId) return
        if (!result.success) {
          console.warn(result.error || '检查索引状态失败。')
          return
        }
        this.setWorkspaceIndexResult(workspaceId, { exists: Boolean(result.data?.exists), documentCount: 0 })
      } catch (error) {
        if (this.indexStatusRequestIdsByWorkspaceId[workspaceId] === requestId) {
          console.warn('检查索引状态失败。', error)
        }
      } finally {
        if (this.indexStatusRequestIdsByWorkspaceId[workspaceId] === requestId) {
          delete this.indexStatusRequestIdsByWorkspaceId[workspaceId]
        }
      }
    },

    async startWorkspaceIndex(options: { workspaceId: string; conversationId?: string }) {
      if (!options.workspaceId) return { success: false, error: 'Workspace not found' }
      if (this.indexStreamsByWorkspaceId[options.workspaceId]) return { success: false, error: '当前工作空间正在建立索引，请等待完成。' }

      this.ensureIndexStreamEventSubscription()
      const conversationId = options.conversationId || useWorkspaceStore().ensureAiAssistantConversationForRequest()
      const messageId = useWorkspaceStore().appendAiAssistantMessageToConversation(conversationId, 'assistant', '正在建立当前工作空间索引...')
      if (!messageId) return { success: false, error: 'Index message could not be created' }

      const requestId = this.createStreamRequestId()
      const timeline = createIndexTimeline(Date.now())
      this.indexStreamsByWorkspaceId[options.workspaceId] = {
        requestId,
        workspaceId: options.workspaceId,
        conversationId,
        messageId,
        timeline,
        status: 'starting',
        startedAt: Date.now(),
      }
      this.indexRequestIdToWorkspaceId[requestId] = options.workspaceId
      useWorkspaceStore().updateAiAssistantMessageTimelineInConversation(conversationId, messageId, timeline, { persist: true })

      try {
        const result = await (window as any).electronAPI.rag.indexStream.start(requestId, options.workspaceId)
        if (!result.success) {
          this.failWorkspaceIndexStream(options.workspaceId, result.error || '建立索引失败。', 'validate-workspace')
          return { ...result, errorDisplayed: true }
        }
        const stream = this.indexStreamsByWorkspaceId[options.workspaceId]
        if (stream) stream.status = 'streaming'
        return { success: true }
      } catch (error: any) {
        const errorText = `建立索引失败：${error?.message ?? String(error)}`
        this.failWorkspaceIndexStream(options.workspaceId, errorText, 'validate-workspace')
        return { success: false, error: errorText, errorDisplayed: true }
      }
    },

    handleIndexStreamEvent(payload: RagStreamEventPayload) {
      const workspaceId = this.indexRequestIdToWorkspaceId[payload.requestId]
      if (!workspaceId) return
      const stream = this.indexStreamsByWorkspaceId[workspaceId]
      if (!stream || stream.requestId !== payload.requestId) return

      if (payload.type === 'timeline' || payload.type === 'progress') {
        stream.timeline = applyRagTimelineEvent(stream.timeline, payload as any)
        useWorkspaceStore().updateAiAssistantMessageTimelineInConversation(stream.conversationId, stream.messageId, stream.timeline, { persist: false })
        return
      }

      if (payload.type === 'done') {
        const result = payload.result || payload
        const count = typeof result.document_count === 'number' ? result.document_count : 0
        const exists = Boolean(result.exists) && count > 0
        this.setWorkspaceIndexResult(workspaceId, { exists, documentCount: count })
        useWorkspaceStore().updateAiAssistantMessageTextInConversation(
          stream.conversationId,
          stream.messageId,
          count === 0
            ? '当前工作空间没有可索引的文档，请添加 Markdown、文本或 PDF 文件后再建立索引。'
            : `索引已建立，共处理 ${count} 个文档。现在可以开始提问。`,
        )
        stream.status = 'done'
        delete this.indexRequestIdToWorkspaceId[stream.requestId]
        delete this.indexStreamsByWorkspaceId[workspaceId]
        return
      }

      if (payload.type === 'error') {
        this.failWorkspaceIndexStream(workspaceId, payload.error || '建立索引失败。', payload.stepId || 'verify-index')
      }
    },

    failWorkspaceIndexStream(workspaceId: string, error: string, stepId = 'verify-index') {
      const stream = this.indexStreamsByWorkspaceId[workspaceId]
      if (!stream) return
      const runtimeError = formatAiRuntimeError(error, '建立索引失败。')
      stream.timeline = failAiTimelineStep(stream.timeline, stepId, runtimeError.message, Date.now(), runtimeError.technicalDetail)
      useWorkspaceStore().updateAiAssistantMessageTimelineInConversation(stream.conversationId, stream.messageId, stream.timeline, { persist: true })
      useWorkspaceStore().updateAiAssistantMessageTextInConversation(stream.conversationId, stream.messageId, `建立索引失败：${runtimeError.message}`)
      this.setWorkspaceIndexResult(workspaceId, { exists: false, documentCount: 0 })
      stream.status = 'error'
      stream.error = runtimeError.message
      delete this.indexRequestIdToWorkspaceId[stream.requestId]
      delete this.indexStreamsByWorkspaceId[workspaceId]
    },


    async cancelWorkspaceIndex(workspaceId: string | null) {
      if (!workspaceId) return
      const stream = this.indexStreamsByWorkspaceId[workspaceId]
      if (!stream) return
      await (window as any).electronAPI.rag.indexStream.cancel(stream.requestId).catch(() => {})
      stream.status = 'cancelled'
      delete this.indexRequestIdToWorkspaceId[stream.requestId]
      delete this.indexStreamsByWorkspaceId[workspaceId]
    },

    async startAgentInConversation(options: { workspaceId: string; conversationId?: string; text: string; aiName: string; references?: AgentReference[] }) {
      const text = options.text.trim()
      if (!options.workspaceId || !text) return { success: false, error: '请打开工作空间并输入问题。' }

      let references: AgentReference[] | undefined
      try {
        references = snapshotAgentReferences(options.references)
      } catch (error) {
        return { success: false, error: error instanceof Error ? error.message : '引用格式无效。' }
      }
      const input = serializeAgentUserInput(text, references)
      if (input.length > MAX_AGENT_INPUT_CHARS) {
        return { success: false, error: '问题和引用合计过长，请缩短后重试。' }
      }
      const settingsStore = useSettingsStore()
      const currentInputTokens = estimateMessageTokens({ role: 'user', content: input })
      if (currentInputTokens > getEstimatedAgentInputLimit(getChatContextLimits(settingsStore.aiSettings.chat))) {
        return { success: false, error: '问题和引用预计超出当前模型的上下文预算，请缩短后重试。' }
      }

      const workspaceStore = useWorkspaceStore()
      const activeWorkspaceId = workspaceStore.activeWorkspaceId
      if (workspaceStore.isAiAssistantStateBlocked || (activeWorkspaceId && activeWorkspaceId !== options.workspaceId)) {
        return { success: false, error: '当前工作空间的会话不可用，请重新打开后重试。' }
      }

      this.ensureAgentStreamEventSubscription()
      const conversationId = options.conversationId || workspaceStore.ensureAiAssistantConversationForRequest()
      if (this.agentRunsByConversationId[conversationId] || this.agentStartingConversationIds[conversationId]) return { success: false, error: '当前会话已有 Agent 正在运行。' }

      const conversation = workspaceStore.getAiAssistantConversationById(conversationId)
      if (!conversation) return { success: false, error: '找不到该会话。' }
      const draftAtStart = conversation.draft
      const loadRequestId = workspaceStore.aiAssistantLoadRequestId
      this.agentStartingConversationIds[conversationId] = { workspaceId: options.workspaceId, cancelled: false }
      const preparing = this.agentStartingConversationIds[conversationId]
      const isPreparing = () => this.agentStartingConversationIds[conversationId] === preparing
      const isCancelled = () => !isPreparing() || preparing.cancelled
        || workspaceStore.activeWorkspaceId !== activeWorkspaceId
        || workspaceStore.aiAssistantLoadRequestId !== loadRequestId
        || workspaceStore.isAiAssistantStateBlocked
        || workspaceStore.getAiAssistantConversationById(conversationId) !== conversation

      let history: AgentHistoryMessage[]
      try {
        history = await this.buildConversationHistoryForRequest(conversationId, input)
      } catch (error: any) {
        const cancelled = isCancelled()
        if (isPreparing()) delete this.agentStartingConversationIds[conversationId]
        if (cancelled) {
          return { success: true, cancelled: true }
        }
        const runtimeError = formatAiRuntimeError(error?.message ?? String(error), '整理对话上下文失败。')
        return { success: false, error: runtimeError.message }
      }
      if (isCancelled()) {
        if (isPreparing()) delete this.agentStartingConversationIds[conversationId]
        return { success: true, cancelled: true }
      }
      const modelIdentity = {
        provider: settingsStore.aiSettings.chat.provider,
        model: settingsStore.aiSettings.chat.model,
        displayName: options.aiName,
      }
      // The sent message's checkpoint clears only the unchanged draft it consumed.
      if (draftAtStart.trim() === text && conversation.draft === draftAtStart) conversation.draft = ''
      workspaceStore.appendAiAssistantMessageToConversation(conversationId, 'user', text, undefined, { references })
      const assistantMessageId = workspaceStore.appendAiAssistantMessageToConversation(
        conversationId,
        'assistant',
        '',
        undefined,
        {
          aiName: options.aiName,
          mode: 'agent',
          modelIdentity,
          agentSummary: { status: 'running', toolCallCount: 0, sourceCount: 0 },
        },
      )
      if (!assistantMessageId) {
        delete this.agentStartingConversationIds[conversationId]
        return { success: false, error: '无法创建助手消息。' }
      }

      const requestId = this.createStreamRequestId()
      const startedAt = Date.now()
      delete this.contextUsageByConversationId[conversationId]
      this.agentRunsByConversationId[conversationId] = {
        requestId,
        workspaceId: options.workspaceId,
        conversationId,
        assistantMessageId,
        assistantText: '',
        status: 'starting',
        startedAt,
        approvalResolutionInFlight: {},
      }
      const messageKey = getAgentDisplayMessageKey(conversationId, assistantMessageId)
      this.agentEventsByMessageKey[messageKey] = []
      this.agentSourcesByMessageKey[messageKey] = []
      this.agentRequestIdToConversationId[requestId] = conversationId
      delete this.agentStartingConversationIds[conversationId]

      try {
        const result = await (window as any).electronAPI.agent.runStream.start(requestId, options.workspaceId, {
          conversationId,
          input,
          history,
        })
        if (!result.success) {
          this.failAgentConversation(conversationId, result.error || 'Agent 启动失败。')
          return { ...result, errorDisplayed: true }
        }
        const run = this.agentRunsByConversationId[conversationId]
        if (run) {
          run.status = 'streaming'
          run.taskId = result.data?.taskId
          run.runId = result.data?.runId
        }
        return { success: true }
      } catch (error: any) {
        const runtimeError = formatAiRuntimeError(error?.message ?? String(error), 'Agent 启动失败。')
        this.failAgentConversation(conversationId, runtimeError.message, runtimeError.technicalDetail)
        return { success: false, error: runtimeError.message, errorDisplayed: true }
      }
    },

    async resumeAgentRun(conversationId: string, parentMessage: AiAssistantMessage) {
      const workspaceStore = useWorkspaceStore()
      const workspaceId = workspaceStore.activeWorkspaceId
      if (!workspaceId || !parentMessage.runId || !parentMessage.taskId) return { success: false, error: '恢复信息不完整，请重新发起任务。' }
      if (this.agentRunsByConversationId[conversationId] || this.agentStartingConversationIds[conversationId]) {
        return { success: false, error: '当前会话已有 Agent 正在运行。' }
      }
      const parentKey = getAgentDisplayMessageKey(conversationId, parentMessage.id)
      const recovery = this.getMessageAgentRecovery(conversationId, parentMessage.id, parentMessage.runId)
      if (!recovery?.recoverable || recovery.continuedToRunId) return { success: false, error: recovery?.reason || '当前运行不支持继续。' }
      this.agentRecoveryByMessageKey[parentKey] = { ...recovery, resuming: true }

      this.ensureAgentStreamEventSubscription()
      const assistantMessageId = workspaceStore.appendAiAssistantMessageToConversation(
        conversationId,
        'assistant',
        '',
        undefined,
        {
          aiName: parentMessage.aiName,
          mode: 'agent',
          modelIdentity: parentMessage.modelIdentity,
          taskId: parentMessage.taskId,
          agentSummary: { status: 'running', toolCallCount: 0, sourceCount: 0 },
        },
      )
      if (!assistantMessageId) {
        this.agentRecoveryByMessageKey[parentKey] = { ...recovery, resuming: false }
        return { success: false, error: '无法创建后续运行消息。' }
      }
      const requestId = this.createStreamRequestId()
      const messageKey = getAgentDisplayMessageKey(conversationId, assistantMessageId)
      this.agentEventsByMessageKey[messageKey] = []
      this.agentSourcesByMessageKey[messageKey] = []
      this.agentRunsByConversationId[conversationId] = {
        requestId,
        workspaceId,
        conversationId,
        assistantMessageId,
        assistantText: '',
        status: 'starting',
        startedAt: Date.now(),
        taskId: parentMessage.taskId,
        approvalResolutionInFlight: {},
      }
      this.agentRequestIdToConversationId[requestId] = conversationId
      try {
        const result = await (window as any).electronAPI.agent.resumeRun(requestId, workspaceId, parentMessage.runId)
        if (!result?.success) {
          this.agentRecoveryByMessageKey[parentKey] = { ...recovery, resuming: false }
          this.failAgentConversation(conversationId, result?.error || '创建后续运行失败。')
          return { success: false, error: result?.error || '创建后续运行失败。' }
        }
        const run = this.agentRunsByConversationId[conversationId]
        if (run) {
          run.status = 'streaming'
          run.taskId = result.data.taskId
          run.runId = result.data.runId
        }
        this.agentRecoveryByMessageKey[parentKey] = {
          recoverable: false,
          checkpointAvailable: recovery.checkpointAvailable,
          reason: '任务已在新的后续运行中继续。',
          continuedToRunId: result.data.runId,
        }
        workspaceStore.updateAiAssistantMessageMetaInConversation(conversationId, assistantMessageId, {
          taskId: result.data.taskId,
          runId: result.data.runId,
        }, { persist: true })
        return { success: true, data: result.data }
      } catch (error: any) {
        this.agentRecoveryByMessageKey[parentKey] = { ...recovery, resuming: false }
        const message = compactText(error?.message ?? String(error), 1000) || '创建后续运行失败。'
        this.failAgentConversation(conversationId, message)
        return { success: false, error: message }
      }
    },

    handleAgentStreamEvent(payload: AgentStreamEventPayload) {
      if (payload.type === 'memory_updated') {
        // Main may finish an already-started save after the request was cancelled.
        // Route by its original run, never the newest turn in the conversation.
        const owner = Object.values(this.agentRunsByConversationId).find(run => (
          run.requestId === payload.requestId && (!run.runId || run.runId === payload.runId)
        ))
        if (owner) {
          owner.runId = payload.runId
          this.appendCanonicalAgentFacts(owner, payload)
          this.syncAgentProjection(owner)
        } else {
          for (const conversation of useWorkspaceStore().aiAssistant.conversations) {
            const message = conversation.messages.find(item => item.role === 'assistant' && item.runId === payload.runId)
            if (message) {
              this.appendCanonicalAgentFacts({ conversationId: conversation.id, assistantMessageId: message.id, runId: payload.runId }, payload)
              break
            }
          }
        }
        return
      }
      const conversationId = this.agentRequestIdToConversationId[payload.requestId]
      if (!conversationId) return
      const run = this.agentRunsByConversationId[conversationId]
      if (!run || run.requestId !== payload.requestId) return
      if (run.status === 'cancelling' && payload.type !== 'done' && payload.type !== 'error') return

      if (payload.type === 'context_usage') {
        if (!run.runId || run.runId === payload.runId) this.contextUsageByConversationId[conversationId] = {
          limitTokens: payload.limitTokens, usedTokens: payload.usedTokens, estimated: payload.estimated, parts: payload.parts,
        }
        return
      }
      run.runId = payload.runId
      this.appendCanonicalAgentFacts(run, payload)
      this.syncAgentProjection(run)
      const workspaceStore = useWorkspaceStore()

      if (payload.type === 'approval_required') {
        void this.refreshPendingFileReviews(run.workspaceId)
      }

      if (payload.type === 'run_started') {
        workspaceStore.updateAiAssistantMessageMetaInConversation(conversationId, run.assistantMessageId, {
          runId: payload.runId,
        }, { persist: false })
        return
      }

      if (payload.type === 'delta') {
        run.assistantText += payload.text || payload.content || ''
        workspaceStore.updateAiAssistantMessageTextInConversation(conversationId, run.assistantMessageId, run.assistantText, { persist: false })
        return
      }

      if (payload.type === 'done') {
        if (!run.assistantText.trim() && payload.answer?.trim()) run.assistantText = payload.answer.trim()
        if (payload.status === 'completed') void this.refreshPendingFileReviews(run.workspaceId)
        this.completeAgentConversation(conversationId, payload.status)
        return
      }

      if (payload.type === 'error') {
        const key = getAgentDisplayMessageKey(conversationId, run.assistantMessageId)
        if (isArtifactBackedFilePatchBridgeInterruption(this.agentEventsByMessageKey[key] || [])) {
          if (!run.assistantText.trim()) run.assistantText = '文件修改提案已生成，等待审查。'
          this.completeAgentConversation(conversationId, 'completed')
          return
        }
        this.failAgentConversation(conversationId, payload.error.message || 'Agent 运行失败。', payload.error.technical_detail || undefined)
        return
      }

      if (payload.type === 'recovery_failed') {
        this.failAgentConversation(conversationId, payload.message || 'Agent 恢复失败。')
      }
    },

    completeAgentConversation(conversationId: string, status: 'completed' | 'cancelled') {
      const run = this.agentRunsByConversationId[conversationId]
      if (!run) return
      const finalStatus = status === 'cancelled' ? 'cancelled' : 'completed'
      const finalText = run.assistantText.trim() || (status === 'cancelled' ? '已取消本次 Agent 运行。' : EMPTY_AGENT_ANSWER)
      const projection = this.syncAgentProjection(run)
      const workspaceStore = useWorkspaceStore()
      workspaceStore.updateAiAssistantMessageTextInConversation(conversationId, run.assistantMessageId, finalText, { persist: false })
      workspaceStore.updateAiAssistantMessageMetaInConversation(conversationId, run.assistantMessageId, {
        runId: run.runId,
        taskId: run.taskId,
        agentSummary: { status: finalStatus, toolCallCount: projection.toolCallCount, sourceCount: projection.sourceCount },
      }, { persist: true })
      delete this.agentRequestIdToConversationId[run.requestId]
      delete this.agentRunsByConversationId[conversationId]
      if (status === 'completed' && run.assistantText.trim()) {
        void this.generateConversationTitle(run.workspaceId, conversationId)
      }
    },

    async generateConversationTitle(workspaceId: string, conversationId: string) {
      const workspace = useWorkspaceStore()
      const conversation = workspace.getAiAssistantConversationById(conversationId)
      if (workspace.activeWorkspaceId !== workspaceId || workspace.isAiAssistantStateBlocked
        || !conversation || conversation.titleEdited || conversation.titleGenerated) return
      const loadRequestId = workspace.aiAssistantLoadRequestId
      const key = JSON.stringify([workspaceId, conversationId, loadRequestId])
      if (this.conversationTitleRequests[key]) return
      const user = conversation.messages.find(message => message.role === 'user' && message.text.trim())
      const assistant = conversation.messages.find(message => message.role === 'assistant'
        && message.mode === 'agent' && message.agentSummary?.status === 'completed'
        && message.text.trim() && message.text.trim() !== EMPTY_AGENT_ANSWER)
      if (!user || !assistant) return
      const requestId = this.createStreamRequestId()
      this.conversationTitleRequests[key] = requestId
      try {
        const result = await window.electronAPI.agent.generateConversationTitle(
          Array.from(user.text.trim()).slice(0, 2000).join(''),
          Array.from(assistant.text.trim()).slice(0, 4000).join(''),
        )
        if (!result.success || !result.data?.title?.trim()) return
        if (this.conversationTitleRequests[key] !== requestId
          || workspace.activeWorkspaceId !== workspaceId || workspace.aiAssistantLoadRequestId !== loadRequestId
          || workspace.isAiAssistantStateBlocked || workspace.getAiAssistantConversationById(conversationId) !== conversation
          || conversation.titleEdited || conversation.titleGenerated) return
        conversation.title = Array.from(result.data.title.trim()).slice(0, 24).join('')
        conversation.titleGenerated = true
        workspace.saveAiAssistantState()
      } catch {
        // A title is optional: preserve the fallback and retry after a later successful turn.
      } finally {
        if (this.conversationTitleRequests[key] === requestId) delete this.conversationTitleRequests[key]
      }
    },

    failAgentConversation(conversationId: string, message: string, technicalDetail?: string) {
      const run = this.agentRunsByConversationId[conversationId]
      if (!run) return
      const friendlyMessage = compactText(message, 1000) || 'Agent 运行失败。'
      const compactTechnicalDetail = compactText(technicalDetail, 2000) || undefined
      const projection = this.syncAgentProjection(run)
      const workspaceStore = useWorkspaceStore()
      workspaceStore.updateAiAssistantMessageTextInConversation(conversationId, run.assistantMessageId, friendlyMessage, { persist: false })
      workspaceStore.updateAiAssistantMessageMetaInConversation(conversationId, run.assistantMessageId, {
        runId: run.runId,
        taskId: run.taskId,
        agentSummary: {
          status: 'error',
          toolCallCount: projection.toolCallCount,
          sourceCount: projection.sourceCount,
          error: { message: friendlyMessage, technicalDetail: compactTechnicalDetail },
        },
      }, { persist: true })
      delete this.agentRequestIdToConversationId[run.requestId]
      delete this.agentRunsByConversationId[conversationId]
    },

    async cancelAgentConversation(conversationId: string) {
      const preparing = this.agentStartingConversationIds[conversationId]
      if (preparing) {
        preparing.cancelled = true
        return { success: true }
      }
      const run = this.agentRunsByConversationId[conversationId]
      if (!run) return
      const requestId = run.requestId
      run.status = 'cancelling'
      try {
        const result = await (window as any).electronAPI.agent.runStream.cancel(requestId)
        if (!result?.success) {
          run.status = 'streaming'
          return { success: false, error: result?.error || '取消 Agent 运行失败。' }
        }
        if (Array.isArray(result.data?.agentEvents) && result.data.agentEvents.length) {
          this.appendCanonicalAgentFacts(run, {
            requestId,
            type: 'done',
            runId: run.runId || result.data.agentEvents[0].runId,
            status: 'cancelled',
            agentEvents: result.data.agentEvents,
          })
        }
        this.completeAgentConversation(conversationId, 'cancelled')
        return { success: true }
      } catch (error: any) {
        run.status = 'streaming'
        return { success: false, error: compactText(error?.message ?? String(error), 1000) || '取消 Agent 运行失败。' }
      }
    },

    async resolvePendingFileReview(workspaceId: string, approvalId: string, approved: boolean) {
      const reviews = this.pendingFileReviewsByWorkspaceId[workspaceId] || []
      const review = reviews.find(item => item.approvalId === approvalId)
      if (!review) return { success: false, error: '文件审查已完成或不存在。' }
      if (review.status === 'resolving') return { success: false, error: '文件审查正在处理中。' }
      const workspaceStore = useWorkspaceStore()
      if (approved && workspaceStore.isFileDirty(review.path)) {
        review.status = 'error'
        review.error = '该文件在编辑器中有未保存修改，请先保存或放弃修改，再重新生成 Agent 提案。'
        return { success: false, error: review.error }
      }
      review.status = 'resolving'
      delete review.error
      try {
        const result = await (window as any).electronAPI.agent.resolveApproval(workspaceId, approvalId, approved)
        await this.refreshAgentRunHistoryById(workspaceId, review.runId)
        if (!result?.success) {
          const message = result?.error || '提交文件审查失败。'
          await this.refreshPendingFileReviews(workspaceId)
          const pending = (this.pendingFileReviewsByWorkspaceId[workspaceId] || []).find(item => item.approvalId === approvalId)
          if (pending) {
            pending.status = 'error'
            pending.error = message
          }
          return { success: false, error: message }
        }
        if (approved && result.data?.applied) {
          const refreshed = await workspaceStore.refreshOpenTextFileContentFromDisk(review.path)
          if (!refreshed.success) {
            review.status = 'error'
            review.error = refreshed.error || '文件已应用，但编辑器重新加载失败，请重新打开该文件。'
            return { success: false, error: review.error }
          }
        }
        this.pendingFileReviewsByWorkspaceId[workspaceId] = reviews.filter(item => item.approvalId !== approvalId)
        return { success: true, data: result.data }
      } catch (error: any) {
        review.status = 'error'
        review.error = compactText(error?.message ?? String(error), 1000) || '提交文件审查失败。'
        return { success: false, error: review.error }
      }
    },

    async resolveAllPendingFileReviews(workspaceId: string, approved: boolean) {
      const ids = (this.pendingFileReviewsByWorkspaceId[workspaceId] || [])
        .filter(item => item.status !== 'resolving')
        .map(item => item.approvalId)
      const failures: string[] = []
      for (const approvalId of ids) {
        const result = await this.resolvePendingFileReview(workspaceId, approvalId, approved)
        if (!result.success) failures.push(result.error || approvalId)
      }
      return failures.length
        ? { success: false, error: `${failures.length} 个文件处理失败，请逐项重试。` }
        : { success: true }
    },


    async summarizeConversationMessagesWithLlm(newMessages: AgentHistoryMessage[], options: { existingSummary?: string; maxChars: number }) {
      const summaryInput: AgentHistoryMessage[] = []
      if (options.existingSummary?.trim()) {
        summaryInput.push({ role: 'system', content: `上一版对话摘要：\n${options.existingSummary.trim()}` })
      }
      const messages = flattenAgentHistoryForSummary(newMessages)
      let summary = ''
      // Reserve one slot for the rolling summary under the endpoint's 100-message cap.
      for (let offset = 0; offset < messages.length;) {
        const batch = messages.slice(offset, offset + 100 - summaryInput.length)
        const result = await window.electronAPI.agent.summarizeConversation([...summaryInput, ...batch], options.maxChars)
        if (!result.success) throw new Error(result.error || '对话摘要生成失败。')
        summary = (result.data?.answer || '').trim()
        if (!summary) return ''
        summaryInput[0] = { role: 'system', content: `上一版对话摘要：\n${summary}` }
        offset += batch.length
      }
      return summary
    },

    async buildConversationHistoryForRequest(
      conversationId: string,
      currentQuestion: string,
      options?: { sourceMessages?: AiAssistantMessage[]; excludeMessageIds?: Set<number>; displaySummaryMessage?: boolean },
    ) {
      const settingsStore = useSettingsStore()
      const conversation = useWorkspaceStore().getAiAssistantConversationById(conversationId)
      const sourceMessages = options?.sourceMessages ?? conversation?.messages ?? []
      const excluded = options?.excludeMessageIds ?? new Set<number>()
      const workspaceId = this.agentStartingConversationIds[conversationId]?.workspaceId || useWorkspaceStore().activeWorkspaceId
      const missingHistory = sourceMessages.filter(message => message.mode === 'agent' && message.runId
        && !excluded.has(message.id) && !this.agentHistoryByMessageKey[getAgentDisplayMessageKey(conversationId, message.id)])
      if (workspaceId && missingHistory.length) {
        await this.hydrateAgentHistory(workspaceId, [{ id: conversationId, messages: missingHistory }])
      }
      const canonicalHistory = new Map(sourceMessages.map(message => [
        message.id, this.agentHistoryByMessageKey[getAgentDisplayMessageKey(conversationId, message.id)] || [],
      ]))
      const normalizedAllMessages = normalizeAgentConversationHistory(sourceMessages, excluded, canonicalHistory)
      const totalUserTurns = countUserTurns(normalizedAllMessages)

      const summaryIndex = findLatestConversationSummaryIndex(sourceMessages)
      const existingSummary = summaryIndex >= 0 ? getConversationSummaryContent(sourceMessages[summaryIndex].text) : ''
      const summarizedTurnIndex = summaryIndex >= 0 ? getConversationSummaryTurnIndex(sourceMessages[summaryIndex].text) : 0
      let turnIndex = 0
      const tailStart = summarizedTurnIndex > 0
        ? normalizedAllMessages.findIndex(message => message.role === 'user' && ++turnIndex > summarizedTurnIndex)
        : 0
      const normalizedMessagesAfterSummary = tailStart >= 0 ? normalizedAllMessages.slice(tailStart) : []
      const inputLimit = getEstimatedAgentInputLimit(getChatContextLimits(settingsStore.aiSettings.chat))
      const availableTokens = Math.max(0, inputLimit - estimateMessageTokens({ role: 'user', content: currentQuestion }))
      const candidate = selectBudgetedHistory(normalizedMessagesAfterSummary, Math.floor(availableTokens * 0.8))
      // Summarize on budget pressure; leave headroom for system instructions, memory and output.
      const retainedMessages = selectBudgetedHistory(normalizedMessagesAfterSummary, Math.floor(availableTokens * 0.5))
      const messagesToSummarize = normalizedMessagesAfterSummary.slice(0, normalizedMessagesAfterSummary.length - retainedMessages.length)
      const shouldSummarize = candidate.length < normalizedMessagesAfterSummary.length && messagesToSummarize.length > 0

      let summaryContent = existingSummary
      let summaryTurnIndex = summarizedTurnIndex
      let contextTailMessages = normalizedMessagesAfterSummary
      let pendingSummaryMessageId: number | null = null

      if (shouldSummarize) {
        if (options?.displaySummaryMessage !== false) {
          pendingSummaryMessageId = useWorkspaceStore().appendAiAssistantMessageToConversation(conversationId, 'system', CONVERSATION_SUMMARY_PENDING_TEXT)
        }

        try {
          const nextSummary = await this.summarizeConversationMessagesWithLlm(messagesToSummarize, {
            existingSummary,
            maxChars: CONVERSATION_SUMMARY_MAX_CHARS,
          })
          if (nextSummary) {
            summaryContent = nextSummary
            summaryTurnIndex = Math.max(summarizedTurnIndex, totalUserTurns - countUserTurns(retainedMessages))
            contextTailMessages = retainedMessages
            if (pendingSummaryMessageId) {
              useWorkspaceStore().updateAiAssistantMessageTextInConversation(
                conversationId,
                pendingSummaryMessageId,
                `${CONVERSATION_SUMMARY_PREFIX}（已总结至第 ${summaryTurnIndex} 次用户对话，保留最近 ${countUserTurns(retainedMessages)} 轮对话）\n\n${nextSummary}`,
              )
            }
          } else if (pendingSummaryMessageId) {
            useWorkspaceStore().updateAiAssistantMessageTextInConversation(conversationId, pendingSummaryMessageId, '系统：对话压缩完成，但模型没有返回可展示的摘要。')
          }
        } catch (error: any) {
          if (pendingSummaryMessageId) {
            useWorkspaceStore().updateAiAssistantMessageTextInConversation(
              conversationId,
              pendingSummaryMessageId,
              `系统：对话压缩失败，将在上下文预算内保留最近的历史。\n\n${error?.message ?? String(error)}`,
            )
          }
          summaryContent = existingSummary
          summaryTurnIndex = summarizedTurnIndex
          contextTailMessages = normalizedMessagesAfterSummary
        }
      }

      return selectBudgetedHistory(contextTailMessages, Math.floor(availableTokens * 0.8), summaryContent
        ? { role: 'system', content: `对话摘要（已总结至第 ${summaryTurnIndex} 次用户对话）：\n${summaryContent}` }
        : undefined)
    },

    async cancelWorkspaceStreams(workspaceId: string | null) {
      if (!workspaceId) return
      const agentConversationIds = Object.values(this.agentRunsByConversationId as Record<string, AgentConversationRunState>)
        .filter((run) => run.workspaceId === workspaceId)
        .map((run) => run.conversationId)
      const preparingAgentConversationIds = Object.entries(this.agentStartingConversationIds as Record<string, ConversationPreparingState>)
        .filter(([, state]) => state.workspaceId === workspaceId)
        .map(([conversationId]) => conversationId)
      await Promise.all([
        ...agentConversationIds.map((conversationId) => this.cancelAgentConversation(conversationId)),
        ...preparingAgentConversationIds.map((conversationId) => this.cancelAgentConversation(conversationId)),
      ])
    },
  },
})

