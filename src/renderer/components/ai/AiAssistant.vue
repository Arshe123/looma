<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { Bot, Clipboard, Copy, Database, History, Loader2, MessageSquare, Plus, Send, Settings, Sparkles, Square } from 'lucide-vue-next'
import { useWorkspaceStore } from '@/renderer/stores/workspace'
import { useSettingsStore } from '@/renderer/stores/settings'
import { useAiAssistantStore } from '@/renderer/stores/ai-assistant'
import { normalizeAiAssistantSourcePath } from '@/renderer/stores/workspace-ai-utils'
import type { AiAssistantMessage, AiAssistantMessageAction } from '@/renderer/stores/workspace'
import { getChatContextWindowTokens } from '@/shared/utils/app-settings'
import { dispatchOpenNoteRef, parseWorkspaceNoteLinkHref } from '@/shared/utils/note-link-ref'
import AgentMemoryUpdateNotice from './AgentMemoryUpdateNotice.vue'
import AgentContextUsageRing from './AgentContextUsageRing.vue'
import AiMarkdown from './AiMarkdown.vue'
import AiQuestionNav from './AiQuestionNav.vue'
import { useAiChatHistory } from './useAiChatHistory'
import AgentConversationFlow from './AgentConversationFlow.vue'
import AgentFileReviewFloat from './AgentFileReviewFloat.vue'
import AgentRagSources from './AgentRagSources.vue'
import type { AgentFileReviewDisplayData } from './agentConversationDisplay'
import type { AgentRagSourceDisplayItem } from './agentRagSources'
import { formatMessageTime } from './messageTime'

const workspaceStore = useWorkspaceStore()
const settingsStore = useSettingsStore()
const aiAssistStore = useAiAssistantStore()
const BUILD_INDEX_ACTION_TYPE: AiAssistantMessageAction['type'] = 'build-index'

const messagesRef = ref<HTMLElement | null>(null)
const composerRef = ref<HTMLTextAreaElement | null>(null)
const contextMenuRef = ref<HTMLElement | null>(null)
const copiedMessageId = ref<number | null>(null)
const messageTimeNow = ref(Date.now())
const aiContextMenu = ref({
  visible: false,
  top: 0,
  left: 0,
  source: null as 'messages' | 'composer' | null,
  selectedText: '',
})

const hasWorkspace = computed(() => Boolean(workspaceStore.activeWorkspaceId))
const activeConversation = computed(() => workspaceStore.activeAiAssistantConversation)
const activeConversationId = computed(() => workspaceStore.aiAssistant.activeConversationId)
const contextUsage = computed(() => {
  const id = activeConversationId.value
  if (!hasWorkspace.value || workspaceStore.isAiAssistantStateBlocked || workspaceStore.aiAssistant.isTemporaryConversation || !id) return undefined
  return aiAssistStore.contextUsageByConversationId[id]
})
const contextWindowTokens = computed(() => getChatContextWindowTokens(settingsStore.aiSettings.chat))
const messages = computed(() => activeConversation.value.messages)
const {
  visibleMessages, questions, hasEarlier, loadingEarlier, loadEarlier,
  activeQuestionId, highlightedQuestionId, jumpToQuestion,
  handleScroll, scrollToBottom, followingLatest,
} = useAiChatHistory(messages, () => JSON.stringify([workspaceStore.activeWorkspaceId, activeConversationId.value]), messagesRef)
const isAgentRunning = computed(() => aiAssistStore.isConversationRunningAgent(activeConversationId.value))
const isGenerating = computed(() => isAgentRunning.value)
const isIndexing = computed(() => aiAssistStore.isWorkspaceIndexing(workspaceStore.activeWorkspaceId))
const isBuildIndexDisabled = computed(() => aiAssistStore.isBuildIndexDisabled(workspaceStore.activeWorkspaceId))
const question = computed({
  get: () => activeConversation.value.draft,
  set: (value: string) => workspaceStore.setAiAssistantDraft(value),
})
const canAsk = computed(() => (
  hasWorkspace.value
  && !workspaceStore.isAiAssistantStateBlocked
  && !isGenerating.value
  && question.value.trim().length > 0
))
const canAskWithText = computed(() => (
  hasWorkspace.value
  && !workspaceStore.isAiAssistantStateBlocked
  && !isGenerating.value
))
const inputPlaceholder = computed(() => {
  if (!hasWorkspace.value) return '请先打开工作空间'
  if (workspaceStore.aiAssistantLoadStatus === 'loading') return '正在加载 AI 会话...'
  if (workspaceStore.aiAssistantLoadStatus === 'error') return '会话加载失败，请重新打开工作空间后重试'
  if (isGenerating.value) return 'Agent 正在执行...'
  return '让 Agent 读取、检索并处理当前工作空间'
})
const COMPOSER_MIN_HEIGHT = 58
const COMPOSER_MAX_HEIGHT = 168
const resizeComposer = () => {
  nextTick(() => {
    const textarea = composerRef.value
    if (!textarea) return

    textarea.style.height = 'auto'
    const height = Math.min(Math.max(textarea.scrollHeight, COMPOSER_MIN_HEIGHT), COMPOSER_MAX_HEIGHT)
    textarea.style.height = `${height}px`
    textarea.style.overflowY = textarea.scrollHeight > COMPOSER_MAX_HEIGHT ? 'auto' : 'hidden'
  })
}
const providerLabels: Record<string, string> = {
  ollama: 'Ollama',
  openai: 'OpenAI',
  'openai-compatible': 'OpenAI Compatible',
  deepseek: 'DeepSeek',
  qwen: '阿里云百炼',
  custom: '自定义 HTTP API',
}
const aiDisplayName = computed(() => {
  const chat = settingsStore.aiSettings.chat
  const provider = providerLabels[chat.provider] ?? chat.provider
  const model = chat.model?.trim() || '未选择模型'
  return `${provider} · ${model}`
})
const getMessageAiName = (message: AiAssistantMessage) => message.modelIdentity?.displayName || message.aiName?.trim() || 'Looma AI'
const getMessageDisplayEvents = (message: AiAssistantMessage) => (
  aiAssistStore.getMessageAgentDisplayEvents(activeConversationId.value, message.id)
)
const getMessageApprovals = (message: AiAssistantMessage) => {
  const run = aiAssistStore.getConversationAgentRun(activeConversationId.value)
  if (!run || run.assistantMessageId !== message.id) return []
  return aiAssistStore.getConversationAgentApprovals(activeConversationId.value)
}

const openAgentDiff = (review: AgentFileReviewDisplayData) => {
  const conversationId = activeConversationId.value
  const workspaceId = workspaceStore.activeWorkspaceId
  if (!conversationId || !workspaceId) return
  const opened = workspaceStore.openAgentDiffPage({ workspaceId, conversationId, ...review })
  if (!opened) appendMessage('system', '无法打开文件对比：文件路径或审批信息无效。')
}

const openAgentRagSource = (source: AgentRagSourceDisplayItem) => {
  const path = normalizeAiAssistantSourcePath(source.path)
  if (!path) {
    appendMessage('system', '无法打开检索来源：来源路径无效。')
    return
  }
  workspaceStore.openFileTab(path)
}

const handleChatMarkdownLink = (event: MouseEvent) => {
  if (event.button > 1 || !(event.target instanceof Element) || !(event.currentTarget instanceof HTMLElement)) return
  const href = event.target.closest('.ai-markdown a[href]')?.getAttribute('href')
  if (!href || /^https?:\/\//i.test(href)) return

  // 非网页链接不能回退成相对于 Electron 页面（或开发服务器）的导航。
  event.preventDefault()
  const workspaceId = event.currentTarget.dataset.chatWorkspaceId
  if (!workspaceId || workspaceId !== workspaceStore.activeWorkspaceId) return
  const link = parseWorkspaceNoteLinkHref(href)
  if (link) dispatchOpenNoteRef({ ...link, workspaceId })
}

const appendMessage = (role: 'assistant' | 'user' | 'system', text: string, actions?: AiAssistantMessageAction[], meta?: { aiName?: string }) => {
  const id = workspaceStore.appendAiAssistantMessage(role, text, actions, meta)
  scrollToBottom()
  return id
}

const appendToDraft = (text: string) => {
  const value = text.trim()
  if (!value) return
  const current = question.value.trimEnd()
  question.value = current ? `${current}\n\n${value}` : value
  nextTick(() => composerRef.value?.focus())
}

const closeAiContextMenu = () => {
  aiContextMenu.value.visible = false
}

const getContainedSelectionText = (container: HTMLElement | null) => {
  if (!container) return ''
  const selection = window.getSelection()
  if (!selection || selection.rangeCount === 0) return ''

  const range = selection.getRangeAt(0)
  const ancestor = range.commonAncestorContainer
  const node = ancestor.nodeType === Node.ELEMENT_NODE ? ancestor : ancestor.parentElement
  if (!node || !container.contains(node)) return ''

  return selection.toString().trim()
}

const getComposerSelectedText = () => {
  const textarea = composerRef.value
  if (!textarea) return ''
  const start = textarea.selectionStart ?? 0
  const end = textarea.selectionEnd ?? 0
  if (start === end) return ''
  return textarea.value.slice(Math.min(start, end), Math.max(start, end)).trim()
}

const positionAiContextMenu = (event: MouseEvent) => {
  aiContextMenu.value.left = event.clientX
  aiContextMenu.value.top = event.clientY

  nextTick(() => {
    const menu = contextMenuRef.value
    if (!menu || !aiContextMenu.value.visible) return

    const rect = menu.getBoundingClientRect()
    const margin = 8
    aiContextMenu.value.left = Math.min(event.clientX, window.innerWidth - rect.width - margin)
    aiContextMenu.value.top = Math.min(event.clientY, window.innerHeight - rect.height - margin)
    aiContextMenu.value.left = Math.max(margin, aiContextMenu.value.left)
    aiContextMenu.value.top = Math.max(margin, aiContextMenu.value.top)
  })
}

const openMessagesContextMenu = (event: MouseEvent) => {
  const selectedText = getContainedSelectionText(messagesRef.value)
  if (!selectedText) return

  event.preventDefault()
  aiContextMenu.value = {
    visible: true,
    top: event.clientY,
    left: event.clientX,
    source: 'messages',
    selectedText,
  }
  positionAiContextMenu(event)
}

const openComposerContextMenu = (event: MouseEvent) => {
  event.preventDefault()
  aiContextMenu.value = {
    visible: true,
    top: event.clientY,
    left: event.clientX,
    source: 'composer',
    selectedText: getComposerSelectedText(),
  }
  positionAiContextMenu(event)
}

const copySelectedContextText = async () => {
  const text = aiContextMenu.value.selectedText.trim()
  if (!text) return
  await navigator.clipboard.writeText(text)
  closeAiContextMenu()
}

const pasteIntoComposer = async () => {
  if (aiContextMenu.value.source !== 'composer') return
  const text = await navigator.clipboard.readText()
  appendToDraft(text)
  closeAiContextMenu()
}

const addSelectionToComposer = () => {
  if (aiContextMenu.value.source !== 'messages') return
  appendToDraft(aiContextMenu.value.selectedText)
  closeAiContextMenu()
}

const explainSelection = async () => {
  if (aiContextMenu.value.source !== 'messages') return
  const selectedText = aiContextMenu.value.selectedText.trim()
  if (!selectedText) return

  const prompt = `请解释以下内容：\n\n${selectedText}`
  closeAiContextMenu()

  if (!canAskWithText.value) {
    appendToDraft(prompt)
    return
  }

  question.value = prompt
  await nextTick()
  askQuestion().catch(console.error)
}

const handleDocumentClick = (event: MouseEvent) => {
  if (!aiContextMenu.value.visible) return
  if (contextMenuRef.value?.contains(event.target as Node)) return
  closeAiContextMenu()
}

const getActiveWorkspaceId = () => {
  const workspaceId = workspaceStore.activeWorkspaceId
  if (!workspaceId) {
    appendMessage('system', '请先打开一个工作空间。')
    return null
  }
  return workspaceId
}

const openIndexLibrary = () => {
  const workspaceId = getActiveWorkspaceId()
  if (!workspaceId) return
  workspaceStore.openRagIndexPage()
}

const checkIndexStatus = () => aiAssistStore.refreshWorkspaceIndexStatus(workspaceStore.activeWorkspaceId)

const indexWorkspace = async () => {
  const workspaceId = getActiveWorkspaceId()
  if (!workspaceId || isBuildIndexDisabled.value) return

  const conversationId = workspaceStore.ensureAiAssistantConversationForRequest()
  const result = await aiAssistStore.startWorkspaceIndex({ workspaceId, conversationId })
  if (!result?.success && result?.error && !result.errorDisplayed) {
    workspaceStore.appendAiAssistantMessageToConversation(conversationId, 'system', result.error)
  }
  scrollToBottom()
}

const askQuestion = async () => {
  const workspaceId = getActiveWorkspaceId()
  const text = question.value.trim()
  if (!workspaceId || !text || isGenerating.value) return
  const conversationId = workspaceStore.ensureAiAssistantConversationForRequest()
  const result = await aiAssistStore.startAgentInConversation({
    workspaceId,
    conversationId,
    text,
    aiName: aiDisplayName.value,
  })
  if (!result?.success && result?.error && !result.errorDisplayed) {
    appendMessage('system', result.error)
  }
  scrollToBottom()
}

const cancelCurrentGeneration = async () => {
  const conversationId = activeConversationId.value
  if (!conversationId) return
  const result = await aiAssistStore.cancelAgentConversation(conversationId)
  if (result && !result.success) appendMessage('system', result.error || '取消 Agent 运行失败。')
}

const copyMessage = async (message: AiAssistantMessage) => {
  const text = message.text.trim()
  if (!text) return

  try {
    await navigator.clipboard.writeText(text)
    copiedMessageId.value = message.id
    window.setTimeout(() => {
      if (copiedMessageId.value === message.id) copiedMessageId.value = null
    }, 1400)
  } catch (error) {
    appendMessage('system', '复制失败，请检查浏览器剪贴板权限后重试。')
    console.error(error)
  }
}

const handleComposerKeydown = (event: KeyboardEvent) => {
  if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return

  event.preventDefault()
  if (canAsk.value) {
    askQuestion().catch(console.error)
  }
}

const runAction = (action: AiAssistantMessageAction) => {
  if (action.type === BUILD_INDEX_ACTION_TYPE) {
    indexWorkspace().catch(console.error)
  }
}

const isActionDisabled = (action: AiAssistantMessageAction) =>
  action.type === BUILD_INDEX_ACTION_TYPE ? isBuildIndexDisabled.value : true

const isMessageStreaming = (message: AiAssistantMessage) => {
  const agentRun = aiAssistStore.getConversationAgentRun(activeConversationId.value)
  return Boolean(message.role === 'assistant' && message.id === agentRun?.assistantMessageId)
}

const backfillLegacyAiNames = () => {
  if (!settingsStore.isLoaded) return
  workspaceStore.backfillAiAssistantMessageNames(aiDisplayName.value)
}

const createConversation = () => {
  // AI/index request state is managed by aiAssistStore
  workspaceStore.startTemporaryAiAssistantConversation()
  scrollToBottom()
  nextTick(() => composerRef.value?.focus())
}

onMounted(() => {
  document.addEventListener('click', handleDocumentClick)
  aiAssistStore.ensureAgentStreamEventSubscription()
  workspaceStore.removeAiAssistantMessagesByText(['Not Found'])
  backfillLegacyAiNames()
  scrollToBottom()
  resizeComposer()
  checkIndexStatus().catch(console.error)
  aiAssistStore.refreshPendingFileReviews(workspaceStore.activeWorkspaceId).catch(console.error)
})

onBeforeUnmount(() => {
  document.removeEventListener('click', handleDocumentClick)
})

watch([() => workspaceStore.activeWorkspaceId, activeConversationId, messages], scrollToBottom)
watch(question, resizeComposer)
watch(() => workspaceStore.activeWorkspaceId, (_nextWorkspaceId, oldWorkspaceId) => {
  aiAssistStore.cancelWorkspaceStreams(oldWorkspaceId).catch(console.error)
  aiAssistStore.cancelWorkspaceIndex(oldWorkspaceId).catch(console.error)
  // AI/index request state is managed by aiAssistStore
  closeAiContextMenu()
  backfillLegacyAiNames()
  checkIndexStatus().catch(console.error)
  aiAssistStore.refreshPendingFileReviews(_nextWorkspaceId).catch(console.error)
})
watch(activeConversationId, () => {
  closeAiContextMenu()
  backfillLegacyAiNames()
})
watch(() => settingsStore.isLoaded, backfillLegacyAiNames)
</script>

<template>
  <div class="relative h-full min-h-0 overflow-hidden flex flex-col bg-panel text-text-main">
    <header class="shrink-0 bg-panel px-3 py-3">
      <div class="flex items-center gap-2">
        <div class="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-accent-soft text-accent shadow-sm">
          <Sparkles :size="18" />
        </div>
        <div class="min-w-0 flex-1">
          <h1 class="truncate text-[15px] font-semibold leading-5 tracking-normal text-text-main">
            {{ aiDisplayName }}
          </h1>
          <p class="mt-0.5 truncate text-[11px] leading-4 text-text-muted">
            {{ activeConversation.title }}
          </p>
        </div>
        <div class="flex shrink-0 items-center gap-1">
            <button
              class="flex h-8 w-8 items-center justify-center rounded-lg text-text-muted transition-colors hover:bg-accent-soft hover:text-text-main"
              type="button"
              title="索引库"
              :disabled="!hasWorkspace"
              @click="openIndexLibrary"
            >
              <Database :size="16" />
            </button>
          <button
            class="flex h-8 w-8 items-center justify-center rounded-lg text-text-muted transition-colors hover:bg-accent-soft hover:text-text-main"
            type="button"
            title="AI 设置"
            @click="workspaceStore.openSettingsPage('ai')"
          >
            <Settings :size="16" />
          </button>
          <button
            class="flex h-8 w-8 items-center justify-center rounded-lg text-text-muted transition-colors hover:bg-accent-soft hover:text-text-main disabled:cursor-not-allowed disabled:text-text-subtle"
            type="button"
            title="历史对话"
            :disabled="!hasWorkspace"
            @click="workspaceStore.openAiHistoryPage()"
          >
            <History :size="16" />
          </button>
          <button
            class="flex h-8 w-8 items-center justify-center rounded-lg text-text-muted transition-colors hover:bg-accent-soft hover:text-text-main disabled:cursor-not-allowed disabled:text-text-subtle"
            type="button"
            title="新建对话"
            :disabled="!hasWorkspace"
            @click="createConversation"
          >
            <Plus :size="16" />
          </button>

        </div>
      </div>
    </header>

    <div class="relative min-h-0 flex-1">
    <div
      ref="messagesRef"
      class="h-full overflow-y-auto bg-panel px-3 py-4 [overflow-anchor:none]"
      :class="{ 'pr-12': questions.length > 0 }"
      @contextmenu="openMessagesContextMenu"
      @scroll="closeAiContextMenu(); handleScroll()"
    >
      <div data-chat-content :class="{ 'h-full': messages.length === 0 }">
      <button
        v-if="hasEarlier"
        type="button"
        class="mx-auto mb-4 block rounded-full bg-panel-soft px-3 py-1 text-[11px] text-text-muted transition-colors hover:bg-accent-soft hover:text-text-main disabled:cursor-wait"
        :disabled="loadingEarlier"
        @click="loadEarlier"
      >
        {{ loadingEarlier ? '正在显示更早的对话…' : '↑ 向上查看更早的 5 轮对话' }}
      </button>
      <div v-if="messages.length === 0" class="flex min-h-full items-center justify-center px-4 py-10 text-center">
        <div class="max-w-sm rounded-2xl border border-border-soft bg-panel p-5 shadow-sm">
          <div class="mx-auto mb-3 flex h-10 w-10 items-center justify-center rounded-xl bg-accent-soft text-accent">
            <Sparkles :size="18" />
          </div>
          <div class="text-sm font-semibold text-text-main">新对话</div>
          <p class="mt-2 text-xs leading-5 text-text-muted">
            发送消息给 AI 助手，Looma 会基于当前工作空间的内容回答你的问题。
          </p>
        </div>
      </div>
      <div v-else class="flex flex-col gap-4 text-sm">
        <div
          v-for="message in visibleMessages"
          :key="message.id"
          :data-chat-message-id="message.id"
          :data-chat-question-id="message.role === 'user' ? message.id : undefined"
          @mouseenter="messageTimeNow = Date.now()"
          :class="[
            'group/message flex',
            message.role === 'user'
              ? 'justify-end'
              : 'justify-center',
          ]"
        >
          <div
            :class="[
              message.role === 'user'
                ? 'max-w-[82%]'
                : 'w-full max-w-[90%]',
            ]"
          >
            <div
              v-if="message.role === 'system'"
              class="mb-2 flex items-center gap-2 px-1 text-center text-[10px] leading-4 text-text-subtle before:h-px before:flex-1 before:bg-border-soft after:h-px after:flex-1 after:bg-border-soft"
            >
              <span class="shrink-0">系统事件</span>
            </div>

            <div
              v-else
              :class="[
                'mb-1.5 flex items-center gap-1.5 px-1 text-[10px] leading-4 text-text-subtle',
                message.role === 'user' ? 'justify-end' : 'justify-center',
              ]"
            >
              <template v-if="message.role === 'user'">
              </template>
              <template v-else>
                <Bot :size="12" />
                <span>{{ getMessageAiName(message) }}</span>
              </template>
            </div>

            <div
              :data-chat-workspace-id="message.role === 'assistant' ? workspaceStore.activeWorkspaceId : undefined"
              @click="message.role === 'assistant' && handleChatMarkdownLink($event)"
              @auxclick="message.role === 'assistant' && handleChatMarkdownLink($event)"
              :class="[
                'break-words text-sm leading-6 select-text',
                message.role === 'assistant' ? 'mx-auto max-w-[760px] px-1 py-1 text-text-main' : '',
                message.role === 'user' ? 'whitespace-pre-wrap' : '',
                highlightedQuestionId === message.id ? 'ring-2 ring-accent/40 ring-offset-2 ring-offset-panel' : '',
                message.role === 'user'
                  ? 'rounded-2xl rounded-tr-md bg-accent px-3.5 py-3 text-white shadow-sm'
                  : message.role === 'system'
                    ? 'mx-auto max-w-[760px] px-1 py-2 text-center text-text-muted'
                    : '',
              ]"
            >
              <AgentConversationFlow
                v-if="message.role === 'assistant'"
                :message="message"
                :events="getMessageDisplayEvents(message)"
                :approvals="getMessageApprovals(message)"
                :completed="!isMessageStreaming(message)"
                @open-diff="openAgentDiff"
                @open-source="openAgentRagSource"
              />
              <AiMarkdown
                v-if="message.role === 'assistant'"
                :content="message.text"
              />
              <template v-else-if="message.role === 'system' && message.actions?.some((action) => action.type === BUILD_INDEX_ACTION_TYPE)">
                <div class="mb-1.5 font-semibold text-text-main">
                  当前工作空间还没有索引
                </div>
                <AiMarkdown :content="message.text" />
              </template>
              <AiMarkdown
                v-else-if="message.role === 'system'"
                :content="message.text"
              />
              <template v-else>
                {{ message.text }}
              </template>

              <AgentRagSources
                v-if="message.role === 'assistant' && !isMessageStreaming(message)"
                :message="message"
                @open-source="openAgentRagSource"
              />
              <div
                v-if="message.role === 'assistant' && isMessageStreaming(message)"
                class="mt-2 inline-flex items-center gap-1.5 text-[11px] text-text-muted"
              >
                <Loader2 :size="12" class="animate-spin" />
                正在生成
              </div>

            </div>

            <div
              v-for="action in message.actions || []"
              :key="`${message.id}:${action.type}`"
              class="mx-auto mt-3 max-w-[760px] px-1 py-2 text-text-main"
              :class="message.role === 'system' ? 'text-center' : 'w-full'"
            >
              <div class="mb-3 flex items-center justify-between gap-3">
                <div class="flex min-w-0 items-center gap-2">
                  <Loader2
                    v-if="isIndexing && action.type === BUILD_INDEX_ACTION_TYPE"
                    :size="14"
                    class="shrink-0 animate-spin text-text-muted"
                  />
                  <Sparkles v-else :size="14" class="shrink-0 text-accent" />
                  <span class="truncate text-xs font-medium text-text-main">
                    {{ action.title }}
                  </span>
                </div>
                <span v-if="message.role !== 'system'" class="shrink-0 text-[10px] text-text-subtle">本地 RAG</span>
              </div>
              <div class="text-xs leading-5 text-text-muted">
                {{ action.description }}
              </div>
              <button
                class="mt-3 inline-flex h-9 w-full items-center justify-center rounded-lg px-3 text-sm font-medium transition-colors"
                :class="!isActionDisabled(action)
                  ? 'bg-accent text-white hover:bg-accent-hover cursor-pointer'
                  : 'bg-panel-soft text-text-subtle cursor-not-allowed'"
                type="button"
                :disabled="isActionDisabled(action)"
                @click="runAction(action)"
              >
                {{ isIndexing && action.type === BUILD_INDEX_ACTION_TYPE ? '正在建立索引...' : action.buttonText }}
              </button>
            </div>
            <AgentMemoryUpdateNotice
              v-if="message.role === 'assistant'"
              :message-id="message.id"
              :completed="!isMessageStreaming(message)"
              :updates="aiAssistStore.getMessageMemoryUpdates(activeConversationId, message.id, message.runId)"
            />
            <div
              class="message-footer invisible mx-auto mt-2 flex min-h-6 max-w-[760px] flex-wrap items-center gap-2 px-1 text-[11px] text-text-muted group-hover/message:visible"
              :class="message.role === 'user' ? 'justify-end' : 'justify-start'"
            >
              <button
                v-if="message.role !== 'system' && !isMessageStreaming(message)"
                class="inline-flex h-6 items-center gap-1 rounded-md px-1.5 transition-colors hover:bg-accent-soft hover:text-text-main disabled:cursor-not-allowed disabled:opacity-60 disabled:hover:bg-transparent disabled:hover:text-text-muted"
                type="button"
                :disabled="!message.text.trim()"
                @click="copyMessage(message)"
              >
                <Copy :size="12" />
                {{ copiedMessageId === message.id ? '已复制' : '复制' }}
              </button>
              <span class="whitespace-nowrap">{{ formatMessageTime(message.createdAt, messageTimeNow) }}</span>
            </div>
          </div>
        </div>
      </div>
    </div>

      </div>
    <AiQuestionNav :questions="questions" :active-id="activeQuestionId" @select="jumpToQuestion" />
    <button
      v-if="!followingLatest && messages.length"
      type="button"
      class="absolute bottom-3 left-1/2 -translate-x-1/2 rounded-full border border-border-soft bg-panel px-3 py-1 text-[11px] text-text-muted shadow-sm hover:text-text-main"
      @click="scrollToBottom"
    >↓ 回到最新</button>
    </div>

    <footer class="relative shrink-0 border-t border-border-soft bg-panel px-3 py-3">
      <AgentFileReviewFloat
        v-if="workspaceStore.activeWorkspaceId && activeConversationId"
        :workspace-id="workspaceStore.activeWorkspaceId"
        :conversation-id="activeConversationId"
      />
      <form
        class="relative rounded-2xl border border-border-soft bg-panel-soft p-2.5 shadow-sm"
        @submit.prevent="askQuestion"
      >
        <textarea
          ref="composerRef"
          v-model="question"
          class="min-h-[58px] max-h-[168px] w-full resize-none overflow-y-hidden bg-transparent pr-10 text-sm leading-6 text-text-main outline-none placeholder:text-text-subtle disabled:text-text-muted select-text"
          :placeholder="inputPlaceholder"
          :disabled="!hasWorkspace || isGenerating || workspaceStore.isAiAssistantStateBlocked"
          @keydown="handleComposerKeydown"
          @contextmenu="openComposerContextMenu"
        />
        <div class="absolute right-2.5 top-2.5 z-20">
          <AgentContextUsageRing
            :usage="contextUsage"
            :fallback-limit-tokens="contextWindowTokens"
          />
        </div>
        <div class="flex items-center justify-between gap-2 pt-2">
          <div class="flex min-w-0 items-center gap-1.5 overflow-hidden">
            <!-- <button
              class="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-lg border border-border-soft bg-panel px-2.5 text-[11px] text-text-muted disabled:cursor-default disabled:opacity-80"
              type="button"
              disabled
            >
              <Paperclip :size="12" />
              附件
            </button>
            <button
              class="inline-flex h-7 shrink-0 items-center rounded-lg border border-border-soft bg-panel px-2.5 text-[11px] text-text-muted disabled:cursor-default disabled:opacity-80"
              type="button"
              disabled
            >
              @当前笔记
            </button>
            <button
              class="inline-flex h-7 shrink-0 items-center rounded-lg border border-border-soft bg-panel px-2.5 text-[11px] text-text-muted disabled:cursor-default disabled:opacity-80"
              type="button"
              disabled
            >
              /指令
            </button> -->
          </div>

          <button
            v-if="isGenerating"
            type="button"
            class="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-danger/10 text-danger transition-colors hover:bg-danger/20"
            aria-label="停止生成"
            @click="cancelCurrentGeneration"
          >
            <Square :size="13" fill="currentColor" />
          </button>
          <button
            v-else
            class="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg transition-colors"
            :class="canAsk
              ? 'bg-accent text-white hover:bg-accent-hover cursor-pointer shadow-sm'
              : 'bg-accent-soft text-text-muted cursor-not-allowed'"
            type="submit"
            :disabled="!canAsk"
            aria-label="发送"
          >
            <Send :size="14" />
          </button>
        </div>
      </form>
    </footer>

    <div
      v-if="aiContextMenu.visible"
      ref="contextMenuRef"
      class="fixed z-50 w-40 select-none rounded-lg border border-border-soft bg-panel py-1 text-sm text-text-main shadow-xl"
      :style="{ top: `${aiContextMenu.top}px`, left: `${aiContextMenu.left}px` }"
      @click.stop
    >
      <button
        v-if="aiContextMenu.selectedText"
        type="button"
        class="flex w-full items-center gap-2 px-3 py-2 text-left transition-colors hover:bg-accent-soft"
        @click="copySelectedContextText"
      >
        <Copy :size="14" class="text-text-muted" />
        <span>复制</span>
      </button>
      <button
        v-if="aiContextMenu.source === 'composer'"
        type="button"
        class="flex w-full items-center gap-2 px-3 py-2 text-left transition-colors hover:bg-accent-soft"
        @click="pasteIntoComposer"
      >
        <Clipboard :size="14" class="text-text-muted" />
        <span>粘贴</span>
      </button>
      <button
        v-if="aiContextMenu.source === 'messages' && aiContextMenu.selectedText"
        type="button"
        class="flex w-full items-center gap-2 px-3 py-2 text-left transition-colors hover:bg-accent-soft"
        @click="addSelectionToComposer"
      >
        <MessageSquare :size="14" class="text-text-muted" />
        <span>加入对话框</span>
      </button>
      <button
        v-if="aiContextMenu.source === 'messages' && aiContextMenu.selectedText"
        type="button"
        class="flex w-full items-center gap-2 px-3 py-2 text-left transition-colors hover:bg-accent-soft"
        @click="explainSelection"
      >
        <Sparkles :size="14" class="text-text-muted" />
        <span>AI解释</span>
      </button>
    </div>
  </div>
</template>
