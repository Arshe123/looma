<script setup lang="ts">
import { computed, defineAsyncComponent, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { FileQuestion, FileText } from 'lucide-vue-next'
import { useWorkspaceStore, type FileWorkspaceTab } from '../stores/workspace'
import { useSettingsStore } from '../stores/settings'
import EditorLoadError from './editor/EditorLoadError.vue'
import EditorTabs from './EditorTabs.vue'
import ExternalDocuments from './ExternalDocuments.vue'
import { useExternalDocumentsStore } from '../stores/externalDocuments'
import SettingsPage from './SettingsPage.vue'
import RagIndexPage from './rag/RagIndexPage.vue'
import AiConversationHistoryPage from './ai/AiConversationHistoryPage.vue'
import AgentDiffPage from './ai/AgentDiffPage.vue'
import AgentReferencePreview from './ai/AgentReferencePreview.vue'
import type { AgentReference } from '@/shared/utils/agent-references'
import HelpPage from './help/HelpPage.vue'
import { getMediaPreviewTabs, isMediaPath, resolveWorkspaceFilePath } from '@/shared/utils/main-content-routing'
import type { MarkdownOutlineItem } from '@/shared/types/MarkdownOutlineItem'
import { FILE_TREE_CREATE_FILE_EVENT } from '@/shared/utils/file-tree-utils'
import { isTextEditingTarget } from '@/shared/utils/editing-target'
import { isEditableTextPath, isWorkspaceMarkdownPath } from '@/renderer/stores/workspace-utils'
import { createKeyedTemplateRefSetters } from '@/shared/utils/component-ref-utils'
import { parseMarkdownOutline } from '@/shared/utils/markdown-outline'
import {
  OPEN_NOTE_REF_EVENT,
  dispatchOpenNoteRef,
  isHeadingAnchorMatch,
  type OpenNoteRefEventDetail,
} from '@/shared/utils/note-link-ref'
import { matchesAppShortcut } from '@/shared/utils/app-shortcuts'
import { NOTE_VIEWPORT_BYTES } from '@/shared/utils/markdown-chunks'

const workspaceStore = useWorkspaceStore()
const externalDocuments = useExternalDocumentsStore()
const settingsStore = useSettingsStore()
const platform = window.electronAPI.platform
let keyHandler: ((e: KeyboardEvent) => void) | null = null

const saveTrigger = ref(0)
const editorReloadNonce = ref(0)

const createAsyncEditor = (loader: () => Promise<any>) => {
  return defineAsyncComponent({
    loader,
    errorComponent: EditorLoadError,
    delay: 0,
    timeout: 30000,
    onError: (_err, retry, fail, attempts) => {
      if (attempts <= 1) retry()
      else fail()
    },
  })
}

const MediaPreview = createAsyncEditor(() => import('./preview/MediaPreview.vue'))
const PlainTextEditor = createAsyncEditor(() => import('./editor/PlainTextEditor.vue'))
const MarkdownEditor = createAsyncEditor(() => import('./editor/MarkdownEditor.vue'))

const activeTab = computed(() => workspaceStore.tabs.find((tab) => tab.id === workspaceStore.activeTabId) || null)
const fileTabPaths = computed(() => workspaceStore.tabs
  .filter((tab): tab is FileWorkspaceTab => tab.kind === 'file')
  .map((tab) => tab.relativePath))
const hasSettingsTab = computed(() => workspaceStore.tabs.some((tab) => tab.kind === 'system' && tab.page === 'settings'))
const hasRagIndexTab = computed(() => workspaceStore.tabs.some((tab) => tab.kind === 'system' && tab.page === 'rag-index'))
const hasAiHistoryTab = computed(() => workspaceStore.tabs.some((tab) => tab.kind === 'system' && tab.page === 'ai-history'))
const hasAgentDiffTab = computed(() => workspaceStore.tabs.some((tab) => tab.kind === 'system' && tab.page === 'agent-diff'))
const hasHelpTab = computed(() => workspaceStore.tabs.some((tab) => tab.kind === 'system' && tab.page === 'help'))
const isActiveSettingsTab = computed(() => activeTab.value?.kind === 'system' && activeTab.value.page === 'settings')
const isActiveRagIndexTab = computed(() => activeTab.value?.kind === 'system' && activeTab.value.page === 'rag-index')
const isActiveAiHistoryTab = computed(() => activeTab.value?.kind === 'system' && activeTab.value.page === 'ai-history')
const isActiveAgentDiffTab = computed(() => activeTab.value?.kind === 'system' && activeTab.value.page === 'agent-diff')
const isActiveAgentReferenceTab = computed(() => activeTab.value?.kind === 'system' && activeTab.value.page === 'agent-reference-preview')
const agentReferencePreview = computed(() => {
  const preview = workspaceStore.activeAgentReferencePreview
  return preview && preview.workspaceId === workspaceStore.activeWorkspaceId ? preview : null
})
const openAgentReferenceSource = (reference: AgentReference) => {
  const preview = agentReferencePreview.value
  if (!preview || preview.reference !== reference || (reference.kind !== 'file' && reference.kind !== 'selection')) return
  const line = reference.kind === 'selection' ? reference.startLine : undefined
  dispatchOpenNoteRef({ workspaceId: preview.workspaceId, relativePath: reference.path, anchor: line ? { kind: 'line', line } : undefined })
}
const isActiveHelpTab = computed(() => activeTab.value?.kind === 'system' && activeTab.value.page === 'help')
const isActiveFileTab = computed(() => activeTab.value?.kind === 'file')
const currentEditor = computed(() => {
  const tab = activeTab.value
  if (tab?.kind !== 'file' || !isEditableTextPath(tab.relativePath)) return null
  return isWorkspaceMarkdownPath(tab.relativePath) ? MarkdownEditor : PlainTextEditor
})
const isActiveMedia = computed(() => isActiveFileTab.value && isMediaPath(workspaceStore.activeFilePath))
const isSupportedFile = computed(() => isActiveMedia.value || Boolean(currentEditor.value))
const mediaPreviewTabs = computed(() => getMediaPreviewTabs(fileTabPaths.value, workspaceStore.activeWorkspace?.path || ''))
const hasOpenTabs = computed(() => workspaceStore.tabs.length > 0)
const hasFileTabs = computed(() => fileTabPaths.value.length > 0)
const activeTextEditor = computed(() => {
  if (activeTab.value?.kind !== 'file' || !isEditableTextPath(activeTab.value.relativePath)) return null
  const workspacePath = workspaceStore.activeWorkspace?.path || ''
  const relativePath = activeTab.value.relativePath
  const state = workspaceStore.openedTextFileContents[relativePath]
  const component = currentEditor.value
  const filePath = resolveWorkspaceFilePath(workspacePath, relativePath)
  if (!component || !filePath) return null
  return {
    relativePath,
    filePath,
    component,
    binding: workspaceStore.createTextFileEditorBinding(relativePath),
    content: state?.content || '',
    state,
  }
})

const editorRefs = ref<Record<string, any>>({})
const helpPageRef = ref<InstanceType<typeof HelpPage> | null>(null)
const externalDocumentsRef = ref<InstanceType<typeof ExternalDocuments> | null>(null)
const currentEditorRef = computed(() => editorRefs.value[workspaceStore.activeFileRelativePath] || null)

const setEditorRef = (relativePath: string, el: any) => {
  if (el) {
    editorRefs.value[relativePath] = el
  } else {
    delete editorRefs.value[relativePath]
  }
}

const editorRefSetters = createKeyedTemplateRefSetters<any>(setEditorRef)

watch(fileTabPaths, (paths) => {
  editorRefSetters.retain(paths)
}, { immediate: true })

const onEditorRetry = () => {
  editorReloadNonce.value += 1
}

const jumpToHeading = async (event: Event) => {
  const detail = (event as CustomEvent<MarkdownOutlineItem & { relativePath?: string; workspaceId?: string; viewportRevision?: string }>).detail
  if (!detail) return
  if (detail.byteOffset !== undefined) {
    const rel = workspaceStore.activeFileRelativePath
    const state = workspaceStore.activeTextFileState
    if (externalDocuments.activeId || rel !== detail.relativePath || workspaceStore.activeWorkspaceId !== detail.workspaceId
      || workspaceStore.activeTab?.kind !== 'file' || !state?.viewport || state.viewport.revision !== detail.viewportRevision) return
    currentEditorRef.value?.flushPendingContent?.()
    if (workspaceStore.isFileDirty(rel)) {
      const saved = await workspaceStore.saveActiveFileContent(undefined, rel)
      if (saved.success && workspaceStore.activeFileRelativePath === rel && workspaceStore.activeWorkspaceId === detail.workspaceId) {
        workspaceStore.setError('已保存修改。大纲更新后，请重新点击标题。')
      }
      return
    }
    const anchor = detail.byteOffset
    await workspaceStore.moveTextViewport(rel, Math.max(0, anchor - NOTE_VIEWPORT_BYTES / 4), anchor)
    return
  }
  if (externalDocuments.activeId) {
    externalDocumentsRef.value?.scrollToHeading(externalDocuments.activeId, detail)
    return
  }
  if (isActiveHelpTab.value) {
    helpPageRef.value?.scrollToHeading(detail)
    return
  }
  if (!detail || !currentEditorRef.value || typeof currentEditorRef.value.scrollToHeading !== 'function') return
  currentEditorRef.value.scrollToHeading(detail)
}

const openNoteRef = async (event: Event) => {
  const detail = (event as CustomEvent<OpenNoteRefEventDetail>).detail
  if (!detail?.relativePath) return
  const workspaceId = workspaceStore.activeWorkspaceId
  if (detail.workspaceId !== undefined && detail.workspaceId !== workspaceId) return
  const loadRequestId = workspaceStore.aiAssistantLoadRequestId
  const scopeIsCurrent = () => workspaceStore.activeWorkspaceId === workspaceId
    && (detail.workspaceId === undefined || workspaceStore.aiAssistantLoadRequestId === loadRequestId)
  const relativePath = detail.relativePath

  if (detail.workspaceId) {
    const target = await window.electronAPI.fs.isFile(detail.workspaceId, relativePath, true).catch(() => null)
    if (!scopeIsCurrent()) return
    if (!target?.success || target.data !== true) {
      workspaceStore.setError(`无法打开笔记：${relativePath} 不存在或不可访问。`)
      return
    }
  }

  workspaceStore.openFileTab(relativePath)
  const result = await workspaceStore.ensureTextFileFullyLoaded(relativePath, { shouldContinue: scopeIsCurrent })
  if (!result.success || !scopeIsCurrent()) return

  // 等待编辑器组件挂载并拿到内容
  await nextTick()
  await new Promise<void>((resolve) => {
    const startedAt = Date.now()
    const waitEditor = () => {
      if (!scopeIsCurrent()) return resolve()
      const editor = editorRefs.value[relativePath]
      if (editor && editor.isNavigationReady?.() !== false && workspaceStore.openedTextFileContents[relativePath] && !workspaceStore.openedTextFileContents[relativePath].isPartial) {
        resolve()
        return
      }
      if (Date.now() - startedAt > 3000) {
        resolve()
        return
      }
      setTimeout(waitEditor, 30)
    }
    waitEditor()
  })

  if (!scopeIsCurrent()) return
  const editor = editorRefs.value[relativePath]
  if (!editor) return
  const content = workspaceStore.openedTextFileContents[relativePath]?.content || ''

  const anchor = detail.anchor
  if (anchor?.kind === 'line' && typeof anchor.line === 'number') {
    if (typeof editor.scrollToLine === 'function') {
      editor.scrollToLine(anchor.line)
    }
    return
  }
  if (anchor?.kind === 'line-range' && typeof anchor.start === 'number') {
    if (typeof editor.scrollToLine === 'function') {
      editor.scrollToLine(anchor.start)
    }
    return
  }
  if (anchor?.kind === 'heading' && anchor.text) {
    const outline = parseMarkdownOutline(content)
    const heading = outline.find((item) => isHeadingAnchorMatch(anchor.text, item.text))
    if (heading && typeof editor.scrollToHeading === 'function') {
      editor.scrollToHeading(heading)
    }
    return
  }
  // 无锚点：滚动到文件顶部
  if (typeof editor.scrollToLine === 'function') {
    editor.scrollToLine(1)
  }
}

watch(
  () => workspaceStore.activeFileRelativePath,
  (_newRel, oldRel) => {
    const previousEditor = oldRel ? editorRefs.value[oldRel] : null
    if (previousEditor && typeof previousEditor.saveSnapshot === 'function' && !workspaceStore.isWorkspaceTransitioning) {
      previousEditor.saveSnapshot(true)
    }
  },
  { immediate: true, flush: 'sync' },
)

const saveCurrentSnapshot = (e?: Event) => {
  if (workspaceStore.isWorkspaceTransitioning) return
  const skipSaveMeta = e?.type === 'request-save-snapshot'
  if (currentEditorRef.value && typeof currentEditorRef.value.saveSnapshot === 'function') {
    currentEditorRef.value.saveSnapshot(skipSaveMeta)
  }
}

onMounted(() => {
  window.addEventListener('beforeunload', saveCurrentSnapshot)
  window.addEventListener('request-save-snapshot', saveCurrentSnapshot)
  window.addEventListener('looma:jump-to-heading', jumpToHeading)
  window.addEventListener(OPEN_NOTE_REF_EVENT, openNoteRef)
  keyHandler = (e: KeyboardEvent) => {
    if (matchesAppShortcut(e, settingsStore.appShortcuts.saveFile, platform)) {
      e.preventDefault()
      saveTrigger.value += 1
      return
    }
    if (matchesAppShortcut(e, settingsStore.appShortcuts.newFile, platform)) {
      e.preventDefault()
      window.dispatchEvent(new CustomEvent(FILE_TREE_CREATE_FILE_EVENT))
      return
    }
    if (matchesAppShortcut(e, settingsStore.appShortcuts.undoFileOperation, platform)) {
      if (isTextEditingTarget(e.target) || isTextEditingTarget(document.activeElement)) return
      e.preventDefault()
      workspaceStore.undo()
      return
    }
    if (matchesAppShortcut(e, settingsStore.appShortcuts.redoFileOperation, platform)) {
      if (isTextEditingTarget(e.target) || isTextEditingTarget(document.activeElement)) return
      e.preventDefault()
      workspaceStore.redo()
    }
  }

  window.addEventListener('keydown', keyHandler)
})

onUnmounted(() => {
  window.removeEventListener('beforeunload', saveCurrentSnapshot)
  window.removeEventListener('request-save-snapshot', saveCurrentSnapshot)
  window.removeEventListener('looma:jump-to-heading', jumpToHeading)
  window.removeEventListener(OPEN_NOTE_REF_EVENT, openNoteRef)
  saveCurrentSnapshot()
  if (keyHandler) window.removeEventListener('keydown', keyHandler)
  keyHandler = null
})
</script>

<template>
  <div class="workspace-document h-full min-w-0 flex flex-col flex-1 overflow-hidden rounded-[15px] bg-surface">
    <EditorTabs v-if="hasOpenTabs || externalDocuments.documents.length" />
    <ExternalDocuments ref="externalDocumentsRef" />
    <div v-show="!externalDocuments.activeId" class="flex flex-col flex-1 min-h-0 overflow-hidden">

    <SettingsPage
      v-if="hasSettingsTab"
      v-show="isActiveSettingsTab"
    />

    <RagIndexPage
      v-if="hasRagIndexTab"
      v-show="isActiveRagIndexTab"
    />

    <AiConversationHistoryPage
      v-if="hasAiHistoryTab"
      v-show="isActiveAiHistoryTab"
    />

    <AgentDiffPage
      v-if="hasAgentDiffTab"
      v-show="isActiveAgentDiffTab"
    />

    <AgentReferencePreview
      v-if="agentReferencePreview"
      v-show="isActiveAgentReferenceTab"
      :reference="agentReferencePreview.reference"
      :sent="agentReferencePreview.sent"
      @open-source="openAgentReferenceSource"
    />

    <HelpPage
      ref="helpPageRef"
      v-if="hasHelpTab"
      v-show="isActiveHelpTab"
    />

    <main v-if="hasFileTabs" v-show="isActiveFileTab" class="flex-1 flex overflow-hidden">
      <div class="relative flex-1 overflow-hidden">
        <div v-if="!isSupportedFile" class="h-full w-full flex flex-col items-center justify-center text-text-subtle p-12 text-center bg-panel/50">
          <FileQuestion :size="64" class="mb-6 opacity-30 text-text-muted" />
          <h3 class="text-xl font-medium mb-2 text-text-main">不支持的文件类型</h3>
          <p class="max-w-md text-sm opacity-80 mb-4">该文件格式暂时无法在编辑器中打开。</p>
        </div>

        <div v-if="activeTextEditor?.state?.loadError && !isActiveMedia" class="flex h-full flex-col items-center justify-center p-12 text-center text-text-muted">
          <h3 class="mb-2 text-xl font-medium text-text-main">无法打开文件</h3>
          <p>{{ activeTextEditor.state.loadError }}</p>
        </div>

        <KeepAlive :max="3">
          <component
            v-if="activeTextEditor && !activeTextEditor.state?.loadError && !isActiveMedia"
            class="absolute inset-0 h-full w-full"
            :is="activeTextEditor.component"
            :key="`${activeTextEditor.binding.key}:${editorReloadNonce}`"
            :ref="editorRefSetters.get(activeTextEditor.relativePath)"
            :filePath="activeTextEditor.filePath"
            :relativeFilePath="activeTextEditor.relativePath"
            :workspace-id="workspaceStore.activeWorkspaceId"
            :content="activeTextEditor.content"
            :saveTrigger="saveTrigger"
            :isPartial="activeTextEditor.state?.isPartial || false"
            :isLoading="activeTextEditor.state?.isLoading || false"
            :isLoadingMore="activeTextEditor.state?.isLoadingMore || false"
            :totalBytes="activeTextEditor.state?.totalBytes || 0"
            :useChunkedPreview="activeTextEditor.state?.useChunkedPreview || false"
            :viewport="activeTextEditor.state?.viewport"
            :viewport-error="activeTextEditor.state?.viewport ? activeTextEditor.state.saveError : undefined"
            v-on="activeTextEditor.binding.events"
            @retry="onEditorRetry"
          />
        </KeepAlive>

        <MediaPreview
          v-for="tab in mediaPreviewTabs"
          v-show="isActiveMedia && tab.relativePath === workspaceStore.activeFileRelativePath"
          :key="tab.relativePath"
          class="absolute inset-0 h-full w-full"
          :filePath="tab.filePath"
        />
      </div>
    </main>

    <div v-if="!hasOpenTabs || (!isActiveFileTab && !isActiveSettingsTab && !isActiveRagIndexTab && !isActiveAiHistoryTab && !isActiveAgentDiffTab && !isActiveAgentReferenceTab && !isActiveHelpTab)" class="flex-1 flex flex-col items-center justify-center text-text-subtle p-12 text-center">
      <FileText :size="64" class="mb-6 opacity-20" />
      <h3 class="text-xl font-medium mb-2">欢迎来到您的笔记中</h3>
      <p class="max-w-xs text-sm opacity-60">从列表中选择一个笔记或创建一个新的笔记以开始。</p>
    </div>
    </div>
  </div>
</template>
