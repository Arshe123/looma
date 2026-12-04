<script setup lang="ts">
import { computed, defineAsyncComponent, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { Bot, Clipboard, Copy, Database, History, Loader2, MessageSquare, Paperclip, Plus, Send, Settings, Sparkles, Square, X } from 'lucide-vue-next'
import { useWorkspaceStore } from '@/renderer/stores/workspace'
import { useSettingsStore } from '@/renderer/stores/settings'
import { useAiAssistantStore } from '@/renderer/stores/ai-assistant'
import { normalizeAiAssistantSourcePath } from '@/renderer/stores/workspace-ai-utils'
import type { AiAssistantMessage, AiAssistantMessageAction } from '@/renderer/stores/workspace'
import { getChatContextWindowTokens } from '@/shared/utils/app-settings'
import { dispatchOpenNoteRef, parseWorkspaceNoteLinkHref } from '@/shared/utils/note-link-ref'
import { AGENT_REFERENCE_MAX_COUNT, type AgentReference } from '@/shared/utils/agent-references'
import { WORKSPACE_FILE_DRAG_TYPE, parseWorkspaceFileTransfer, readWorkspaceFileClipboardHtml, type WorkspaceFileTransfer } from '@/shared/utils/workspace-file-transfer'
import { isAgentFileTransfer, readAgentFileReference } from './agentFileTransfer'
import { useAgentReferenceDrafts } from './useAgentReferenceDrafts'
import AgentMemoryUpdateNotice from './AgentMemoryUpdateNotice.vue'
import AgentContextUsageRing from './AgentContextUsageRing.vue'
import AgentReferenceRow from './AgentReferenceRow.vue'
import AiMarkdown from './AiMarkdown.vue'
import AiQuestionNav from './AiQuestionNav.vue'
import { useAiChatHistory } from './useAiChatHistory'
import AgentConversationFlow from './AgentConversationFlow.vue'
import AgentFileReviewFloat from './AgentFileReviewFloat.vue'
import AgentRagSources from './AgentRagSources.vue'
import type { AgentFileReviewDisplayData } from './agentConversationDisplay'
import type { AgentRagSourceDisplayItem } from './agentRagSources'
import { formatMessageTime } from './messageTime'

const NoteLinkPreview = defineAsyncComponent(() => import('../preview/NoteLinkPreview.vue'))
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
const referenceDrafts = useAgentReferenceDrafts(computed(() => workspaceStore.activeWorkspaceId), activeConversationId, workspaceStore)
const draftReferences = referenceDrafts.entries
const referenceMode = ref(false)
const referenceInput = ref<HTMLInputElement | null>(null)
const fileInput = ref<HTMLInputElement | null>(null)
const referencePopup = ref<HTMLElement | null>(null)
const referenceSearch = ref('')
const referencePaths = ref<string[]>([])
const referenceBusy = ref(false)
const referenceError = ref('')
const fileDragDepth = ref(0)
let referenceRequest = 0
let chooserRequest: number | undefined
const matchingReferencePaths = computed(() => {
  const query = referenceSearch.value.trim().toLocaleLowerCase()
  return referencePaths.value.filter(path => !query || path.toLocaleLowerCase().includes(query)).slice(0, 50)
})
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
  && !referenceMode.value
  && !referenceBusy.value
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

const referenceLabel = (reference: AgentReference) => {
  if (reference.kind === 'text') return '文本片段'
  if (reference.kind === 'attachment') return reference.preview ? `${reference.name} · 仅预览` : reference.name
  if (reference.kind === 'file') return reference.preview ? `${reference.path} · 仅预览` : reference.path
  if (!reference.startLine) return `${reference.path} · 选区`
  const range = reference.endLine && reference.endLine > reference.startLine ? `–${reference.endLine}` : ''
  return `${reference.path} · 第 ${reference.startLine}${range} 行`
}

const closeReferencePicker = (restoreFocus = false) => {
  referenceRequest++
  chooserRequest = undefined
  referenceMode.value = false
  referenceBusy.value = false
  referenceSearch.value = ''
  referencePaths.value = []
  referenceError.value = ''
  if (restoreFocus) void nextTick(() => composerRef.value?.focus())
}

const openReferencePicker = async () => {
  const workspaceId = workspaceStore.activeWorkspaceId
  if (!workspaceId || !canAskWithText.value || referenceBusy.value) return
  closeReferencePicker()
  const request = referenceRequest
  referenceMode.value = true
  void nextTick(() => referenceInput.value?.focus())
  referenceBusy.value = true
  try {
    const result = await window.electronAPI.fs.listNotes(workspaceId, { watchDirectories: false })
    if (request !== referenceRequest) return
    if (!result.success || !result.data) throw new Error()
    referencePaths.value = result.data.filter(path => /\.(md|txt)$/i.test(path) && !path.split('/').some(part => part.startsWith('.')))
  } catch {
    if (request === referenceRequest) referenceError.value = '无法加载工作空间笔记，请重试。'
  } finally {
    if (request === referenceRequest) referenceBusy.value = false
  }
}

const addFileReference = async (path: string) => {
  const workspaceId = workspaceStore.activeWorkspaceId
  if (!workspaceId || !canAskWithText.value || !referenceMode.value || referenceBusy.value) return
  const request = ++referenceRequest
  referenceBusy.value = true
  referenceError.value = ''
  try {
    const result = await window.electronAPI.fs.readAgentReference(workspaceId, path)
    if (request !== referenceRequest) return
    if (!result.success || !result.data) throw new Error()
    const error = referenceDrafts.add({ ...result.data, kind: 'file', path })
    if (error) referenceError.value = error
    else closeReferencePicker(true)
  } catch {
    if (request === referenceRequest) referenceError.value = '无法读取这份笔记，请确认它仍在当前工作空间中。'
  } finally {
    if (request === referenceRequest) referenceBusy.value = false
  }
}

const importReferences = async <T,>(files: ArrayLike<T>, read: (file: T) => Promise<AgentReference>) => {
  if (!canAskWithText.value || referenceBusy.value) return
  closeReferencePicker()
  const remaining = AGENT_REFERENCE_MAX_COUNT - draftReferences.value.length
  if (!files.length || !remaining) {
    referenceError.value = !files.length ? '未能读取文件，请通过文件选择器添加。' : `一条消息最多添加 ${AGENT_REFERENCE_MAX_COUNT} 个引用。`
    return
  }
  const request = referenceRequest
  referenceBusy.value = true
  const errors = new Set<string>()
  if (files.length > remaining) errors.add(`一条消息最多添加 ${AGENT_REFERENCE_MAX_COUNT} 个引用。`)
  try {
    const selected = Array.from({ length: Math.min(remaining, files.length) }, (_, index) => files[index])
    for (const file of selected) {
      try {
        const reference = await read(file)
        if (request !== referenceRequest || !canAskWithText.value) return
        const error = referenceDrafts.add(reference)
        if (error) errors.add(error)
      } catch (error) {
        errors.add(error instanceof Error && !(error instanceof DOMException) ? error.message : '无法读取选中的文件。')
      }
      if (request !== referenceRequest) return
    }
  } finally {
    if (request === referenceRequest) {
      referenceBusy.value = false
      referenceError.value = [...errors].join(' ')
    }
  }
}

const importReferenceFiles = (files: ArrayLike<File>) => importReferences(files, readAgentFileReference)

const importWorkspaceReferences = (transfer?: WorkspaceFileTransfer) => {
  if (!canAskWithText.value || referenceBusy.value) return
  const workspaceId = workspaceStore.activeWorkspaceId
  if (!transfer || !workspaceId || transfer.workspaceId !== workspaceId) {
    referenceError.value = '只能引用当前工作空间文件树中的笔记。'
    return
  }
  return importReferences(transfer.paths, async path => {
    if (!/\.(md|txt)$/i.test(path)) throw new Error('仅支持 Markdown 和纯文本文件。')
    const result = await window.electronAPI.fs.readAgentReference(workspaceId, path)
    if (!result.success || !result.data) throw new Error('无法读取选中的工作空间笔记。')
    return { kind: 'file', path, ...result.data }
  })
}

const chooseReferenceFiles = () => {
  if (!fileInput.value || !canAskWithText.value || referenceBusy.value) return
  closeReferencePicker()
  chooserRequest = referenceRequest
  fileInput.value.click()
}

const handleChosenFiles = (event: Event) => {
  const input = event.currentTarget as HTMLInputElement
  const files = input.files
  if (chooserRequest === referenceRequest && files?.length) void importReferenceFiles(files)
  chooserRequest = undefined
  input.value = ''
}

const importSystemClipboard = async (expectsFiles: boolean) => {
  const workspaceId = workspaceStore.activeWorkspaceId
  if (!workspaceId || !canAskWithText.value || referenceBusy.value) return true
  const remaining = AGENT_REFERENCE_MAX_COUNT - draftReferences.value.length
  // A text-only context-menu paste must still work even when the card row is full.
  closeReferencePicker()
  const request = referenceRequest
  referenceBusy.value = true
  try {
    const result = await window.electronAPI.fs.readAgentClipboardReferences(workspaceId, Math.max(1, remaining))
    if (request !== referenceRequest || !canAskWithText.value) return true
    if (!result.success || !result.data) throw new Error()
    const { references, rejected } = result.data
    if (!references.length && !rejected && !expectsFiles) return false
    for (const reference of references.slice(0, remaining)) referenceDrafts.add(reference)
    if (!remaining && (references.length || rejected)) referenceError.value = `一条消息最多添加 ${AGENT_REFERENCE_MAX_COUNT} 个引用。`
    else if (rejected || !references.length) referenceError.value = '部分文件无法引入。仅支持 UTF-8 的 Markdown 和纯文本文件，并受引用数量限制。'
    return true
  } catch {
    if (request !== referenceRequest) return true
    if (expectsFiles) referenceError.value = '未能读取剪贴板文件，请通过文件选择器添加。'
    return expectsFiles
  } finally {
    if (request === referenceRequest) referenceBusy.value = false
  }
}

const handleComposerPaste = (event: ClipboardEvent) => {
  const transfer = event.clipboardData
  if (!transfer) return
  const workspaceFiles = readWorkspaceFileClipboardHtml(transfer.getData('text/html'))
  if (workspaceFiles) {
    event.preventDefault()
    void importWorkspaceReferences(workspaceFiles)
    return
  }
  const types = Array.from(transfer.types)
  if (isAgentFileTransfer(transfer)) {
    event.preventDefault()
    if (transfer.files.length) void importReferenceFiles(transfer.files)
    else void importSystemClipboard(true)
  } else if (event.isTrusted && !types.some(type => type === 'text/plain' || type === 'text/html')) {
    // Finder/Explorer can expose the file list only to the native clipboard.
    if (types.includes('text/uri-list')) event.preventDefault()
    void importSystemClipboard(types.includes('text/uri-list'))
  }
}

const isWorkspaceDrag = (transfer?: DataTransfer | null) => Boolean(transfer?.types.includes(WORKSPACE_FILE_DRAG_TYPE))
const isReferenceDrag = (transfer?: DataTransfer | null) => isWorkspaceDrag(transfer) || isAgentFileTransfer(transfer)
const resetFileDrag = () => { fileDragDepth.value = 0 }
const handleFileDragEnter = (event: DragEvent) => {
  if (!isReferenceDrag(event.dataTransfer)) return
  event.preventDefault()
  if (canAskWithText.value && !referenceBusy.value) fileDragDepth.value++
}
const handleFileDragOver = (event: DragEvent) => {
  if (!event.dataTransfer || !isReferenceDrag(event.dataTransfer)) return
  event.preventDefault()
  const allowed = canAskWithText.value && !referenceBusy.value
  event.dataTransfer.dropEffect = allowed ? 'copy' : 'none'
  if (allowed && !fileDragDepth.value) fileDragDepth.value = 1
}
const handleFileDragLeave = (event: DragEvent) => {
  if (fileDragDepth.value && isReferenceDrag(event.dataTransfer)) fileDragDepth.value--
}
const handleFileDrop = (event: DragEvent) => {
  resetFileDrag()
  const transfer = event.dataTransfer
  if (!transfer || !isReferenceDrag(transfer)) return
  event.preventDefault()
  if (isWorkspaceDrag(transfer)) void importWorkspaceReferences(parseWorkspaceFileTransfer(transfer.getData(WORKSPACE_FILE_DRAG_TYPE)))
  else void importReferenceFiles(transfer.files)
}

const showReferenceSnapshot = (reference: AgentReference, sent: boolean) => {
  if (referenceMode.value) closeReferencePicker()
  workspaceStore.openAgentReferencePreview(reference, sent)
}

const removeDraftReference = (id: number) => {
  referenceDrafts.remove(id)
}

const selectFirstReference = (event: KeyboardEvent) => {
  if (event.isComposing) return
  event.preventDefault()
  const path = matchingReferencePaths.value[0]
  if (path) void addFileReference(path)
}

const handleAgentSelection = (event: Event) => {
  const detail = (event as CustomEvent<{ workspaceId: string; reference: Extract<AgentReference, { kind: 'selection' }> }>).detail
  if (!detail || detail.workspaceId !== workspaceStore.activeWorkspaceId || !canAskWithText.value) return
  closeReferencePicker()
  referenceError.value = referenceDrafts.add(detail.reference) || ''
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
  closeAiContextMenu()
  const scope = referenceDrafts.scope.value
  if (await importSystemClipboard(false)) return
  const request = referenceRequest
  const text = await navigator.clipboard.readText()
  if (scope === referenceDrafts.scope.value && request === referenceRequest) appendToDraft(text)
}

const addSelectionToComposer = () => {
  if (aiContextMenu.value.source !== 'messages') return
  appendToDraft(aiContextMenu.value.selectedText)
  closeAiContextMenu()
}

const quoteChatSelection = () => {
  if (aiContextMenu.value.source !== 'messages') return
  const text = aiContextMenu.value.selectedText
  closeAiContextMenu()
  if (!text || !canAskWithText.value || referenceBusy.value) return
  closeReferencePicker()
  referenceError.value = referenceDrafts.add({ kind: 'text', text }) || ''
  void nextTick(() => composerRef.value?.focus())
}

const handleDocumentClick = (event: MouseEvent) => {
  if (referenceMode.value && event.target instanceof Node
    && !referencePopup.value?.contains(event.target) && !(event.target instanceof Element && event.target.closest('[data-agent-reference-card]'))) {
    closeReferencePicker()
  }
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
  if (!workspaceId || !text || isGenerating.value || referenceMode.value || referenceBusy.value) return
  const draft = referenceDrafts.capture()
  const conversationId = workspaceStore.ensureAiAssistantConversationForRequest()
  const submitted = referenceDrafts.moveToActive(draft)
  const result = await aiAssistStore.startAgentInConversation({
    workspaceId,
    conversationId,
    text,
    aiName: aiDisplayName.value,
    references: submitted.entries.map(entry => entry.reference),
  })
  if (result?.errorDisplayed || (result?.success && !('cancelled' in result && result.cancelled))) referenceDrafts.consume(submitted)
  if (!result?.success && result?.error && !result.errorDisplayed) {
    if (workspaceStore.activeWorkspaceId === workspaceId) {
      workspaceStore.appendAiAssistantMessageToConversation(conversationId, 'system', result.error)
    }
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
  const caret = composerRef.value?.selectionStart ?? 0
  if (event.key === '@' && !event.isComposing && !event.altKey && !event.ctrlKey && !event.metaKey
    && !referenceMode.value && !referenceBusy.value && canAskWithText.value && caret === composerRef.value?.selectionEnd
    && (caret === 0 || /\s/u.test(question.value[caret - 1]))) {
    event.preventDefault()
    void openReferencePicker()
    return
  }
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
  closeReferencePicker()
  referenceDrafts.resetTemporary()
  workspaceStore.startTemporaryAiAssistantConversation()
  scrollToBottom()
  nextTick(() => composerRef.value?.focus())
}

onMounted(() => {
  document.addEventListener('click', handleDocumentClick)
  window.addEventListener('blur', resetFileDrag)
  window.addEventListener('looma:quote-agent-selection', handleAgentSelection)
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
  window.removeEventListener('blur', resetFileDrag)
  window.removeEventListener('looma:quote-agent-selection', handleAgentSelection)
  closeReferencePicker()
})

watch(referenceDrafts.scope, () => {
  resetFileDrag()
  closeReferencePicker()
}, { flush: 'sync' })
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
  <div class="relative h-full min-h-0 overflow-hidden flex flex-col bg-panel text-text-main"
    @dragenter.capture="handleFileDragEnter" @dragover.capture="handleFileDragOver"
    @dragleave.capture="handleFileDragLeave" @dragend.capture="resetFileDrag" @drop.capture="handleFileDrop"
  >
    <div v-if="fileDragDepth && canAskWithText" class="pointer-events-none absolute inset-0 z-[60] grid place-items-center bg-panel/85 p-3" role="status">
      <div class="grid h-full w-full place-content-center justify-items-center gap-2 rounded-xl border-2 border-dashed border-accent bg-accent-soft text-sm font-medium text-accent">
        <Paperclip :size="24" /> 松开以引用文件
      </div>
    </div>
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

            <AgentReferenceRow
              v-if="message.role === 'user' && message.references?.length"
              class="mb-1.5 ml-auto w-fit"
              :entries="message.references.map((reference, id) => ({ id, reference }))"
              :label-for="referenceLabel"
              @preview="reference => showReferenceSnapshot(reference, true)"
            />
            <div
              :data-chat-workspace-id="message.role === 'assistant' ? workspaceStore.activeWorkspaceId : undefined"
              @click="message.role === 'assistant' && handleChatMarkdownLink($event)"
              @auxclick="message.role === 'assistant' && handleChatMarkdownLink($event)"
              :class="[
                'break-words text-sm leading-6 select-text',
                message.role === 'assistant' ? 'mx-auto max-w-[760px] px-1 py-1 text-text-main' : '',
                message.role === 'user' ? 'whitespace-pre-wrap' : '',
                message.role === 'user' && message.references?.length ? 'ml-auto w-fit max-w-full' : '',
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
        <AgentReferenceRow class="mb-2" :entries="draftReferences" :label-for="referenceLabel" removable
          @preview="reference => showReferenceSnapshot(reference, false)" @remove="removeDraftReference" />
        <div class="relative">
          <textarea
            ref="composerRef"
            v-model="question"
            class="min-h-[58px] max-h-[168px] w-full resize-none overflow-y-hidden bg-transparent pr-10 text-sm leading-6 text-text-main outline-none placeholder:text-text-subtle disabled:text-text-muted select-text"
            :placeholder="inputPlaceholder"
            :disabled="!hasWorkspace || isGenerating || workspaceStore.isAiAssistantStateBlocked"
            @keydown="handleComposerKeydown"
            @paste="handleComposerPaste"
            @contextmenu="openComposerContextMenu"
          />
          <div class="absolute right-0 top-0 z-20">
            <AgentContextUsageRing :usage="contextUsage" :fallback-limit-tokens="contextWindowTokens" />
          </div>
        </div>
        <p v-if="referenceError && !referenceMode" class="mt-2 text-xs text-danger" role="alert">{{ referenceError }}</p>
        <div class="flex items-center justify-between gap-2 pt-2">
          <div class="flex min-w-0 flex-wrap items-center gap-1">
            <input ref="fileInput" type="file" accept=".md,.txt" multiple hidden @change="handleChosenFiles" @cancel="chooserRequest = undefined" />
            <button type="button" class="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-xs text-text-muted hover:bg-accent-soft disabled:opacity-60" :disabled="!canAskWithText || referenceBusy" @click="chooseReferenceFiles">
              <Paperclip :size="12" /> 引用文件
            </button>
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
      <div v-if="referenceMode" ref="referencePopup"
        class="absolute inset-x-3 bottom-full z-40 mb-1.5 max-h-[min(19rem,42vh)] space-y-2 overflow-y-auto rounded-xl border border-border-soft bg-panel p-2 text-xs shadow-xl"
        role="dialog" aria-label="选择工作空间笔记"
        @keydown.esc.stop.prevent="closeReferencePicker(true)"
      >
        <div class="flex items-center justify-between gap-1">
          <span class="min-w-0 break-all font-medium">选择工作空间笔记</span>
          <button type="button" class="shrink-0 rounded p-0.5 text-text-muted hover:bg-accent-soft" aria-label="关闭引用弹窗" @click="closeReferencePicker(true)"><X :size="14" /></button>
        </div>
        <input ref="referenceInput" v-model="referenceSearch" type="search" class="w-full rounded border border-border-soft bg-panel-soft px-2 py-1" aria-label="搜索工作空间笔记" placeholder="搜索文件名或路径" @keydown.enter.stop="selectFirstReference" />
        <p v-if="referenceBusy" class="text-text-muted" role="status">正在读取…</p>
        <p v-else-if="!matchingReferencePaths.length && !referenceError" class="text-text-muted">没有匹配的笔记。</p>
        <ul v-else class="max-h-36 overflow-y-auto">
          <li v-for="path in matchingReferencePaths" :key="path">
            <button type="button" class="block w-full truncate rounded px-2 py-1.5 text-left hover:bg-accent-soft focus-visible:bg-accent-soft" :title="path" @click="addFileReference(path)">{{ path }}</button>
          </li>
        </ul>
        <p v-if="referenceError" class="text-danger" role="alert">{{ referenceError }}</p>
      </div>
    </footer>

    <NoteLinkPreview
      v-if="messagesRef && hasWorkspace"
      :key="JSON.stringify([workspaceStore.activeWorkspaceId, activeConversationId])"
      :chat-scope="messagesRef"
    />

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
        :disabled="!canAskWithText || referenceBusy"
        @click="quoteChatSelection"
      >
        <Paperclip :size="14" class="text-text-muted" />
        <span>引用到 Agent</span>
      </button>
    </div>
  </div>
</template>
