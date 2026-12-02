import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useAiAssistantStore } from '../ai-assistant'
import { useSettingsStore } from '../settings'
import { getChatModelContextKey } from '../../../shared/utils/app-settings'
import { useWorkspaceStore } from '../workspace'

const canonicalEvent = (
  runId: string,
  sequence: number,
  family: 'execution' | 'artifact' | 'recovery',
  type: string,
  payload: Record<string, unknown>,
) => ({ id: `evt-${runId}-${sequence}-${type}`, taskId: 'task-1', runId, sequence, timestamp: 1_000 + sequence, family, type, payload }) as any

const agentApi = {
  start: vi.fn().mockResolvedValue({ success: true, data: { taskId: 'task-1', runId: 'run-main' } }),
  cancel: vi.fn().mockResolvedValue({
    success: true,
    data: { agentEvents: [canonicalEvent('run-cancel', 2, 'execution', 'run_cancelled', { reason: 'user_cancelled' })] },
  }),
  onEvent: vi.fn(() => vi.fn()),
}

const installElectronApiStub = () => {
  (globalThis as any).window = globalThis.window || globalThis
  ;(globalThis as any).window.electronAPI = {
    workspaceAi: { set: vi.fn().mockResolvedValue({ success: true }), setDraft: vi.fn().mockResolvedValue({ success: true }) },
    file: {
      readMarkdown: vi.fn().mockResolvedValue({ success: true, data: 'Agent applied\n' }),
      writeMarkdown: vi.fn().mockResolvedValue({ success: true }),
    },
    rag: {
      indexStream: {
        start: vi.fn().mockResolvedValue({ success: true }),
        cancel: vi.fn().mockResolvedValue({ success: true }),
        onEvent: vi.fn(() => vi.fn()),
      },
    },
    agent: {
      runStream: agentApi,
      listApprovals: vi.fn().mockResolvedValue({ success: true, data: [] }),
      resolveApproval: vi.fn().mockResolvedValue({ success: true, data: { applied: true } }),
      getRun: vi.fn(),
      summarizeConversation: vi.fn().mockResolvedValue({ success: true, data: { answer: '摘要' } }),
    },
  }
}

const createConversation = () => {
  const workspace = useWorkspaceStore()
  workspace.startTemporaryAiAssistantConversation()
  return workspace.ensureAiAssistantConversationForRequest()
}

const startAgent = async (conversationId: string, text = '检查工作空间') => {
  const store = useAiAssistantStore()
  const result = await store.startAgentInConversation({
    workspaceId: 'workspace-1',
    conversationId,
    text,
    aiName: 'GPT 4o Mini',
  })
  expect(result).toEqual({ success: true })
  const run = store.agentRunsByConversationId[conversationId]
  expect(run).toBeTruthy()
  return run
}

describe('agent stream state', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    setActivePinia(createPinia())
    installElectronApiStub()
    const settings = useSettingsStore()
    settings.settings.ai.chat.provider = 'openai'
    settings.settings.ai.chat.model = 'gpt-4o-mini'
  })

  it('sends a detached reference snapshot and replays the identical user input without changing the title', async () => {
    const workspace = useWorkspaceStore()
    const conversationId = createConversation()
    const store = useAiAssistantStore()
    const references = [{ kind: 'selection' as const, path: 'notes.md', startLine: 2, endLine: 3, text: '引用\n原文' }]
    const started = store.startAgentInConversation({ workspaceId: 'workspace-1', conversationId, text: '请解释', aiName: 'AI', references })
    references[0].text = '编辑后的内容'
    expect(await started).toEqual({ success: true })
    const sent = workspace.getAiAssistantConversationById(conversationId)!
    expect(sent.title).toBe('请解释')
    expect(sent.messages.find(message => message.role === 'user')).toMatchObject({ text: '请解释', references: [{ ...references[0], text: '引用\n原文' }] })
    const input = agentApi.start.mock.lastCall?.[2].input
    expect(input).toContain('请解释')
    expect(input).toContain('notes.md')
    expect(input).toContain('引用')
    expect(input).not.toContain('编辑后的内容')
    expect(await store.buildConversationHistoryForRequest(conversationId, '继续')).toContainEqual({ role: 'user', content: input })
  })

  it('rejects serialized input over the Electron limit before preparing history or clearing the draft', async () => {
    const conversationId = createConversation()
    const workspace = useWorkspaceStore()
    workspace.setAiAssistantDraft('请检查')
    const store = useAiAssistantStore()
    const prepare = vi.spyOn(store, 'buildConversationHistoryForRequest')
    const references = [{ kind: 'text' as const, text: '\\'.repeat(8192) }, { kind: 'text' as const, text: '"'.repeat(8192) }]
    const result = await store.startAgentInConversation({ workspaceId: 'workspace-1', conversationId, text: '请检查', aiName: 'AI', references })
    expect(result).toMatchObject({ success: false, error: expect.stringContaining('过长') })
    expect(prepare).not.toHaveBeenCalled()
    expect(agentApi.start).not.toHaveBeenCalled()
    expect(workspace.getAiAssistantConversationById(conversationId)?.draft).toBe('请检查')
    expect(workspace.getAiAssistantConversationById(conversationId)?.messages.some(message => message.role === 'user')).toBe(false)
  })

  it('rejects a question and references that exceed the configured model input budget together', async () => {
    const conversationId = createConversation()
    const chat = useSettingsStore().settings.ai.chat
    chat.modelContext = { key: getChatModelContextKey(chat), discovered: { contextWindowTokens: 5000, maxInputTokens: 1000 } }
    const result = await useAiAssistantStore().startAgentInConversation({
      workspaceId: 'workspace-1', conversationId, text: '中'.repeat(400), aiName: 'AI', references: [{ kind: 'text', text: '汉'.repeat(700) }],
    })
    expect(result).toMatchObject({ success: false, error: expect.stringContaining('上下文') })
    expect(agentApi.start).not.toHaveBeenCalled()
    expect(window.electronAPI.agent.summarizeConversation).not.toHaveBeenCalled()
  })

  it('budgets the attached snapshots and summarizes complete earlier turns under pressure', async () => {
    const conversationId = createConversation()
    const workspace = useWorkspaceStore()
    const chat = useSettingsStore().settings.ai.chat
    chat.modelContext = { key: getChatModelContextKey(chat), overrideTokens: 1000 }
    const previousText = '旧'.repeat(400)
    workspace.appendAiAssistantMessageToConversation(conversationId, 'user', '旧问题', undefined, { references: [{ kind: 'text', text: previousText }] })
    workspace.appendAiAssistantMessageToConversation(conversationId, 'assistant', '旧回答')
    const store = useAiAssistantStore()
    const history = await store.buildConversationHistoryForRequest(conversationId, '续问')
    expect(history[0].content).toContain(previousText)
    expect(window.electronAPI.agent.summarizeConversation).not.toHaveBeenCalled()
    const result = await store.startAgentInConversation({ workspaceId: 'workspace-1', conversationId, text: '续问', aiName: 'AI', references: [{ kind: 'text', text: '新'.repeat(320) }] })
    expect(result).toEqual({ success: true })
    expect(window.electronAPI.agent.summarizeConversation).toHaveBeenCalledWith(history, 1200)
    expect(agentApi.start.mock.lastCall?.[2].history).toEqual([{ role: 'system', content: expect.stringContaining('摘要') }])
  })

  it('clears only the originating draft when switching conversations during preparation', async () => {
    const workspace = useWorkspaceStore()
    workspace.activeWorkspaceId = 'workspace-1'
    const conversationId = createConversation()
    workspace.setAiAssistantDraft('请解释')
    const started = useAiAssistantStore().startAgentInConversation({ workspaceId: 'workspace-1', conversationId, text: '请解释', aiName: 'AI' })
    const next = createConversation()
    workspace.setAiAssistantDraft('另一段草稿')
    expect(await started).toEqual({ success: true })
    expect(workspace.getAiAssistantConversationById(conversationId)?.draft).toBe('')
    expect(workspace.getAiAssistantConversationById(next)?.draft).toBe('另一段草稿')
    expect(agentApi.start).toHaveBeenCalledWith(expect.any(String), 'workspace-1', expect.objectContaining({ conversationId }))
  })

  it('does not send after the originating workspace scope is replaced', async () => {
    const workspace = useWorkspaceStore()
    workspace.activeWorkspaceId = 'workspace-1'
    const conversationId = createConversation()
    workspace.setAiAssistantDraft('请解释')
    const started = useAiAssistantStore().startAgentInConversation({ workspaceId: 'workspace-1', conversationId, text: '请解释', aiName: 'AI' })
    workspace.activeWorkspaceId = 'workspace-2'
    expect(await started).toMatchObject({ success: true, cancelled: true })
    expect(workspace.getAiAssistantConversationById(conversationId)?.draft).toBe('请解释')
    expect(agentApi.start).not.toHaveBeenCalled()
  })

  it('hydrates canonical tool observations before assembling a new request after reload', async () => {
    const workspace = useWorkspaceStore()
    workspace.activeWorkspaceId = 'workspace-1'
    const conversationId = createConversation()
    workspace.appendAiAssistantMessageToConversation(conversationId, 'user', '读取笔记')
    const id = workspace.appendAiAssistantMessageToConversation(conversationId, 'assistant', '已读取')
    workspace.updateAiAssistantMessageMetaInConversation(conversationId, id, { mode: 'agent', runId: 'saved-run' })
    const toolContent = JSON.stringify({ modelContext: { facts: [], structuredData: { content: '真实正文，不是成功提示' } } })
    vi.mocked(window.electronAPI.agent.getRun).mockResolvedValue({ success: true, data: {
      run: { id: 'saved-run', taskId: 'saved-task' }, events: [], sources: [], recovery: {}, history: [
        { role: 'user', content: '读取笔记' },
        { role: 'assistant', content: null, tool_calls: [{ id: 'canonical-call', type: 'function', function: { name: 'file_read', arguments: { path: 'a.md' } } }] },
        { role: 'tool', tool_call_id: 'canonical-call', name: 'file_read', content: toolContent },
        { role: 'assistant', content: '已读取' },
      ],
    } } as any)
    const history = await useAiAssistantStore().buildConversationHistoryForRequest(conversationId, '总结一下')
    expect(window.electronAPI.agent.getRun).toHaveBeenCalledWith('workspace-1', 'saved-run')
    expect(history.filter(message => message.role === 'tool')).toEqual([
      { role: 'tool', tool_call_id: 'canonical-call', name: 'file_read', content: toolContent },
    ])
    expect(history.filter(message => message.content === '读取笔记')).toHaveLength(1)
    expect(history.filter(message => message.content === '已读取')).toHaveLength(1)
    agentApi.start.mockImplementationOnce(async (_requestId, _workspaceId, options) => {
      structuredClone(options)
      return { success: true, data: { taskId: 'task-1', runId: 'run-main' } }
    })
    await startAgent(conversationId, '总结一下')
    expect(agentApi.start).toHaveBeenCalledWith(expect.any(String), 'workspace-1', expect.objectContaining({ history }))
  })

  it('invalidates hydrated model history when new canonical events arrive', () => {
    const store = useAiAssistantStore()
    store.agentHistoryByMessageKey['conversation:7'] = []
    store.appendCanonicalAgentFacts({ conversationId: 'conversation', assistantMessageId: 7, runId: 'saved-run' }, {
      requestId: 'request', type: 'done', runId: 'saved-run', status: 'completed',
      agentEvents: [canonicalEvent('saved-run', 3, 'execution', 'run_completed', { answerMessageId: 'answer' })],
    })
    expect(store.agentHistoryByMessageKey['conversation:7']).toBeUndefined()
  })

  it('retains unsummarized turns before a persisted summary marker', async () => {
    const sourceMessages = [
      { id: 1, role: 'user' as const, text: '已总结的问题', createdAt: 2 },
      { id: 2, role: 'assistant' as const, text: '已总结的回答', createdAt: 3 },
      { id: 3, role: 'user' as const, text: '开发过哪些业务功能', createdAt: 4 },
      { id: 4, role: 'assistant' as const, text: '业务功能开发明细', createdAt: 5 },
      { id: 5, role: 'system' as const, text: '系统：已压缩早期对话（已总结至第 1 次用户对话，保留最近 1 轮对话）\n\n旧问题摘要', createdAt: 6 },
      { id: 6, role: 'user' as const, text: '压缩成 STAR 式', createdAt: 7 },
    ]
    const history = await useAiAssistantStore().buildConversationHistoryForRequest('saved', '继续', { sourceMessages })
    expect(history).toEqual([
      { role: 'system', content: '对话摘要（已总结至第 1 次用户对话）：\n旧问题摘要' },
      { role: 'user', content: '开发过哪些业务功能' },
      { role: 'assistant', content: '业务功能开发明细' },
      { role: 'user', content: '压缩成 STAR 式' },
    ])
  })

  it('preserves the retained tail on the request after compression', async () => {
    const chat = useSettingsStore().settings.ai.chat
    chat.modelContext = { key: getChatModelContextKey(chat), overrideTokens: 1000 }
    const conversationId = createConversation()
    const workspace = useWorkspaceStore()
    for (let i = 0; i < 20; i++) {
      workspace.appendAiAssistantMessageToConversation(conversationId, 'user', `问题${i}：${'业务'.repeat(30)}`)
      workspace.appendAiAssistantMessageToConversation(conversationId, 'assistant', `回答${i}：${'开发'.repeat(30)}`)
    }
    const store = useAiAssistantStore()
    const first = await store.buildConversationHistoryForRequest(conversationId, '继续')
    expect(first.some(message => message.role === 'system')).toBe(true)
    expect(first.some(message => message.role === 'user')).toBe(true)
    const second = await store.buildConversationHistoryForRequest(conversationId, '继续')
    expect(second).toEqual(first)
  })

  it('summarizes complete user turns rather than separating a question from its answer', async () => {
    const chat = useSettingsStore().settings.ai.chat
    chat.modelContext = { key: getChatModelContextKey(chat), overrideTokens: 1000 }
    await useAiAssistantStore().buildConversationHistoryForRequest('large', '继续', { sourceMessages: [
      { id: 1, role: 'user', text: '业务'.repeat(1000), createdAt: 2 },
      { id: 2, role: 'assistant', text: '这是该问题的回答', createdAt: 3 },
    ] })
    expect(window.electronAPI.agent.summarizeConversation).toHaveBeenCalledWith(expect.arrayContaining([
      { role: 'assistant', content: '这是该问题的回答' },
    ]), 1200)
  })

  it('passes every earlier message through bounded summary requests', async () => {
    const summarize = vi.mocked(window.electronAPI.agent.summarizeConversation)
    const history = Array.from({ length: 201 }, (_, index) => ({ role: 'user' as const, content: `question ${index}` }))
    expect(await useAiAssistantStore().summarizeConversationMessagesWithLlm(history, { maxChars: 1200 })).toBe('摘要')
    const batches = summarize.mock.calls.map(([messages]) => messages)
    expect(batches.every(batch => batch.length <= 100)).toBe(true)
    expect(batches.flat().filter(message => message.role === 'user')).toEqual(history)
    expect(batches[1][0]).toMatchObject({ role: 'system', content: expect.stringContaining('摘要') })
  })

  it('summarizes over-budget history even for a previously saved sliding-window preference', async () => {
    const settings = useSettingsStore()
    Object.assign(settings.settings.ai, { conversationContext: { strategy: 'sliding_window' } })
    const chat = settings.settings.ai.chat
    chat.modelContext = { key: getChatModelContextKey(chat), overrideTokens: 1000 }
    const conversationId = createConversation()
    const workspace = useWorkspaceStore()
    for (let i = 0; i < 101; i++) {
      workspace.appendAiAssistantMessageToConversation(conversationId, 'user', `问题 ${i}`)
      workspace.appendAiAssistantMessageToConversation(conversationId, 'assistant', `回答 ${i}`)
    }
    await startAgent(conversationId)
    expect(window.electronAPI.agent.summarizeConversation).toHaveBeenCalled()
    expect(agentApi.start).toHaveBeenCalledWith(expect.any(String), 'workspace-1', expect.objectContaining({
      history: expect.arrayContaining([expect.objectContaining({ role: 'system', content: expect.stringContaining('摘要') })]),
    }))
  })

  it('sends history inside the token budget without summarizing solely for count or character size', async () => {
    const conversationId = createConversation()
    const workspace = useWorkspaceStore()
    const longMessage = 'x'.repeat(300_001)
    for (let i = 0; i < 101; i++) {
      workspace.appendAiAssistantMessageToConversation(conversationId, 'user', `问题 ${i}`)
      workspace.appendAiAssistantMessageToConversation(conversationId, 'assistant', i === 0 ? longMessage : `回答 ${i}`)
    }
    await startAgent(conversationId)
    expect(window.electronAPI.agent.summarizeConversation).not.toHaveBeenCalled()
    expect(agentApi.start).toHaveBeenCalledWith(expect.any(String), 'workspace-1', expect.objectContaining({
      history: expect.arrayContaining([{ role: 'assistant', content: longMessage }, { role: 'user', content: '问题 100' }]),
    }))
  })

  it.each(['run_completed', 'run_failed', 'run_cancelled', 'run_interrupted'])('projects actual memory changes only for the owning terminal turn: %s', async terminal => {
    const conversationId = createConversation()
    const run = await startAgent(conversationId)
    const store = useAiAssistantStore()
    const runId = run.runId!
    const receipt = canonicalEvent(runId, 2, 'artifact', 'memory_updated', {
      kind: 'user', beforeRevision: 'old', afterRevision: 'new', changes: [{ type: 'added', text: '偏好中文' }],
      net: { segment: 1, changes: [{ type: 'added', text: '偏好中文' }] },
    })
    const key = `${conversationId}:${run.assistantMessageId}`
    store.agentEventsByMessageKey[key] = [receipt]
    expect(store.getMessageMemoryUpdates(conversationId, run.assistantMessageId, runId)).toEqual([])
    const finish = canonicalEvent(runId, 4, terminal === 'run_interrupted' ? 'recovery' : 'execution', terminal, { reason: 'cancelled', message: 'failed' })
    const second = canonicalEvent(runId, 3, 'artifact', 'memory_updated', {
      ...receipt.payload, beforeRevision: 'new', afterRevision: 'latest', changes: [{ type: 'removed', text: '旧习惯' }],
      net: { segment: 1, changes: [{ type: 'removed', text: '旧习惯' }, { type: 'added', text: '偏好中文' }] },
    })
    store.agentEventsByMessageKey[key] = [second, finish, receipt, receipt]
    expect(store.getMessageMemoryUpdates(conversationId, run.assistantMessageId, runId)).toEqual([
      { id: second.id, kind: 'user', changes: second.payload.net.changes },
    ])
    expect(store.getMessageMemoryUpdates(conversationId, run.assistantMessageId, 'child-run')).toEqual([])
    expect(store.getMessageMemoryUpdates(conversationId, run.assistantMessageId + 1, runId)).toEqual([])
    ;(window as any).electronAPI.agent.getRun.mockResolvedValue({ success: true, data: {
      run: { id: runId, taskId: run.taskId }, events: [receipt, second, finish], sources: [], recovery: {},
    } })
    store.syncAgentProjection(run)
    store.agentEventsByMessageKey = {}
    const message = useWorkspaceStore().aiAssistant.conversations.find(c => c.id === conversationId)!.messages.find(m => m.id === run.assistantMessageId)!
    await store.hydrateAgentHistory('workspace-1', [{ id: conversationId, messages: [message] }])
    expect(store.getMessageMemoryUpdates(conversationId, run.assistantMessageId, runId)).toEqual([{ id: second.id, kind: 'user', changes: second.payload.net.changes }])
  })

  it('keeps late saved memory on a cancelled parent even after a child turn starts', async () => {
    const conversationId = createConversation()
    const parent = await startAgent(conversationId)
    const store = useAiAssistantStore()
    const runId = parent.runId!
    store.handleAgentStreamEvent({ requestId: parent.requestId, type: 'done', runId, status: 'cancelled',
      agentEvents: [canonicalEvent(runId, 1, 'execution', 'run_cancelled', { reason: 'cancelled' })] })
    agentApi.start.mockResolvedValueOnce({ success: true, data: { taskId: 'task-1', runId: 'child-run' } })
    const child = await startAgent(conversationId, '继续')
    const receipt = canonicalEvent(runId, 2, 'artifact', 'memory_updated', {
      kind: 'user', beforeRevision: 'old', afterRevision: 'new', changes: [{ type: 'added', text: '已保存' }],
    })
    store.handleAgentStreamEvent({ requestId: parent.requestId, type: 'memory_updated', runId, agentEvents: [receipt] })
    expect(store.getMessageMemoryUpdates(conversationId, parent.assistantMessageId, runId)).toEqual([{ id: receipt.id, changes: receipt.payload.changes }])
    expect(store.getMessageMemoryUpdates(conversationId, child.assistantMessageId, child.runId)).toEqual([])
  })

  it('creates request IDs accepted by the Agent IPC boundary', () => {
    const requestId = useAiAssistantStore().createStreamRequestId()

    expect(requestId).toMatch(/^[A-Za-z0-9_-]{1,128}$/)
  })

  it('refreshes the deferred file-review queue only when the completed event arrives', async () => {
    const conversationId = createConversation()
    const run = await startAgent(conversationId)
    const store = useAiAssistantStore()
    const listApprovals = (window as any).electronAPI.agent.listApprovals
    listApprovals.mockResolvedValue({
      success: true,
      data: [{
        approvalId: 'approval-final', artifactId: 'artifact-final', taskId: 'task-1', runId: 'run-final',
        workspaceId: 'workspace-1', callId: 'call-final', path: 'note.md', operation: 'update', diff: '-old\n+new',
        additions: 1, deletions: 1, createdAt: 1, deadlineAt: Date.now() + 60_000,
      }],
    })

    expect(listApprovals).not.toHaveBeenCalled()
    store.handleAgentStreamEvent({
      requestId: run.requestId,
      type: 'done',
      runId: 'run-final',
      status: 'completed',
      answer: '完成',
      agentEvents: [
        canonicalEvent('run-final', 1, 'artifact', 'artifact_created', {
          artifactId: 'artifact-final', callId: 'call-final', kind: 'file_patch', path: 'note.md',
          beforeHash: 'before', afterHash: 'after', operation: 'update', diff: '-old\n+new',
          additions: 1, deletions: 1, createdAt: 1, expiresAt: Date.now() + 60_000,
        }),
        canonicalEvent('run-final', 2, 'artifact', 'approval_required', {
          approvalId: 'approval-final', callId: 'call-final', artifactId: 'artifact-final', deadlineAt: Date.now() + 60_000,
        }),
        canonicalEvent('run-final', 3, 'execution', 'run_completed', { answerMessageId: 'message-final' }),
      ],
    })

    await vi.waitFor(() => expect(listApprovals).toHaveBeenCalledWith('workspace-1'))
    await vi.waitFor(() => expect(store.pendingFileReviewsByWorkspaceId['workspace-1']).toEqual([
      expect.objectContaining({ approvalId: 'approval-final', status: 'pending' }),
    ]))
  })

  it('reloads an open editor buffer after an approved file_patch is materialized', async () => {
    const workspace = useWorkspaceStore()
    workspace.workspaces = [{ id: 'workspace-1', name: 'Notes', path: 'C:\\Notes', createdAt: 1, lastOpenedAt: 1 }]
    workspace.activeWorkspaceId = 'workspace-1'
    workspace.openedTextFileContents['note.md'] = {
      content: 'Before\n', loadedContent: 'Before\n', isSaving: false, saveError: '',
    }
    const store = useAiAssistantStore()
    store.pendingFileReviewsByWorkspaceId['workspace-1'] = [{
      approvalId: 'approval-refresh', artifactId: 'artifact-refresh', taskId: 'task-1', runId: 'run-1',
      workspaceId: 'workspace-1', callId: 'call-1', path: 'note.md', operation: 'update', diff: '-Before\n+Agent applied',
      additions: 1, deletions: 1, createdAt: 1, deadlineAt: Date.now() + 60_000, status: 'pending',
    }]

    const result = await store.resolvePendingFileReview('workspace-1', 'approval-refresh', true)

    expect(result).toEqual({ success: true, data: { applied: true } })
    expect((window as any).electronAPI.file.readMarkdown).toHaveBeenCalledOnce()
    expect(workspace.openedTextFileContents['note.md']).toMatchObject({
      content: 'Agent applied\n', loadedContent: 'Agent applied\n', saveError: '',
    })
  })

  it('blocks approval while the target has unsaved editor changes', async () => {
    const workspace = useWorkspaceStore()
    workspace.openedTextFileContents['note.md'] = {
      content: 'Unsaved local edit\n', loadedContent: 'Before\n', isSaving: false, saveError: '',
    }
    const store = useAiAssistantStore()
    store.pendingFileReviewsByWorkspaceId['workspace-1'] = [{
      approvalId: 'approval-dirty', artifactId: 'artifact-dirty', taskId: 'task-1', runId: 'run-1',
      workspaceId: 'workspace-1', callId: 'call-1', path: 'note.md', operation: 'update', diff: '-Before\n+Agent applied',
      additions: 1, deletions: 1, createdAt: 1, deadlineAt: Date.now() + 60_000, status: 'pending',
    }]

    const result = await store.resolvePendingFileReview('workspace-1', 'approval-dirty', true)

    expect(result.success).toBe(false)
    expect(result.error).toContain('未保存修改')
    expect((window as any).electronAPI.agent.resolveApproval).not.toHaveBeenCalled()
  })

  it('does not show an interrupted-run card when a completed run is hydrated after file review', async () => {
    const conversationId = createConversation()
    const run = await startAgent(conversationId)
    const store = useAiAssistantStore()
    const workspace = useWorkspaceStore()
    store.handleAgentStreamEvent({
      requestId: run.requestId,
      type: 'run_started',
      runId: 'run-completed-review',
      startedAt: new Date().toISOString(),
    })
    const events = [
      canonicalEvent('run-completed-review', 1, 'execution', 'agent_started', {
        requestId: run.requestId,
        inputMessageId: 1,
        assistantMessageId: run.assistantMessageId,
        modelIdentity: { provider: 'openai', model: 'gpt-4o-mini' },
        contextVersion: 1,
      }),
      canonicalEvent('run-completed-review', 2, 'execution', 'run_completed', { completedStep: '已完成' }),
    ]
    ;(window as any).electronAPI.agent.getRun.mockResolvedValue({
      success: true,
      data: {
        run: { id: 'run-completed-review', taskId: 'task-1' },
        events,
        sources: [],
        recovery: { recoverable: false, checkpointAvailable: true, reason: '当前运行状态不支持继续。' },
      },
    })

    const conversation = workspace.getAiAssistantConversationById(conversationId)!
    conversation.updatedAt = 1_234

    await store.hydrateAgentHistory('workspace-1', [conversation])

    expect(conversation.updatedAt).toBe(1_234)
    expect(store.getMessageAgentRecovery(conversationId, run.assistantMessageId, 'run-completed-review')).toBeNull()
    store.agentRecoveryByMessageKey[`${conversationId}:${run.assistantMessageId}`] = {
      recoverable: false,
      checkpointAvailable: true,
      reason: '当前运行状态不支持继续。',
    }
    expect(store.getMessageAgentRecovery(conversationId, run.assistantMessageId, 'run-completed-review')).toBeNull()
  })

  it('suppresses the false recovery card for an artifact-backed file_patch bridge interruption', async () => {
    const conversationId = createConversation()
    const run = await startAgent(conversationId)
    const store = useAiAssistantStore()
    const workspace = useWorkspaceStore()
    store.handleAgentStreamEvent({
      requestId: run.requestId,
      type: 'run_started',
      runId: 'run-patch-bridge-gap',
      startedAt: new Date().toISOString(),
    })
    const events = [
      canonicalEvent('run-patch-bridge-gap', 1, 'execution', 'agent_started', {
        requestId: run.requestId,
        inputMessageId: 1,
        assistantMessageId: run.assistantMessageId,
        modelIdentity: { provider: 'openai', model: 'gpt-4o-mini' },
        contextVersion: 1,
      }),
      canonicalEvent('run-patch-bridge-gap', 2, 'execution', 'tool_call_requested', {
        stepId: 'step-1', callId: 'call-1', tool: 'file_patch', argumentsPreview: { path: 'note.md' }, argumentsDigest: 'digest', startedAt: 1_002,
      }),
      canonicalEvent('run-patch-bridge-gap', 3, 'artifact', 'artifact_created', {
        artifactId: 'artifact-1', callId: 'call-1', kind: 'file_patch', path: 'note.md', beforeHash: 'before', afterHash: 'after', operation: 'update', diff: '-old\n+new', additions: 1, deletions: 1, createdAt: 1_003, expiresAt: 10_000,
      }),
      canonicalEvent('run-patch-bridge-gap', 4, 'artifact', 'approval_required', {
        approvalId: 'approval-1', callId: 'call-1', artifactId: 'artifact-1', deadlineAt: 10_000,
      }),
      canonicalEvent('run-patch-bridge-gap', 6, 'recovery', 'run_failed', {
        code: 'agent_bridge_failed', message: 'Agent 服务暂时不可用', retryable: true,
      }),
    ]
    ;(window as any).electronAPI.agent.getRun.mockResolvedValue({
      success: true,
      data: {
        run: { id: 'run-patch-bridge-gap', taskId: 'task-1' },
        events,
        sources: [],
        recovery: { recoverable: true, checkpointAvailable: true, reason: '将从已确认的事件和消息继续。' },
      },
    })

    await store.hydrateAgentHistory('workspace-1', [workspace.getAiAssistantConversationById(conversationId)!])

    expect(store.getMessageAgentRecovery(conversationId, run.assistantMessageId, 'run-patch-bridge-gap')).toBeNull()
    expect(store.getMessageAgentDisplayEvents(conversationId, run.assistantMessageId).find(event => event.kind === 'tool_call')).toMatchObject({
      callId: 'call-1',
      status: 'completed',
    })
  })

  it('snapshots model identity at request time and keeps the user prompt as a user bubble', async () => {
    const conversationId = createConversation()
    const run = await startAgent(conversationId)
    const workspace = useWorkspaceStore()
    const conversation = workspace.getAiAssistantConversationById(conversationId)!

    expect(agentApi.start).toHaveBeenCalledWith(run.requestId, 'workspace-1', expect.objectContaining({
      input: '检查工作空间',
    }))
    expect(conversation.messages.at(-2)).toMatchObject({ role: 'user', text: '检查工作空间' })
    expect(conversation.messages.at(-1)).toMatchObject({
      role: 'assistant',
      mode: 'agent',
      modelIdentity: { provider: 'openai', model: 'gpt-4o-mini', displayName: 'GPT 4o Mini' },
    })

    useSettingsStore().settings.ai.chat.model = 'gpt-5-later'
    useAiAssistantStore().handleAgentStreamEvent({
      requestId: run.requestId,
      type: 'run_started',
      runId: 'run-1',
      startedAt: new Date().toISOString(),
    })

    expect(conversation.messages.at(-1)?.modelIdentity).toEqual({
      provider: 'openai', model: 'gpt-4o-mini', displayName: 'GPT 4o Mini',
    })
    expect(conversation.messages.at(-1)?.runId).toBe('run-1')
  })

  it('routes events to the request conversation after the active conversation changes', async () => {
    const workspace = useWorkspaceStore()
    const conversationA = createConversation()
    const run = await startAgent(conversationA)
    const assistantMessageId = run.assistantMessageId

    workspace.startTemporaryAiAssistantConversation()
    const conversationB = workspace.ensureAiAssistantConversationForRequest()

    useAiAssistantStore().handleAgentStreamEvent({
      requestId: run.requestId,
      type: 'delta',
      runId: 'run-a',
      text: '原会话回答',
      content: '原会话回答',
    })

    expect(workspace.getAiAssistantConversationById(conversationA)?.messages.find(message => message.id === assistantMessageId)?.text)
      .toBe('原会话回答')
    expect(workspace.getAiAssistantConversationById(conversationB)?.messages.some(message => message.text.includes('原会话回答')))
      .toBe(false)
  })

  it('persists bounded redacted tool arguments without tool bubbles, raw observations, or private reasoning', async () => {
    const conversationId = createConversation()
    const run = await startAgent(conversationId)
    const store = useAiAssistantStore()
    const workspace = useWorkspaceStore()
    const beforeMessageCount = workspace.getAiAssistantConversationById(conversationId)!.messages.length
    const hugeObservation = `SECRET-${'x'.repeat(20_000)}`

    store.handleAgentStreamEvent({
      requestId: run.requestId,
      type: 'timeline',
      runId: 'run-compact',
      step: 1,
      stepId: 'step-1',
      status: 'running',
      summary: '接下来读取文件',
    })
    store.handleAgentStreamEvent({
      requestId: run.requestId,
      type: 'tool_call',
      runId: 'run-compact',
      step: 1,
      stepId: 'step-1',
      callId: 'call-1',
      tool: 'file_read',
      arguments: { path: 'secret.md' },
      thought_summary: 'hidden chain of thought',
      agentEvents: [
        canonicalEvent('run-compact', 1, 'execution', 'thought_summary', { stepId: 'step-1', callId: 'call-1', summary: 'hidden chain of thought' }),
        canonicalEvent('run-compact', 2, 'execution', 'tool_call_requested', {
          stepId: 'step-1', callId: 'call-1', tool: 'file_read',
          argumentsPreview: { path: 'secret.md', apiKey: '[REDACTED]' }, argumentsDigest: 'sha256:test', startedAt: 1_002,
        }),
      ],
    })
    store.handleAgentStreamEvent({
      requestId: run.requestId,
      type: 'tool_result',
      runId: 'run-compact',
      step: 1,
      stepId: 'step-1',
      callId: 'call-1',
      result: {
        tool: 'file_read',
        success: true,
        status: 'completed',
        uiSummary: '已读取 docs/guide.md',
        modelContext: { facts: ['文件已读取'], structuredData: { path: 'docs/guide.md' } },
        error: null,
        truncated: false,
      },
      agentEvents: [canonicalEvent('run-compact', 3, 'execution', 'tool_result_recorded', {
        stepId: 'step-1', callId: 'call-1', tool: 'file_read', status: 'completed', durationMs: 12,
        uiSummary: '已读取 docs/guide.md', modelContext: { facts: ['文件已读取'], structuredData: { path: 'docs/guide.md' } },
      })],
    })
    store.handleAgentStreamEvent({
      requestId: run.requestId,
      type: 'sources',
      runId: 'run-compact',
      sources: [{ path: 'docs/guide.md', text: '片段内容'.repeat(100), score: 0.9 }],
      agentEvents: [canonicalEvent('run-compact', 4, 'execution', 'retrieval_completed', {
        retrievalId: 'retrieval-1', callId: 'call-1', tool: 'rag_search', queryDigest: 'sha256:q',
        sourceIds: ['source-1'], sourceCount: 1, durationMs: 8,
      })],
      agentSources: [{ sourceId: 'source-1', retrievalId: 'retrieval-1', taskId: 'task-1', runId: 'run-compact', path: 'docs/guide.md', snippet: '片段内容', score: 0.9 }],
    })

    const conversation = workspace.getAiAssistantConversationById(conversationId)!
    const assistant = conversation.messages.find(message => message.id === run.assistantMessageId)!
    const serialized = JSON.stringify(assistant)
    expect(conversation.messages).toHaveLength(beforeMessageCount)
    expect(conversation.messages.some(message => (message.role as string) === 'tool')).toBe(false)
    expect(assistant.timeline?.some(step => step.detail?.includes('已读取 docs/guide.md'))).toBe(true)
    expect(assistant.timeline?.flatMap(step => step.outputs).some(output => output.path === 'docs/guide.md')).toBe(true)
    const persistedArguments = assistant.timeline
      ?.find(step => step.id === 'step-1')
      ?.outputs.find(output => output.title === '调用参数')?.content
    expect(persistedArguments).toContain('secret.md')
    expect(persistedArguments).toContain('[REDACTED]')
    expect(persistedArguments).not.toContain('never-save-this')
    expect((persistedArguments?.length || 0)).toBeLessThanOrEqual(4_000)
    expect(serialized).not.toContain(hugeObservation)
    expect(serialized).not.toContain('never-save-this')
    expect(serialized).not.toContain('hidden chain of thought')
    expect(serialized.length).toBeLessThan(5_000)

    const displayEvents = store.getMessageAgentDisplayEvents(conversationId, run.assistantMessageId)
    expect(displayEvents.map(event => event.kind)).toEqual(['thought', 'tool_call'])
    expect(displayEvents[0]?.content).toBe('hidden chain of thought')
    expect(displayEvents[1]?.argumentsPreview).toContain('secret.md')
    expect(displayEvents[1]?.argumentsPreview).toContain('[REDACTED]')
    expect(displayEvents[1]?.argumentsPreview).not.toContain('never-save-this')
    expect(displayEvents[1]).toMatchObject({ kind: 'tool_call', status: 'completed' })
    expect(JSON.stringify(displayEvents)).not.toContain(hugeObservation)
    expect(JSON.stringify(displayEvents)).not.toContain('已读取 docs/guide.md')
  })

  it('persists every RAG source returned by the Agent', async () => {
    const conversationId = createConversation()
    const run = await startAgent(conversationId)
    const store = useAiAssistantStore()
    const sources = Array.from({ length: 12 }, (_, index) => ({
      path: `docs/source-${index + 1}.md`,
      text: `来源片段 ${index + 1}`,
      score: 1 - index / 100,
    }))

    store.handleAgentStreamEvent({
      requestId: run.requestId,
      type: 'sources',
      runId: 'run-all-sources',
      sources,
      agentEvents: [canonicalEvent('run-all-sources', 1, 'execution', 'retrieval_completed', {
        retrievalId: 'retrieval-all', callId: 'call-search', tool: 'rag_search', queryDigest: 'sha256:q',
        sourceIds: sources.map((_, index) => `source-${index + 1}`), sourceCount: sources.length, durationMs: 20,
      })],
      agentSources: sources.map((source, index) => ({
        sourceId: `source-${index + 1}`, retrievalId: 'retrieval-all', taskId: 'task-1', runId: 'run-all-sources',
        path: source.path, snippet: source.text, score: source.score,
      })),
    })

    const message = useWorkspaceStore().getAiAssistantConversationById(conversationId)!.messages
      .find(item => item.id === run.assistantMessageId)!
    const sourceOutputs = message.timeline
      ?.find(step => step.id === 'agent-sources')
      ?.outputs.filter(output => output.type === 'source')
    expect(sourceOutputs).toHaveLength(12)
    expect(sourceOutputs?.at(-1)?.path).toBe('docs/source-12.md')
    expect(message.agentSummary?.sourceCount).toBe(12)
  })

  it('persists a friendly error and technical detail, then removes the run mapping', async () => {
    const conversationId = createConversation()
    const run = await startAgent(conversationId)
    const store = useAiAssistantStore()

    store.handleAgentStreamEvent({
      requestId: run.requestId,
      type: 'error',
      runId: 'run-error',
      error: {
        code: 'TOOL_TIMEOUT',
        message: '读取文件超时，请重试。',
        technical_detail: 'file_read exceeded 30s',
        retryable: true,
      },
    })

    const message = useWorkspaceStore().getAiAssistantConversationById(conversationId)!.messages
      .find(item => item.id === run.assistantMessageId)!
    expect(message.text).toBe('读取文件超时，请重试。')
    expect(message.agentSummary).toMatchObject({
      status: 'error',
      error: { message: '读取文件超时，请重试。', technicalDetail: 'file_read exceeded 30s' },
    })
    expect(store.agentRunsByConversationId[conversationId]).toBeUndefined()
    expect(store.agentRequestIdToConversationId[run.requestId]).toBeUndefined()
  })

  it('cancels through the agent API and ignores late events', async () => {
    const conversationId = createConversation()
    const run = await startAgent(conversationId)
    const store = useAiAssistantStore()
    const workspace = useWorkspaceStore()

    await store.cancelAgentConversation(conversationId)
    const textAfterCancel = workspace.getAiAssistantConversationById(conversationId)!.messages
      .find(message => message.id === run.assistantMessageId)!.text
    store.handleAgentStreamEvent({
      requestId: run.requestId,
      type: 'delta',
      runId: 'run-late',
      text: '迟到内容',
      content: '迟到内容',
    })

    expect(agentApi.cancel).toHaveBeenCalledWith(run.requestId)
    expect(store.agentRunsByConversationId[conversationId]).toBeUndefined()
    expect(store.agentRequestIdToConversationId[run.requestId]).toBeUndefined()
    expect(workspace.getAiAssistantConversationById(conversationId)!.messages
      .find(message => message.id === run.assistantMessageId)!.text).toBe(textAfterCancel)
  })

  it('starts without consulting RAG index state', async () => {
    const conversationId = createConversation()
    const store = useAiAssistantStore()
    store.indexResultsByWorkspaceId['workspace-1'] = { exists: false, documentCount: 0 }

    await startAgent(conversationId, '列出文件')

    expect(agentApi.start).toHaveBeenCalledOnce()
  })

  it('locks the conversation before asynchronous history preparation', async () => {
    const conversationId = createConversation()
    const store = useAiAssistantStore()
    let resolveHistory!: (value: []) => void
    vi.spyOn(store, 'buildConversationHistoryForRequest').mockImplementation(() => new Promise(resolve => {
      resolveHistory = resolve as typeof resolveHistory
    }) as any)

    const first = store.startAgentInConversation({ workspaceId: 'workspace-1', conversationId, text: '第一次', aiName: 'AI' })
    const second = await store.startAgentInConversation({ workspaceId: 'workspace-1', conversationId, text: '第二次', aiName: 'AI' })
    expect(second.success).toBe(false)

    resolveHistory([])
    await first
    expect(agentApi.start).toHaveBeenCalledOnce()
  })

  it('cancels an Agent during history preparation without starting IPC', async () => {
    const conversationId = createConversation()
    const store = useAiAssistantStore()
    let resolveHistory!: (value: []) => void
    vi.spyOn(store, 'buildConversationHistoryForRequest').mockImplementation(() => new Promise(resolve => {
      resolveHistory = resolve as typeof resolveHistory
    }) as any)

    const start = store.startAgentInConversation({ workspaceId: 'workspace-1', conversationId, text: '稍后取消', aiName: 'AI' })
    expect(store.isConversationRunningAgent(conversationId)).toBe(true)
    expect(await store.cancelAgentConversation(conversationId)).toEqual({ success: true })
    resolveHistory([])

    expect(await start).toEqual({ success: true, cancelled: true })
    expect(agentApi.start).not.toHaveBeenCalled()
    expect(store.agentStartingConversationIds[conversationId]).toBeUndefined()
  })


  it('deduplicates tool events by callId and does not regress a completed result', async () => {
    const conversationId = createConversation()
    const run = await startAgent(conversationId)
    const store = useAiAssistantStore()
    const result = {
      requestId: run.requestId,
      type: 'tool_result' as const,
      runId: 'run-dedupe', step: 1, stepId: 'step-1', callId: 'call-1',
      result: {
        tool: 'file_read', success: true, status: 'completed', uiSummary: '读取完成',
        modelContext: { facts: ['读取完成'], structuredData: {} }, error: null, truncated: false,
      },
      agentEvents: [canonicalEvent('run-dedupe', 2, 'execution', 'tool_result_recorded', {
        stepId: 'step-1', callId: 'call-1', tool: 'file_read', status: 'completed', durationMs: 10,
        uiSummary: '读取完成', modelContext: { facts: ['读取完成'], structuredData: {} },
      })],
    }
    store.handleAgentStreamEvent(result)
    store.handleAgentStreamEvent(result)
    store.handleAgentStreamEvent({
      requestId: run.requestId, type: 'tool_call', runId: 'run-dedupe', step: 1,
      stepId: 'step-1', callId: 'call-1', tool: 'file_read', arguments: { path: 'late.md', token: 'late-secret' }, thought_summary: '',
      agentEvents: [canonicalEvent('run-dedupe', 1, 'execution', 'tool_call_requested', {
        stepId: 'step-1', callId: 'call-1', tool: 'file_read',
        argumentsPreview: { path: 'late.md', token: '[REDACTED]' }, argumentsDigest: 'sha256:late', startedAt: 1_001,
      })],
    })

    const currentMessage = useWorkspaceStore().getAiAssistantConversationById(conversationId)!.messages
      .find(item => item.id === run.assistantMessageId)!
    expect(currentMessage.agentSummary?.toolCallCount).toBe(1)
    const completedStep = currentMessage.timeline?.find(step => step.id === 'step-1')
    expect(completedStep?.status).toBe('completed')
    const persistedArguments = completedStep?.outputs.find(output => output.title === '调用参数')?.content
    expect(persistedArguments).toContain('late.md')
    expect(persistedArguments).toContain('[REDACTED]')
    expect(persistedArguments).not.toContain('late-secret')
  })

  it('keeps the run mapped when cancellation is rejected', async () => {
    agentApi.cancel.mockResolvedValueOnce({ success: false, error: '取消失败' })
    const conversationId = createConversation()
    const run = await startAgent(conversationId)
    const store = useAiAssistantStore()

    const result = await store.cancelAgentConversation(conversationId)

    expect(result).toEqual({ success: false, error: '取消失败' })
    expect(store.agentRunsByConversationId[conversationId]?.requestId).toBe(run.requestId)
    expect(store.agentRequestIdToConversationId[run.requestId]).toBe(conversationId)
  })

  it('finishes active timeline steps when cancellation succeeds', async () => {
    const conversationId = createConversation()
    const run = await startAgent(conversationId)
    const store = useAiAssistantStore()
    store.handleAgentStreamEvent({
      requestId: run.requestId, type: 'tool_call', runId: 'run-cancel', step: 1,
      stepId: 'step-active', callId: 'call-active', tool: 'file_read', arguments: {}, thought_summary: '',
      agentEvents: [canonicalEvent('run-cancel', 1, 'execution', 'tool_call_requested', {
        stepId: 'step-active', callId: 'call-active', tool: 'file_read',
        argumentsPreview: {}, argumentsDigest: 'sha256:empty', startedAt: 1_001,
      })],
    })

    await store.cancelAgentConversation(conversationId)

    const message = useWorkspaceStore().getAiAssistantConversationById(conversationId)!.messages
      .find(item => item.id === run.assistantMessageId)!
    expect(message.agentSummary?.status).toBe('cancelled')
    expect(message.timeline?.every(step => step.status !== 'active' && step.status !== 'pending')).toBe(true)
    expect(message.timeline?.find(step => step.id === 'step-active')).toMatchObject({
      status: 'completed',
      detail: '运行已取消。',
    })
    expect(message.timeline?.find(step => step.id === 'step-active')?.endedAt).toEqual(expect.any(Number))
  })

  it('persists tool failure technical detail in the collapsed error output', async () => {
    const conversationId = createConversation()
    const run = await startAgent(conversationId)
    const store = useAiAssistantStore()
    store.handleAgentStreamEvent({
      requestId: run.requestId, type: 'tool_result', runId: 'run-tool-error', step: 1,
      stepId: 'step-error', callId: 'call-error',
      result: {
        tool: 'file_read', success: false, status: 'failed', uiSummary: '读取失败',
        modelContext: { facts: [], structuredData: {} },
        error: { code: 'workspace_security_error', message: '无法读取文件。', technical_detail: 'WorkspaceSecurityError', recoverable: false },
        truncated: false,
      },
      agentEvents: [
        canonicalEvent('run-tool-error', 1, 'execution', 'tool_call_requested', {
          stepId: 'step-error', callId: 'call-error', tool: 'file_read', argumentsPreview: {}, argumentsDigest: 'sha256:empty', startedAt: 1_001,
        }),
        canonicalEvent('run-tool-error', 2, 'execution', 'tool_result_recorded', {
          stepId: 'step-error', callId: 'call-error', tool: 'file_read', status: 'failed', durationMs: 9,
          uiSummary: '读取失败', modelContext: { facts: [], structuredData: {} },
          error: { code: 'workspace_security_error', message: '无法读取文件。', technicalDetail: 'WorkspaceSecurityError', recoverable: false },
        }),
      ],
    })

    const message = useWorkspaceStore().getAiAssistantConversationById(conversationId)!.messages
      .find(item => item.id === run.assistantMessageId)!
    expect(message.timeline?.find(step => step.id === 'step-error')?.outputs.find(output => output.type === 'error')).toMatchObject({
      type: 'error',
      content: '读取失败',
      technicalDetail: 'WorkspaceSecurityError',
    })
  })

  it('stores file proposals and resolves them through the Agent approval API', async () => {
    const conversationId = createConversation()
    const run = await startAgent(conversationId)
    const store = useAiAssistantStore()
    ;(window as any).electronAPI.agent.listApprovals.mockResolvedValueOnce({
      success: true,
      data: [{
        approvalId: 'approval-1', artifactId: 'artifact-1', taskId: 'task-1', runId: 'run-approval', workspaceId: 'workspace-1', callId: 'call-1',
        path: 'notes/a.md', operation: 'update', diff: '--- a\n+++ a\n-old\n+new', additions: 1, deletions: 1, createdAt: 1_002, deadlineAt: Date.now() + 60_000,
      }],
    })
    store.handleAgentStreamEvent({
      requestId: run.requestId,
      type: 'approval_required',
      runId: 'run-approval',
      step: 1,
      stepId: 'step-1',
      callId: 'call-1',
      approvalId: 'approval-1',
      tool: 'file_patch',
      proposal: { path: 'notes/a.md', operation: 'update', unified_diff: '--- a\n+++ a\n-old\n+new' },
      requestedAt: new Date().toISOString(),
      deadlineAt: new Date(Date.now() + 60_000).toISOString(),
      agentEvents: [
        canonicalEvent('run-approval', 1, 'execution', 'tool_call_requested', {
          stepId: 'step-1', callId: 'call-1', tool: 'file_patch', argumentsPreview: { path: 'notes/a.md' }, argumentsDigest: 'sha256:patch', startedAt: 1_001,
        }),
        canonicalEvent('run-approval', 2, 'artifact', 'artifact_created', {
          artifactId: 'artifact-1', callId: 'call-1', kind: 'file_patch', path: 'notes/a.md',
          beforeHash: 'sha256:before', afterHash: 'sha256:after', operation: 'update', diff: '--- a\n+++ a\n-old\n+new',
          additions: 1, deletions: 1, createdAt: 1_002, expiresAt: Date.now() + 60_000,
        }),
        canonicalEvent('run-approval', 3, 'artifact', 'approval_required', {
          approvalId: 'approval-1', callId: 'call-1', artifactId: 'artifact-1', deadlineAt: Date.now() + 60_000,
        }),
      ],
    })

    await vi.waitFor(() => expect(store.getWorkspacePendingFileReviews('workspace-1')).toEqual([
      expect.objectContaining({ approvalId: 'approval-1', path: 'notes/a.md', status: 'pending' }),
    ]))
    const result = await store.resolvePendingFileReview('workspace-1', 'approval-1', true)
    expect((window as any).electronAPI.agent.resolveApproval).toHaveBeenCalledWith('workspace-1', 'approval-1', true)
    expect(result).toEqual({ success: true, data: { applied: true } })
    expect(store.getWorkspacePendingFileReviews('workspace-1')).toEqual([])
    expect(store.getMessageAgentDisplayEvents(conversationId, run.assistantMessageId))
      .toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'file_review' })]))
  })
})
