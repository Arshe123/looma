import { defineStore } from 'pinia'
import { useExternalDocumentsStore } from './externalDocuments'
import type { ExternalDocumentData } from '@/shared/types/external-document'
import { confirmMessageDialog, showMessageDialog, useMessageDialogStore, type ConfirmationDialogOptions } from './message-dialog'
export type { ConfirmationDialogOptions } from './message-dialog'
import { DEFAULT_THEME_PALETTE, getStoredThemePalette, normalizeThemePalette, THEME_PALETTE_STORAGE_KEY, type ThemePalette } from '../theme'
import { restoreSidebarLayout } from './sidebar-panels'
import { createSidebarLayout, SIDEBAR_SIDES, type SidebarSide } from '@/shared/types/sidebar-layout'
import {
  isEditableTextPath,
  isMissingDirectoryResult,
  isSameOrChildPath,
  isSupportedPath,
  isWorkspaceMarkdownPath,
  normalizeDir,
  pathBase,
  pathDir,
  pathSep,
  remapByMoves,
  removePathsAndDescendants,
  resolveCurrentDir,
} from './workspace-utils'
import { executeRedoAction, executeUndoAction, type HistoryEffects } from './workspace-history-service'
import {
  applyPersistentCreationTimes,
  normalizeFileCreationTimes,
  normalizeTrashedFileCreationTimes,
  reconcileTrashedFileCreationTimes,
  remapFileCreationTimes,
  removeFileCreationTimes,
  restoreFileCreationTimes,
  stashFileCreationTimes,
} from './file-creation-times'
import {
  buildWorkspaceMetaPayload,
} from './workspace-meta-utils'
import {
  createFileTab,
  createSystemTab,
  createTabsFromOpenedFiles,

  getFileTabId,
  getSystemTabId,
  getTabTitle,
  normalizeWorkspaceTabs,
  remapFileTabsByMoves,
  removeFileTabsByPaths,
} from './workspace-tab-utils'
import type { AgentDiffViewState, AiAssistantConversation, AiAssistantMessage, AiAssistantMessageAction, AiAssistantState, EditorSession, FileWorkspaceTab, FsEntry, OpenTextFileState, ResolvedThemeName, SettingsSectionId, SidebarPanelId, SystemPageId, SystemWorkspaceTab, ThemeName, UndoAction, Workspace, WorkspaceTab } from './workspace-types'
import { getAiAssistantConversationTitle, normalizeAiAssistantSourcePath, sortAiAssistantConversations } from './workspace-ai-utils'
import { LARGE_NOTE_BYTES, NOTE_INITIAL_CHUNK_BYTES, NOTE_NEXT_CHUNK_BYTES, NOTE_VIEWPORT_BYTES, VIEWPORT_NOTE_BYTES } from '@/shared/utils/markdown-chunks'
import { getViewportMarkdownEdit } from '@/renderer/components/editor/viewportMarkdownEdits'
import { normalizeMarkdownNoteLinks } from '@/shared/utils/markdown-note-links'
import { buildCreateMarkdownName } from '@/shared/utils/file-tree-utils'
import { normalizeAgentReferences, type AgentReference } from '@/shared/utils/agent-references'
import type { Result } from '@/shared/types/Result'
export type { AgentDiffViewState, AiAssistantConversation, AiAssistantMessage, AiAssistantMessageAction, AiAssistantMessageRole, AiAssistantState, AiAssistantTimelineOutput, AiAssistantTimelineOutputType, AiAssistantTimelineStep, AiAssistantTimelineStepStatus, EditorSession, FileWorkspaceTab, FsEntry, OpenTextFileState, ResolvedThemeName, SettingsSectionId, SidebarPanelId, SidebarPanelState, SystemPageId, SystemWorkspaceTab, ThemeName, UndoAction, Workspace, WorkspaceMeta, WorkspaceTab } from './workspace-types'

let pendingTextInputResolve: ((value: string | null) => void) | null = null
const DRAFT_RECOVERY_DEBOUNCE_MS = 300
const draftRecoveryTimers = new Map<string, ReturnType<typeof setTimeout>>()
const pendingExternalTextRefreshes = new Set<string>()
const textFileSaves = new WeakMap<object, Map<string, { content: string | undefined; revision: number | undefined; automatic: boolean; promise: Promise<Result<void>> }>>()
let draftRecoveryRevisionCounter = 0

const draftRecoveryKey = (workspaceId: string, relativePath: string) => `${workspaceId}\u0000${relativePath}`
const createDraftRecoveryRevision = () => `${Date.now()}-${++draftRecoveryRevisionCounter}`

let systemThemeCleanup: (() => void) | null = null

const createAiConversationId = () => `chat-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`

const getAiConversationTitle = getAiAssistantConversationTitle

const createAiConversation = (messages?: AiAssistantMessage[], draft = ''): AiAssistantConversation => {
  const now = Date.now()
  const nextMessages = messages ?? [
    {
      id: 1,
      role: 'assistant',
      text: '你好，我是 Looma AI 助手。请先为当前工作空间建立索引，然后就可以向我提问。',
      createdAt: 1,
      aiName: 'Looma AI',
    },
  ]
  const timestamps = nextMessages.map((message) => message.createdAt).filter(Number.isFinite)
  const createdAt = timestamps.length > 0 ? Math.min(...timestamps) : now
  const updatedAt = timestamps.length > 0 ? Math.max(...timestamps) : now
  return {
    id: createAiConversationId(),
    title: getAiConversationTitle(nextMessages),
    createdAt,
    updatedAt,
    messages: nextMessages,
    draft,
  }
}

const createBlankAiConversation = (): AiAssistantConversation => {
  const now = Date.now()
  return {
    id: createAiConversationId(),
    title: '新对话',
    createdAt: now,
    updatedAt: now,
    messages: [],
    draft: '',
  }
}

const createDefaultAiAssistantState = (): AiAssistantState => {
  const conversation = createAiConversation()
  return {
    schemaVersion: 2,
    conversations: [conversation],
    activeConversationId: conversation.id,
    temporaryDraft: '',
    isTemporaryConversation: false,
  }
}

const normalizeAiAssistantState = (state?: AiAssistantState | null): AiAssistantState => {
  const fallback = createDefaultAiAssistantState()
  if (!state) return fallback

  const normalizeActions = (actions: unknown): AiAssistantMessageAction[] | undefined => {
    if (!Array.isArray(actions)) return undefined
    const normalized = actions
      .filter((action): action is AiAssistantMessageAction =>
        Boolean(
          action
          && typeof action === 'object'
          && (action as any).type === 'build-index'
          && typeof (action as any).title === 'string'
          && typeof (action as any).description === 'string'
          && typeof (action as any).buttonText === 'string',
        ),
      )
      .map((action) => ({
        type: action.type,
        title: action.title,
        description: action.description,
        buttonText: action.buttonText,
      }))
    return normalized.length > 0 ? normalized : undefined
  }

  const normalizeTimelinePath = (value: unknown) => {
    if (typeof value !== 'string') return undefined
    const path = value.trim().replace(/\\+/g, '/')
    if (!path || path.startsWith('/') || /^[a-zA-Z]:\//.test(path) || path.startsWith('//')) return undefined
    const segments = path.split('/').filter(Boolean)
    if (!segments.length || segments.some(segment => segment === '.' || segment === '..' || segment.includes(':') || segment.toLowerCase() === '.looma')) return undefined
    return segments.join('/')
  }

  const normalizeTimelineMetadata = (value: unknown) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
    const raw = value as Record<string, unknown>
    const normalized: Record<string, unknown> = {}
    if (typeof raw.score === 'number' && Number.isFinite(raw.score)) normalized.score = raw.score
    for (const key of ['source', 'file_path', 'path'] as const) {
      const safePath = normalizeTimelinePath(raw[key])
      if (safePath) normalized[key] = safePath
    }
    return Object.keys(normalized).length ? normalized : undefined
  }

  const normalizeTimeline = (timeline: unknown): AiAssistantMessage['timeline'] | undefined => {
    if (!Array.isArray(timeline)) return undefined
    const allowedStatuses = new Set(['pending', 'active', 'completed', 'error'])
    const allowedOutputTypes = new Set(['text', 'source', 'metric', 'code', 'json', 'error'])
    const normalized = timeline
      .filter((step) => Boolean(
        step
        && typeof step === 'object'
        && typeof (step as any).id === 'string'
        && typeof (step as any).title === 'string'
        && allowedStatuses.has((step as any).status)
        && typeof (step as any).startedAt === 'number',
      ))
      .map((step: any) => ({
        id: step.id,
        title: step.title,
        description: typeof step.description === 'string' ? step.description : undefined,
        detail: typeof step.detail === 'string' ? step.detail : undefined,
        status: step.status,
        startedAt: step.startedAt,
        endedAt: typeof step.endedAt === 'number' ? step.endedAt : undefined,
        outputs: Array.isArray(step.outputs)
          ? step.outputs
            .filter((output: any) => Boolean(
              output
              && typeof output === 'object'
              && typeof output.id === 'string'
              && allowedOutputTypes.has(output.type),
            ))
            .map((output: any) => ({
              id: output.id,
              type: output.type,
              title: typeof output.title === 'string' ? output.title : undefined,
              content: typeof output.content === 'string' ? output.content : undefined,
              technicalDetail: typeof output.technicalDetail === 'string' ? output.technicalDetail.slice(0, 2000) : undefined,
              value: typeof output.value === 'string' || typeof output.value === 'number' ? output.value : undefined,
              unit: typeof output.unit === 'string' ? output.unit : undefined,
              path: normalizeTimelinePath(output.path),
              metadata: normalizeTimelineMetadata(output.metadata),
            }))
          : [],
      }))
    return normalized.length > 0 ? normalized : undefined
  }

  const normalizeModelIdentity = (value: unknown): AiAssistantMessage['modelIdentity'] => {
    if (!value || typeof value !== 'object') return undefined
    const raw = value as Record<string, unknown>
    if (typeof raw.provider !== 'string' || typeof raw.model !== 'string' || typeof raw.displayName !== 'string') return undefined
    if (!raw.provider.trim() || !raw.model.trim() || !raw.displayName.trim()) return undefined
    return { provider: raw.provider.trim(), model: raw.model.trim(), displayName: raw.displayName.trim() }
  }

  const normalizeAgentSummary = (value: unknown): AiAssistantMessage['agentSummary'] => {
    if (!value || typeof value !== 'object') return undefined
    const raw = value as Record<string, any>
    if (!['running', 'completed', 'cancelled', 'error'].includes(raw.status)) return undefined
    return {
      status: raw.status,
      toolCallCount: typeof raw.toolCallCount === 'number' && Number.isFinite(raw.toolCallCount) ? Math.max(0, Math.round(raw.toolCallCount)) : undefined,
      sourceCount: typeof raw.sourceCount === 'number' && Number.isFinite(raw.sourceCount) ? Math.max(0, Math.round(raw.sourceCount)) : undefined,
      error: raw.error && typeof raw.error === 'object' && typeof raw.error.message === 'string'
        ? {
            message: raw.error.message.slice(0, 1000),
            technicalDetail: typeof raw.error.technicalDetail === 'string' ? raw.error.technicalDetail.slice(0, 2000) : undefined,
          }
        : undefined,
    }
  }

  const normalizeMessages = (messages: unknown): AiAssistantMessage[] => (
    Array.isArray(messages)
      ? messages.filter((message): message is AiAssistantMessage =>
        Boolean(
          message
          && typeof message.id === 'number'
          && (message.role === 'assistant' || message.role === 'user' || message.role === 'system')
          && typeof message.text === 'string',
        ),
      ).map((message) => {
        const timeline = normalizeTimeline(message.timeline)
        const agentSummary = normalizeAgentSummary((message as any).agentSummary)
        const references = message.role === 'user' ? normalizeAgentReferences(message.references) : undefined
        return {
          id: message.id,
          role: message.role,
          text: message.text,
          ...(references ? { references } : {}),
          createdAt: typeof message.createdAt === 'number' ? message.createdAt : message.id,
          aiName: typeof (message as any).aiName === 'string' && (message as any).aiName.trim()
            ? (message as any).aiName.trim()
            : undefined,
          actions: normalizeActions(message.actions),
          timeline,
          ...(typeof (message as any).taskId === 'string' && (message as any).taskId.trim() ? { taskId: (message as any).taskId.trim() } : {}),
          ...(typeof (message as any).runId === 'string' && (message as any).runId.trim() ? { runId: (message as any).runId.trim() } : {}),
          ...((message as any).mode === 'rag' || (message as any).mode === 'agent' ? { mode: (message as any).mode } : {}),
          ...(normalizeModelIdentity((message as any).modelIdentity) ? { modelIdentity: normalizeModelIdentity((message as any).modelIdentity) } : {}),
          ...(agentSummary ? { agentSummary } : {}),
        }
      })
      : []
  )

  const normalizeConversation = (conversation: any): AiAssistantConversation | null => {
    if (!conversation || typeof conversation !== 'object') return null
    const messages = normalizeMessages(conversation.messages)
    const now = Date.now()
    const id = typeof conversation.id === 'string' && conversation.id ? conversation.id : createAiConversationId()
    const title = typeof conversation.title === 'string' && conversation.title.trim()
      ? conversation.title.trim()
      : getAiConversationTitle(messages)
    const createdAt = typeof conversation.createdAt === 'number' ? conversation.createdAt : now
    const updatedAt = typeof conversation.updatedAt === 'number' ? conversation.updatedAt : createdAt
    return {
      id,
      title,
      createdAt,
      updatedAt,
      messages,
      draft: typeof conversation.draft === 'string' ? conversation.draft : '',
      archived: Boolean(conversation.archived),
      archivedAt: typeof conversation.archivedAt === 'number' ? conversation.archivedAt : undefined,
      pinned: Boolean(conversation.pinned),
      pinnedAt: typeof conversation.pinnedAt === 'number' ? conversation.pinnedAt : undefined,
      favorite: Boolean(conversation.favorite),
      favoriteCategory: typeof conversation.favoriteCategory === 'string' && conversation.favoriteCategory.trim()
        ? conversation.favoriteCategory.trim()
        : undefined,
      titleEdited: Boolean(conversation.titleEdited),
      titleGenerated: conversation.titleGenerated === true,
    }
  }

  const rawState = state as any
  const conversations = Array.isArray(rawState.conversations)
    ? rawState.conversations.map(normalizeConversation).filter((conversation): conversation is AiAssistantConversation => Boolean(conversation))
    : []

  if (conversations.length > 0) {
    const activeConversationId = conversations.some((conversation) => conversation.id === rawState.activeConversationId)
      ? rawState.activeConversationId
      : [...conversations].sort((a, b) => b.updatedAt - a.updatedAt)[0].id
    return {
      schemaVersion: 2,
      conversations,
      activeConversationId,
      temporaryDraft: typeof rawState.temporaryDraft === 'string' ? rawState.temporaryDraft : '',
      isTemporaryConversation: false,
    }
  }

  if (Array.isArray(rawState.conversations)) {
    return {
      schemaVersion: 2,
      conversations: [],
      activeConversationId: null,
      temporaryDraft: typeof rawState.temporaryDraft === 'string' ? rawState.temporaryDraft : '',
      isTemporaryConversation: Boolean(rawState.isTemporaryConversation) || !rawState.activeConversationId,
    }
  }

  const legacyMessages = normalizeMessages(rawState.messages)
  if (legacyMessages.length > 0 || typeof rawState.draft === 'string') {
    const conversation = createAiConversation(legacyMessages.length > 0 ? legacyMessages : undefined, typeof rawState.draft === 'string' ? rawState.draft : '')
    return {
      schemaVersion: 2,
      conversations: [conversation],
      activeConversationId: conversation.id,
      temporaryDraft: '',
      isTemporaryConversation: false,
    }
  }

  return fallback
}

const isThemeName = (value: string | null): value is ThemeName =>
  value === 'light' || value === 'dark' || value === 'system'

const getStoredTheme = (): ThemeName => {
  if (typeof localStorage === 'undefined') return 'system'
  const stored = localStorage.getItem('theme')
  return isThemeName(stored) ? stored : 'system'
}

const resolveThemeName = (theme: ThemeName): ResolvedThemeName => {
  if (theme !== 'system') return theme
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return 'light'
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
}

export const useWorkspaceStore = defineStore('workspace', {
  state: () => ({
    workspaces: [] as Workspace[],
    activeWorkspaceId: null as string | null,
    activeFilePath: '' as string,
    activeFileRelativePath: '' as string,
    openedTextFileContents: {} as Record<string, OpenTextFileState>,
    nextTextFileLoadRequestId: 0 as number,
    tabs: [] as WorkspaceTab[],
    // Runtime only. Workspace metadata uses the projection in `tabs`.
    visualTabSlots: [] as string[],
    previewTabId: '',
    activeTabId: '' as string,
    activeSystemPage: null as SystemPageId | null,
    activeSettingsSection: 'appearance' as SettingsSectionId,
    activeAgentDiff: null as AgentDiffViewState | null,
    activeAgentReferencePreview: null as { workspaceId: string; reference: AgentReference; sent: boolean } | null,
    sidebarLayout: createSidebarLayout(),
    aiAssistant: createDefaultAiAssistantState() as AiAssistantState,
    aiAssistantLoadStatus: 'idle' as 'idle' | 'loading' | 'ready' | 'error',
    aiAssistantLoadRequestId: 0,
    fileSessions: {} as Record<string, EditorSession>,
    outlineExpandedHeadingIds: {} as Record<string, string[]>,
    selectedPaths: [] as string[],
    expandedDirs: [] as string[],
    noteOrder: {} as Record<string, string[]>,
    dirEntries: {} as Record<string, FsEntry[]>,
    dirLoadStates: {} as Record<string, 'idle' | 'loading' | 'loaded' | 'error'>,
    dirLoadErrors: {} as Record<string, string>,
    dirLoadRequestIds: {} as Record<string, number>,
    nextDirLoadRequestId: 0 as number,
    isBusy: false as boolean,
    busyText: '' as string,
    isWorkspaceTransitioning: false as boolean,
    workspaceTransitionText: '' as string,
    lastError: '' as string,
    undoStack: [] as UndoAction[],
    redoStack: [] as UndoAction[],
    fileSortMode: 'name' as 'name' | 'created-asc' | 'created-desc',
    fileCreationTimes: {} as Record<string, number>,
    trashedFileCreationTimes: {} as Record<string, { restoreTo: string; entries: Record<string, number> }>,
    theme: getStoredTheme() as ThemeName,
    themePalette: getStoredThemePalette(),
    resolvedTheme: resolveThemeName(getStoredTheme()) as ResolvedThemeName,
    hasElectronWindowAPI: false as boolean,
    watchedWorkspaceId: null as string | null,
    fsUnsub: null as null | (() => void),
    inputDialogOpen: false as boolean,
    inputDialogTitle: '' as string,
    inputDialogPlaceholder: '' as string,
    inputDialogValue: '' as string,
    commandPaletteOpen: false as boolean,
    commandPaletteQuery: '' as string,
  }),
  getters: {
    sidebarSideFor: (state) => (id: SidebarPanelId): SidebarSide =>
      state.sidebarLayout.left.items.includes(id) ? 'left' : 'right',
    fileSidebarOpen: (state): boolean => SIDEBAR_SIDES.some(side => state.sidebarLayout[side].active === 'files'),
    activeAuxiliaryPanel: (state): Exclude<SidebarPanelId, 'files'> | null =>
      [state.sidebarLayout.right.active, state.sidebarLayout.left.active].find(
        (id): id is Exclude<SidebarPanelId, 'files'> => id !== null && id !== 'files',
      ) ?? null,
    activeSidebarPanel(): SidebarPanelId | null {
      return this.activeAuxiliaryPanel ?? (this.fileSidebarOpen ? 'files' : null)
    },
    confirmationDialogOpen: (): boolean => Boolean(useMessageDialogStore().current),
    confirmationDialogTitle: (): string => useMessageDialogStore().current?.options.title ?? '',
    confirmationDialogMessage: (): string => useMessageDialogStore().current?.options.message ?? '',
    confirmationDialogConfirmText: (): string => useMessageDialogStore().current?.options.buttons[0] ?? '确定',
    confirmationDialogCancelText: (): string => useMessageDialogStore().current?.options.buttons.at(-1) ?? '取消',
    confirmationDialogDanger: (): boolean => useMessageDialogStore().current?.options.dangerId !== undefined,
    isAiAssistantStateBlocked(state): boolean {
      return state.aiAssistantLoadStatus === 'loading' || state.aiAssistantLoadStatus === 'error'
    },
    activeTextFileState(state): OpenTextFileState | undefined {
      if (!state.activeFilePath || !isEditableTextPath(state.activeFilePath)) return undefined
      return state.openedTextFileContents[state.activeFileRelativePath]
    },
    activeFileContent(): string { return this.activeTextFileState?.content ?? '' },
    activeFileLoadedContent(): string { return this.activeTextFileState?.loadedContent ?? '' },
    activeFileIsSaving(): boolean { return this.activeTextFileState?.isSaving ?? false },
    activeFileSaveError(): string { return this.activeTextFileState?.saveError ?? '' },
    activeWorkspace(state) {
      return state.workspaces.find((w) => w.id === state.activeWorkspaceId) || null
    },
    isSupportedActiveFile(state) {
      return isSupportedPath(state.activeFilePath)
    },
    hasUnsavedChanges(state): boolean {
      if (!state.activeFilePath) return false
      if (!this.isSupportedActiveFile) return false
      if (!isEditableTextPath(state.activeFilePath)) return false // Media files don't have unsaved changes
      if (state.openedTextFileContents[state.activeFileRelativePath]?.isPartial) return false
      return this.activeFileContent !== this.activeFileLoadedContent
    },
    activeTab(state): WorkspaceTab | null {
      return state.tabs.find((tab) => tab.id === state.activeTabId) || null
    },
    activeDocumentTabId(state): string {
      return useExternalDocumentsStore().activeId || state.activeTabId
    },
    documentTabOrder(state): string[] {
      const ordinary = new Set(state.tabs.map(tab => tab.id))
      const remaining = new Set([...ordinary, ...useExternalDocumentsStore().documents.map(doc => doc.id)])
      const slots = state.visualTabSlots.filter(id => remaining.delete(id))
      // Restoration and programmatic reordering own the order of workspace tabs.
      let index = 0
      return [...slots, ...remaining].map(id => ordinary.has(id) ? state.tabs[index++].id : id)
    },
    activeFileTab(): FileWorkspaceTab | null {
      const tab = this.activeTab
      return tab?.kind === 'file' ? tab : null
    },
    activeSystemTab(): SystemWorkspaceTab | null {
      const tab = this.activeTab
      return tab?.kind === 'system' ? tab : null
    },
    keyOfDir: () => (dir: string) => normalizeDir(dir),
    activeDirEntries(state): FsEntry[] {
      if (!state.activeWorkspaceId) return []
      const currentDir = state.selectedPaths[0]
        ? (state.dirEntries[normalizeDir(state.selectedPaths[0])] ? state.selectedPaths[0] : pathDir(state.selectedPaths[0]))
        : ''
      const key = normalizeDir(currentDir)
      return state.dirEntries[key] || []
    },
    activeMarkdownFiles(): FsEntry[] {
      const entries = this.activeDirEntries
      return entries.filter((e) => !e.isDirectory && e.name.toLowerCase().endsWith('.md'))
    },
    activeExpandedSet(): Set<string> {
      return new Set(this.expandedDirs.map(normalizeDir))
    },
    activeAiAssistantConversation(state): AiAssistantConversation {
      if (state.aiAssistant.isTemporaryConversation || !state.aiAssistant.activeConversationId) {
        const now = Date.now()
        return {
          id: 'temporary',
          title: '新对话',
          createdAt: now,
          updatedAt: now,
          messages: [],
          draft: state.aiAssistant.temporaryDraft || '',
        }
      }
      return state.aiAssistant.conversations.find((conversation) => conversation.id === state.aiAssistant.activeConversationId)
        ?? state.aiAssistant.conversations[0]
        ?? createBlankAiConversation()
    },
    aiAssistantConversations(state): AiAssistantConversation[] {
      return sortAiAssistantConversations(state.aiAssistant.conversations)
    },
  },
  actions: {
    requestTextInput(title: string, defaultValue = '', placeholder = ''): Promise<string | null> {
      this.closeCommandPalette()
      if (this.confirmationDialogOpen) useMessageDialogStore().cancelAll()
      if (pendingTextInputResolve) {
        pendingTextInputResolve(null)
        pendingTextInputResolve = null
      }
      this.inputDialogTitle = title
      this.inputDialogPlaceholder = placeholder
      this.inputDialogValue = defaultValue
      this.inputDialogOpen = true
      return new Promise((resolve) => {
        pendingTextInputResolve = resolve
      })
    },

    submitTextInput() {
      const resolve = pendingTextInputResolve
      pendingTextInputResolve = null
      const value = this.inputDialogValue
      this.inputDialogOpen = false
      this.inputDialogTitle = ''
      this.inputDialogPlaceholder = ''
      this.inputDialogValue = ''
      resolve?.(value)
    },

    cancelTextInput() {
      const resolve = pendingTextInputResolve
      pendingTextInputResolve = null
      this.inputDialogOpen = false
      this.inputDialogTitle = ''
      this.inputDialogPlaceholder = ''
      this.inputDialogValue = ''
      resolve?.(null)
    },

    requestConfirmation(options: ConfirmationDialogOptions): Promise<boolean> {
      this.closeCommandPalette()
      if (pendingTextInputResolve || this.inputDialogOpen) {
        this.cancelTextInput()
      }
      return confirmMessageDialog(options)
    },

    acceptConfirmation() {
      const dialog = useMessageDialogStore()
      if (dialog.current) dialog.respond(dialog.current.id, 0)
    },

    cancelConfirmation() {
      const dialog = useMessageDialogStore()
      if (dialog.current) dialog.respond(dialog.current.id, dialog.current.options.cancelId)
    },

    toggleTheme() {
      this.setTheme(this.theme === 'light' ? 'dark' : this.theme === 'dark' ? 'system' : 'light')
    },
    setTheme(theme: ThemeName) {
      this.theme = theme
      if (typeof localStorage !== 'undefined') localStorage.setItem('theme', this.theme)
      this.applyTheme()
    },
    setThemePalette(palette: ThemePalette) {
      this.themePalette = normalizeThemePalette(palette)
      if (typeof localStorage !== 'undefined') localStorage.setItem(THEME_PALETTE_STORAGE_KEY, this.themePalette)
      this.applyTheme()
    },
    restoreDefaultTheme() {
      this.setThemePalette(DEFAULT_THEME_PALETTE)
      this.setTheme('system')
    },
    applyTheme() {
      const nextResolved = resolveThemeName(this.theme)
      this.resolvedTheme = nextResolved

      if (typeof document !== 'undefined') {
        document.documentElement.dataset.theme = nextResolved
        document.documentElement.dataset.palette = this.themePalette
        document.documentElement.classList.toggle('dark', nextResolved === 'dark')
      }

      if (systemThemeCleanup) {
        systemThemeCleanup()
        systemThemeCleanup = null
      }

      if (this.theme !== 'system') return
      if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return

      const media = window.matchMedia('(prefers-color-scheme: dark)')
      const onChange = () => {
        const resolved = resolveThemeName(this.theme)
        this.resolvedTheme = resolved
        if (typeof document === 'undefined') return
        document.documentElement.dataset.theme = resolved
        document.documentElement.classList.toggle('dark', resolved === 'dark')
      }

      if (typeof media.addEventListener === 'function') {
        media.addEventListener('change', onChange)
        systemThemeCleanup = () => media.removeEventListener('change', onChange)
      } else {
        media.addListener?.(onChange)
        systemThemeCleanup = () => media.removeListener?.(onChange)
      }
    },

    setBusy(isBusy: boolean, text = '') {
      this.isBusy = isBusy
      this.busyText = text
    },

    setWorkspaceTransition(isOn: boolean, text = '') {
      this.isWorkspaceTransitioning = isOn
      this.workspaceTransitionText = text
    },

    openCommandPalette(initialQuery = '') {
      if (this.inputDialogOpen || this.confirmationDialogOpen) return
      this.commandPaletteQuery = initialQuery
      this.commandPaletteOpen = true
    },

    closeCommandPalette() {
      this.commandPaletteOpen = false
      this.commandPaletteQuery = ''
    },

    setError(message: string) {
      this.lastError = message
    },

    clearError() {
      this.lastError = ''
    },

    resetAiAssistantState() {
      this.aiAssistant = createDefaultAiAssistantState()
    },

    ensureActiveAiAssistantConversation() {
      let conversation = this.aiAssistant.conversations.find((item) => item.id === this.aiAssistant.activeConversationId)
      if (!conversation) {
        conversation = this.aiAssistant.conversations[0]
      }
      if (!conversation) {
        conversation = createBlankAiConversation()
        this.aiAssistant.conversations = [conversation]
      }
      this.aiAssistant.activeConversationId = conversation.id
      return conversation
    },

    saveAiAssistantState() {
      const id = this.activeWorkspaceId
      if (!id || this.isAiAssistantStateBlocked) return
      window.electronAPI.workspaceAi.set(id, JSON.parse(JSON.stringify(this.aiAssistant))).catch(() => {})
    },

    touchAiAssistantConversation(conversation: AiAssistantConversation) {
      conversation.updatedAt = Date.now()
      if (!conversation.titleEdited && !conversation.titleGenerated) {
        conversation.title = getAiConversationTitle(conversation.messages)
      }
    },

    startTemporaryAiAssistantConversation() {
      this.aiAssistant.activeConversationId = null
      this.aiAssistant.isTemporaryConversation = true
      this.aiAssistant.temporaryDraft = ''
    },

    materializeAiAssistantConversationIfNeeded() {
      if (!this.aiAssistant.isTemporaryConversation && this.aiAssistant.activeConversationId) {
        return this.ensureActiveAiAssistantConversation()
      }
      const conversation = createBlankAiConversation()
      conversation.draft = this.aiAssistant.temporaryDraft || ''
      this.aiAssistant.conversations.unshift(conversation)
      this.aiAssistant.activeConversationId = conversation.id
      this.aiAssistant.isTemporaryConversation = false
      this.aiAssistant.temporaryDraft = ''
      this.saveAiAssistantState()
      return conversation
    },

    ensureAiAssistantConversationForRequest() {
      return this.materializeAiAssistantConversationIfNeeded().id
    },

    getAiAssistantConversationById(conversationId: string) {
      return this.aiAssistant.conversations.find((item) => item.id === conversationId) || null
    },

    appendAiAssistantMessageToConversation(
      conversationId: string,
      role: AiAssistantMessage['role'],
      text: string,
      actions?: AiAssistantMessageAction[],
      meta?: Pick<AiAssistantMessage, 'aiName' | 'taskId' | 'runId' | 'mode' | 'modelIdentity' | 'agentSummary' | 'references'>,
    ) {
      const conversation = this.getAiAssistantConversationById(conversationId)
      if (!conversation) return null
      const now = Date.now()
      const id = now + conversation.messages.length
      const references = role === 'user' ? normalizeAgentReferences(meta?.references) : undefined
      conversation.messages.push({
        id,
        role,
        text,
        ...(references ? { references } : {}),
        createdAt: now,
        aiName: role === 'assistant' && meta?.aiName?.trim() ? meta.aiName.trim() : undefined,
        actions,
        runId: role === 'assistant' ? meta?.runId : undefined,
        mode: role === 'assistant' ? meta?.mode : undefined,
        modelIdentity: role === 'assistant' ? meta?.modelIdentity : undefined,
        agentSummary: role === 'assistant' ? meta?.agentSummary : undefined,
      })
      this.touchAiAssistantConversation(conversation)
      this.saveAiAssistantState()
      return id
    },

    appendAiAssistantMessage(role: AiAssistantMessage['role'], text: string, actions?: AiAssistantMessageAction[], meta?: Pick<AiAssistantMessage, 'aiName' | 'taskId' | 'runId' | 'mode' | 'modelIdentity' | 'agentSummary'>) {
      const conversation = this.materializeAiAssistantConversationIfNeeded()
      return this.appendAiAssistantMessageToConversation(conversation.id, role, text, actions, meta)
    },

    updateAiAssistantMessageTextInConversation(conversationId: string, id: number, text: string, options?: { persist?: boolean }) {
      const conversation = this.getAiAssistantConversationById(conversationId)
      if (!conversation) return
      const message = conversation.messages.find((item) => item.id === id)
      if (!message) return
      message.text = text
      this.touchAiAssistantConversation(conversation)
      if (options?.persist === false) return
      this.saveAiAssistantState()
    },

    updateAiAssistantMessageText(id: number, text: string, options?: { persist?: boolean }) {
      const conversation = this.ensureActiveAiAssistantConversation()
      this.updateAiAssistantMessageTextInConversation(conversation.id, id, text, options)
    },

    updateAiAssistantMessageTimelineInConversation(conversationId: string, id: number, timeline: AiAssistantMessage['timeline'], options?: { persist?: boolean; touchConversation?: boolean }) {
      const conversation = this.getAiAssistantConversationById(conversationId)
      if (!conversation) return
      const message = conversation.messages.find((item) => item.id === id)
      if (!message) return
      message.timeline = timeline
      if (options?.touchConversation !== false) this.touchAiAssistantConversation(conversation)
      if (options?.persist === false) return
      this.saveAiAssistantState()
    },

    updateAiAssistantMessageTimeline(id: number, timeline: AiAssistantMessage['timeline'], options?: { persist?: boolean; touchConversation?: boolean }) {
      const conversation = this.ensureActiveAiAssistantConversation()
      this.updateAiAssistantMessageTimelineInConversation(conversation.id, id, timeline, options)
    },

    updateAiAssistantMessageMetaInConversation(conversationId: string, id: number, meta: Partial<Pick<AiAssistantMessage, 'aiName' | 'taskId' | 'runId' | 'mode' | 'modelIdentity' | 'agentSummary'>>, options?: { persist?: boolean; touchConversation?: boolean }) {
      const conversation = this.getAiAssistantConversationById(conversationId)
      if (!conversation) return
      const message = conversation.messages.find((item) => item.id === id)
      if (!message) return
      if (message.role === 'assistant') {
        if ('aiName' in meta) message.aiName = meta.aiName?.trim() || undefined
        if ('runId' in meta) message.runId = meta.runId?.trim() || undefined
        if ('mode' in meta) message.mode = meta.mode
        if ('modelIdentity' in meta) message.modelIdentity = meta.modelIdentity
        if ('agentSummary' in meta) message.agentSummary = meta.agentSummary
      }
      if (options?.touchConversation !== false) this.touchAiAssistantConversation(conversation)
      if (options?.persist === false) return
      this.saveAiAssistantState()
    },

    updateAiAssistantMessageMeta(id: number, meta: Partial<Pick<AiAssistantMessage, 'aiName' | 'taskId' | 'runId' | 'mode' | 'modelIdentity' | 'agentSummary'>>, options?: { persist?: boolean; touchConversation?: boolean }) {
      const conversation = this.ensureActiveAiAssistantConversation()
      this.updateAiAssistantMessageMetaInConversation(conversation.id, id, meta, options)
    },

    backfillAiAssistantMessageNames(aiName: string) {
      const value = aiName.trim()
      if (!value) return

      let changed = false
      this.aiAssistant.conversations.forEach((conversation) => {
        conversation.messages.forEach((message) => {
          if (message.role !== 'assistant' || message.aiName?.trim()) return
          message.aiName = message.createdAt === 1 ? 'Looma AI' : value
          changed = true
        })
      })

      if (changed) {
        this.saveAiAssistantState()
      }
    },

    appendAiAssistantMessageText(id: number, text: string) {
      const conversation = this.ensureActiveAiAssistantConversation()
      const message = conversation.messages.find((item) => item.id === id)
      if (!message) return
      message.text += text
      this.touchAiAssistantConversation(conversation)
      this.saveAiAssistantState()
    },


    removeAiAssistantMessagesByText(texts: string[]) {
      if (this.aiAssistant.isTemporaryConversation || !this.aiAssistant.activeConversationId) return
      const blocked = new Set(texts)
      const conversation = this.ensureActiveAiAssistantConversation()
      const nextMessages = conversation.messages.filter((message) => !blocked.has(message.text))
      if (nextMessages.length === conversation.messages.length) return
      conversation.messages = nextMessages
      this.touchAiAssistantConversation(conversation)
      this.saveAiAssistantState()
    },

    setAiAssistantDraft(value: string) {
      if (this.isAiAssistantStateBlocked) return
      if (this.aiAssistant.isTemporaryConversation || !this.aiAssistant.activeConversationId) {
        this.aiAssistant.isTemporaryConversation = true
        this.aiAssistant.activeConversationId = null
        this.aiAssistant.temporaryDraft = value
        return
      }
      const conversation = this.ensureActiveAiAssistantConversation()
      if (conversation.draft === value) return
      conversation.draft = value
      const workspaceId = this.activeWorkspaceId
      if (!workspaceId) return
      // Send immediately: no renderer debounce window on switch, send or close.
      window.electronAPI.workspaceAi.setDraft(workspaceId, conversation.id, value)
        .then(result => {
          if (!result.success && this.activeWorkspaceId === workspaceId) this.setError(result.error || '保存 AI 草稿失败')
        })
        .catch(() => {
          if (this.activeWorkspaceId === workspaceId) this.setError('保存 AI 草稿失败')
        })
    },

    createAiAssistantConversation() {
      this.startTemporaryAiAssistantConversation()
      return 'temporary'
    },

    setActiveAiAssistantConversation(id: string) {
      if (this.aiAssistant.activeConversationId === id) return
      const conversation = this.aiAssistant.conversations.find((item) => item.id === id)
      if (!conversation) return
      this.aiAssistant.activeConversationId = id
      this.aiAssistant.isTemporaryConversation = false
      this.aiAssistant.temporaryDraft = ''
      this.saveAiAssistantState()
    },

    deleteAiAssistantConversation(id: string) {
      this.deleteAiAssistantConversations([id])
    },

    deleteAiAssistantConversations(ids: readonly string[]) {
      const selected = new Set(ids)
      const nextConversations = this.aiAssistant.conversations.filter(conversation => !selected.has(conversation.id))
      if (nextConversations.length === this.aiAssistant.conversations.length) return

      if (nextConversations.length === 0) {
        this.aiAssistant.conversations = []
        this.aiAssistant.activeConversationId = null
        this.aiAssistant.isTemporaryConversation = true
        this.aiAssistant.temporaryDraft = ''
        this.saveAiAssistantState()
        return
      }

      this.aiAssistant.conversations = nextConversations
      if (this.aiAssistant.activeConversationId !== null && selected.has(this.aiAssistant.activeConversationId)) {
        const nextActive = sortAiAssistantConversations(nextConversations.filter((conversation) => !conversation.archived))[0]
          ?? sortAiAssistantConversations(nextConversations)[0]
        this.aiAssistant.activeConversationId = nextActive?.id ?? null
        this.aiAssistant.isTemporaryConversation = !nextActive
      }
      this.saveAiAssistantState()
    },

    renameAiAssistantConversation(id: string, title: string) {
      const conversation = this.aiAssistant.conversations.find((item) => item.id === id)
      const value = title.trim()
      if (!conversation || !value) return
      conversation.title = value.length > 40 ? `${value.slice(0, 40)}...` : value
      conversation.titleEdited = true
      conversation.updatedAt = Date.now()
      this.saveAiAssistantState()
    },

    toggleArchiveAiAssistantConversation(id: string) {
      const conversation = this.aiAssistant.conversations.find((item) => item.id === id)
      if (conversation) this.setAiAssistantConversationFlags([id], { archived: !conversation.archived })
    },

    togglePinAiAssistantConversation(id: string) {
      const conversation = this.aiAssistant.conversations.find((item) => item.id === id)
      if (conversation) this.setAiAssistantConversationFlags([id], { pinned: !conversation.pinned })
    },

    setAiAssistantConversationFlags(ids: readonly string[], flags: { pinned?: boolean; archived?: boolean; favorite?: boolean; category?: string }) {
      const selected = new Set(ids)
      const now = Date.now()
      let changed = false
      for (const conversation of this.aiAssistant.conversations) {
        if (!selected.has(conversation.id)) continue
        if (flags.pinned !== undefined && flags.pinned !== Boolean(conversation.pinned)) {
          conversation.pinned = flags.pinned
          conversation.pinnedAt = flags.pinned ? now : undefined
          changed = true
        }
        if (flags.archived !== undefined && flags.archived !== Boolean(conversation.archived)) {
          conversation.archived = flags.archived
          conversation.archivedAt = flags.archived ? now : undefined
          conversation.updatedAt = now
          changed = true
        }
        if (flags.favorite !== undefined) {
          const category = flags.favorite ? flags.category?.trim() || '默认收藏' : undefined
          if (flags.favorite !== Boolean(conversation.favorite) || category !== conversation.favoriteCategory) {
            conversation.favorite = flags.favorite
            conversation.favoriteCategory = category
            changed = true
          }
        }
      }
      if (changed) this.saveAiAssistantState()
    },

    toggleFavoriteAiAssistantConversation(id: string, category = '默认收藏') {
      const conversation = this.aiAssistant.conversations.find((item) => item.id === id)
      if (conversation) this.setAiAssistantConversationFlags([id], { favorite: !conversation.favorite, category })
    },

    setAiAssistantConversationFavoriteCategory(id: string, category: string) {
      const conversation = this.aiAssistant.conversations.find((item) => item.id === id)
      const value = category.trim()
      if (!conversation || !value) return
      conversation.favorite = true
      conversation.favoriteCategory = value
      this.saveAiAssistantState()
    },

    openSidebarPanel(id: SidebarPanelId) {
      const group = this.sidebarLayout[this.sidebarSideFor(id)]
      if (group.active === id) return
      group.active = id
      this.saveWorkspaceMeta().catch(() => {})
    },

    closeSidebarPanel(id: SidebarPanelId) {
      const group = this.sidebarLayout[this.sidebarSideFor(id)]
      if (group.active !== id) return
      group.active = null
      this.saveWorkspaceMeta().catch(() => {})
    },

    toggleSidebarPanel(id: SidebarPanelId) {
      if (this.sidebarLayout[this.sidebarSideFor(id)].active === id) this.closeSidebarPanel(id)
      else this.openSidebarPanel(id)
    },

    moveSidebarPanel(id: SidebarPanelId, side: SidebarSide, before: SidebarPanelId | null) {
      const sourceSide = this.sidebarSideFor(id)
      const source = this.sidebarLayout[sourceSide]
      const destination = this.sidebarLayout[side]
      if (id === before || (before !== null && !destination.items.includes(before))) return
      const items = destination.items.filter(item => item !== id)
      items.splice(before === null ? items.length : items.indexOf(before), 0, id)
      if (side === sourceSide && items.every((item, index) => item === source.items[index])) return
      if (side !== sourceSide) {
        source.items = source.items.filter(item => item !== id)
        if (source.active === id) {
          source.active = null
          destination.active = id
        }
      }
      destination.items = items
      this.saveWorkspaceMeta().catch(() => {})
    },

    // Compatibility entry points; the legacy metadata is a projection only.
    setActiveSidebarPanel(id: SidebarPanelId | null) {
      if (id) this.openSidebarPanel(id)
      else {
        for (const side of SIDEBAR_SIDES) this.sidebarLayout[side].active = null
        this.saveWorkspaceMeta().catch(() => {})
      }
    },

    setFileSidebarOpen(open: boolean) {
      if (open) this.openSidebarPanel('files')
      else this.closeSidebarPanel('files')
    },

    setActiveAuxiliaryPanel(id: Exclude<SidebarPanelId, 'files'> | null) {
      if (id) this.openSidebarPanel(id)
      else if (this.activeAuxiliaryPanel) this.closeSidebarPanel(this.activeAuxiliaryPanel)
    },

    setOutlineExpandedHeadingIds(sourceKey: string, ids: string[]) {
      if (!sourceKey) return
      const normalizedIds = Array.from(new Set(ids))
      const currentIds = this.outlineExpandedHeadingIds[sourceKey]
      if (
        currentIds
        && currentIds.length === normalizedIds.length
        && currentIds.every((id, index) => id === normalizedIds[index])
      ) return
      this.outlineExpandedHeadingIds = {
        ...this.outlineExpandedHeadingIds,
        [sourceKey]: normalizedIds,
      }
      this.saveWorkspaceMeta().catch(() => {})
    },

    resetActiveFileState() {
      this.activeFilePath = ''
      this.activeFileRelativePath = ''
    },

    syncLegacyTabState() {
      if (!this.tabs.some((tab) => tab.id === this.previewTabId)) this.previewTabId = ''
      const active = this.tabs.find((tab) => tab.id === this.activeTabId) || null
      this.activeSystemPage = active?.kind === 'system' ? active.page : null
    },

    setTabs(nextTabs: WorkspaceTab[], activeTabId?: string) {
      const nextActiveTabId = activeTabId ?? this.activeTabId
      this.tabs = normalizeWorkspaceTabs(nextTabs)
      this.activeTabId = nextActiveTabId && this.tabs.some((tab) => tab.id === nextActiveTabId) ? nextActiveTabId : ''
      this.syncLegacyTabState()
    },

    retainTab(tabId: string) {
      if (this.previewTabId !== tabId) return
      this.previewTabId = ''
      this.saveWorkspaceMeta().catch(() => {})
    },

    placeNewDocumentTab(tabId: string) {
      const order = [...this.documentTabOrder]
      const anchor = order.indexOf(this.activeDocumentTabId)
      order.splice(anchor < 0 ? order.length : anchor + 1, 0, tabId)
      this.visualTabSlots = order
      return order
    },

    insertWorkspaceTab(tab: WorkspaceTab) {
      const order = this.placeNewDocumentTab(tab.id)
      const following = new Set(order.slice(order.indexOf(tab.id) + 1))
      const index = this.tabs.findIndex(item => following.has(item.id))
      this.tabs.splice(index < 0 ? this.tabs.length : index, 0, tab)
    },

    openExternalDocument(input: ExternalDocumentData) {
      const external = useExternalDocumentsStore()
      if (!external.documents.some(doc => doc.id === input.id)) this.placeNewDocumentTab(input.id)
      external.open(input)
    },

    openPreviewFileTab(relativePath: string) {
      const rel = normalizeDir(relativePath)
      if (!rel) return
      const id = getFileTabId(rel)
      if (this.tabs.some((tab) => tab.id === id)) {
        this.activateTab(id)
        return
      }
      if (this.previewTabId && this.isTabDirty(this.previewTabId)) this.retainTab(this.previewTabId)
      const index = this.tabs.findIndex((tab) => tab.id === this.previewTabId)
      if (index >= 0) {
        this.visualTabSlots = this.documentTabOrder.map(tabId => tabId === this.previewTabId ? id : tabId)
        const [removed] = this.tabs.splice(index, 1, createFileTab(rel))
        this.cleanupTabState(removed)
      } else {
        this.insertWorkspaceTab(createFileTab(rel))
      }
      this.previewTabId = id
      this.activateTab(id)
    },

    openFileTab(relativePath: string) {
      const rel = normalizeDir(relativePath)
      if (!rel) {
        useExternalDocumentsStore().activeId = null
        this.activeTabId = ''
        this.activeSystemPage = null
        this.resetActiveFileState()
        return
      }

      const id = getFileTabId(rel)
      if (!this.tabs.some((tab) => tab.id === id)) {
        this.insertWorkspaceTab(createFileTab(rel))
      }
      this.retainTab(id)
      this.activateTab(id)
    },

    openSystemTab(page: SystemPageId, options: { section?: SettingsSectionId } = {}) {
      const id = getSystemTabId(page)
      if (!this.tabs.some((tab) => tab.id === id)) {
        this.insertWorkspaceTab(createSystemTab(page))
      }
      if (page === 'settings') {
        this.activeSettingsSection = options.section || this.activeSettingsSection
      }
      this.activateTab(id)
    },

    activateTab(tabId: string) {
      const tab = this.tabs.find((item) => item.id === tabId)
      if (!tab) return

      this.activeTabId = tab.id
      useExternalDocumentsStore().activeId = null
      if (tab.kind === 'file') {
        this.activateFileTab(tab.relativePath)
      } else {
        this.activateSystemTab(tab.page)
      }
      this.syncLegacyTabState()
      this.saveWorkspaceMeta().catch(() => {})
    },

    openSettingsPage(section: SettingsSectionId = 'appearance') {
      this.openSystemTab('settings', { section })
    },

    openRagIndexPage() {
      this.openSystemTab('rag-index')
    },

    openAiHistoryPage() {
      this.openSystemTab('ai-history')
    },

    openHelpPage() {
      this.openSystemTab('help')
    },

    openAgentDiffPage(payload: AgentDiffViewState) {
      const path = normalizeAiAssistantSourcePath(payload.path)
      if (!path || !payload.approvalId || !payload.conversationId || !payload.workspaceId) return false
      this.activeAgentDiff = {
        workspaceId: payload.workspaceId,
        conversationId: payload.conversationId,
        approvalId: payload.approvalId,
        path,
        operation: payload.operation,
        diff: payload.diff.slice(0, 250_000),
        additions: Math.max(0, Math.round(payload.additions)),
        deletions: Math.max(0, Math.round(payload.deletions)),
      }
      this.openSystemTab('agent-diff')
      return true
    },

    openAgentReferencePreview(reference: AgentReference, sent: boolean) {
      const workspaceId = this.activeWorkspaceId
      if (!workspaceId || this.isWorkspaceTransitioning) return
      const snapshot = normalizeAgentReferences([reference])?.[0]
      if (!snapshot) return
      this.activeAgentReferencePreview = { workspaceId, reference: snapshot, sent }
      this.openSystemTab('agent-reference-preview')
    },

    closeSystemPage(page: SystemPageId) {
      this.closeTab(getSystemTabId(page)).catch(() => {})
    },

    isFileDirty(relativePath: string) {
      const rel = normalizeDir(relativePath)
      const state = this.openedTextFileContents[rel]
      if (!state || state.isPartial) return false
      return Boolean(state.hasPendingEditorChanges || state.content !== state.loadedContent)
    },

    isSystemTabDirty(_page: SystemPageId) {
      return false
    },

    isTabDirty(tabId: string) {
      const tab = this.tabs.find((item) => item.id === tabId)
      if (!tab) return false
      if (tab.kind === 'file') return this.isFileDirty(tab.relativePath)
      return this.isSystemTabDirty(tab.page)
    },

    async confirmCloseDirtyTab(tab: WorkspaceTab): Promise<'save' | 'discard' | 'cancel'> {
      const title = getTabTitle(tab)
      const result = await showMessageDialog({
        type: 'warning',
        title: '内容尚未保存',
        message: `${title} 有未保存的更改，关闭前要保存吗？`,
        buttons: ['保存', '不保存', '取消'],
        defaultId: 0,
        cancelId: 2,
      })
      if (result.response === 0) return 'save'
      if (result.response === 1) return 'discard'
      return 'cancel'
    },

    async saveTab(tab: WorkspaceTab): Promise<boolean> {
      if (tab.kind === 'file') {
        const state = this.openedTextFileContents[tab.relativePath]
        const result = await this.saveActiveFileContent(state?.content, tab.relativePath)
        return result.success && (!state?.viewport || !this.isFileDirty(tab.relativePath))
      }
      return true
    },

    discardTabChanges(tab: WorkspaceTab) {
      if (tab.kind !== 'file') return
      const state = this.openedTextFileContents[tab.relativePath]
      if (!state) return
      const workspaceId = this.activeWorkspaceId
      this.cancelDraftRecoveryTimer(tab.relativePath)
      const recoveryRevision = state.recoveryRevision
      this.openedTextFileContents[tab.relativePath] = {
        ...state,
        content: state.loadedContent,
        saveError: '',
        recoveryRevision: undefined,
        recoveryConflict: false,
      }
      if (workspaceId && recoveryRevision) {
        window.electronAPI.draftRecovery?.remove(workspaceId, tab.relativePath, recoveryRevision).catch(() => {})
      }

    },

    cleanupTabState(tab: WorkspaceTab) {
      if (tab.kind === 'file') {
        this.removeOpenedTextFileStates([tab.relativePath])
      } else if (tab.page === 'agent-diff') {
        this.activeAgentDiff = null
      } else if (tab.page === 'agent-reference-preview') {
        this.activeAgentReferencePreview = null
      }
    },

    removeTab(tabId: string) {
      const idx = this.tabs.findIndex((tab) => tab.id === tabId)
      if (idx === -1) return

      const [removed] = this.tabs.splice(idx, 1)
      this.cleanupTabState(removed)

      if (this.activeTabId === tabId) {
        const nextTab = this.tabs[idx] || this.tabs[idx - 1]
        if (nextTab) {
          this.activeTabId = nextTab.id
          if (nextTab.kind === 'file') this.activateFileTab(nextTab.relativePath)
          else this.activateSystemTab(nextTab.page)
        } else {
          this.activeTabId = ''
          this.activeSystemPage = null
          this.resetActiveFileState()
        }
      }
      this.syncLegacyTabState()
    },

    async closeTab(tabId: string): Promise<boolean> {
      const tab = this.tabs.find((item) => item.id === tabId)
      if (!tab) return true

      if (this.isTabDirty(tabId)) {
        const decision = await this.confirmCloseDirtyTab(tab)
        if (decision === 'cancel') return false
        if (decision === 'save') {
          const saved = await this.saveTab(tab)
          if (!saved) return false
        } else {
          this.discardTabChanges(tab)
        }
      }

      this.removeTab(tabId)
      await this.saveWorkspaceMeta()
      return true
    },

    async closeTabsToRight(tabId: string) {
      const idx = this.tabs.findIndex((tab) => tab.id === tabId)
      if (idx === -1) return
      const toClose = this.tabs.slice(idx + 1)
      for (const tab of toClose) {
        const ok = await this.closeTab(tab.id)
        if (!ok) break
      }
    },

    async closeTabsToLeft(tabId: string) {
      const idx = this.tabs.findIndex((tab) => tab.id === tabId)
      if (idx === -1) return
      const toClose = this.tabs.slice(0, idx)
      for (const tab of toClose) {
        const ok = await this.closeTab(tab.id)
        if (!ok) break
      }
    },

    async closeOtherTabs(tabId: string) {
      const idx = this.tabs.findIndex((tab) => tab.id === tabId)
      if (idx === -1) return
      const toClose = this.tabs.filter((tab) => tab.id !== tabId)
      for (const tab of toClose) {
        const ok = await this.closeTab(tab.id)
        if (!ok) break
      }
    },

    async closeSavedTabs() {
      const toClose = this.tabs.filter((tab) => !this.isTabDirty(tab.id))
      for (const tab of toClose) {
        const ok = await this.closeTab(tab.id)
        if (!ok) break
      }
    },

    async closeAllTabs() {
      const toClose = [...this.tabs]
      for (const tab of toClose) {
        const ok = await this.closeTab(tab.id)
        if (!ok) break
      }
    },

    resolveAbsolutePath(relativePath: string) {
      const ws = this.activeWorkspace
      const rel = normalizeDir(relativePath)
      if (!ws || !rel) return ''
      const sep = pathSep(ws.path)
      const root = ws.path.endsWith(sep) ? ws.path.slice(0, -1) : ws.path
      return root + sep + rel.split('/').join(sep)
    },

    removeOpenedTextFileStates(relativePaths: string[]) {
      const targets = relativePaths.map(normalizeDir).filter(Boolean)
      for (const path of Object.keys(this.openedTextFileContents)) {
        const rel = normalizeDir(path)
        if (targets.some((target) => isSameOrChildPath(target, rel))) {
          this.cancelDraftRecoveryTimer(rel)
          delete this.openedTextFileContents[rel]
        }
      }
    },

    async removeDraftRecoveryForPaths(relativePaths: string[]) {
      const workspaceId = this.activeWorkspaceId
      const recoveryApi = window.electronAPI.draftRecovery
      if (!workspaceId || !recoveryApi?.removePaths) return
      const targets = relativePaths.map(normalizeDir).filter(Boolean)
      for (const [relativePath, state] of Object.entries(this.openedTextFileContents) as [string, OpenTextFileState][]) {
        const rel = normalizeDir(relativePath)
        if (!targets.some((target) => isSameOrChildPath(target, rel))) continue
        this.cancelDraftRecoveryTimer(rel)
        state.recoveryRevision = undefined
      }
      try {
        const result = await recoveryApi.removePaths(workspaceId, targets)
        if (!result.success) this.setError(result.error || '恢复草稿清理失败')
      } catch (error) {
        this.setError(`恢复草稿清理失败: ${error instanceof Error ? error.message : String(error)}`)
      }
    },

    async migrateDraftRecoveryAfterMove(items: { from: string; to: string }[]) {
      const workspaceId = this.activeWorkspaceId
      const recoveryApi = window.electronAPI.draftRecovery
      if (!workspaceId || !recoveryApi?.movePaths) return
      const result = await recoveryApi.movePaths(workspaceId, items).catch(() => null)
      if (!result?.success) this.setError(result?.error || '恢复草稿未能跟随文件移动')
      for (const [relativePath, state] of Object.entries(this.openedTextFileContents) as [string, OpenTextFileState][]) {
        const rel = normalizeDir(relativePath)
        if (!items.some((item) => isSameOrChildPath(normalizeDir(item.to), rel))) continue
        if (state.content !== state.loadedContent) await this.persistDraftRecoveryNow(rel)
      }
    },

    remapOpenedTextFileStates(items: { from: string; to: string }[]) {
      const nextStates: Record<string, OpenTextFileState> = {}
      for (const [relPath, state] of Object.entries(this.openedTextFileContents) as [string, OpenTextFileState][]) {
        const nextPath = remapByMoves(relPath, items)
        // The in-flight transaction still owns the old path, not the moved state.
        nextStates[nextPath] = nextPath === relPath ? state : { ...state, isSaving: false }
      }
      this.openedTextFileContents = nextStates
    },

    getCurrentDir() {
      return resolveCurrentDir(this.selectedPaths, this.dirEntries)
    },

    async refreshDirs(workspaceId: string, dirs: string[]) {
      const uniqueDirs = Array.from(new Set(dirs.map(normalizeDir)))
      for (const dir of uniqueDirs) {
        await this.loadDir(workspaceId, dir)
      }
    },

    async ensureFileParentDirsExpanded(relativePath: string) {
      const ws = this.activeWorkspaceId
      if (!ws) return

      const parentDir = pathDir(relativePath)
      if (!parentDir) return

      const ancestors = parentDir
        .split('/')
        .map((_, index, parts) => parts.slice(0, index + 1).join('/'))

      const expanded = new Set(this.expandedDirs.map(normalizeDir))
      let changed = false

      for (const dir of ancestors) {
        if (!expanded.has(dir)) {
          expanded.add(dir)
          changed = true
        }
      }

      if (changed) {
        this.expandedDirs = Array.from(expanded)
      }

      for (const dir of ancestors) {
        if (this.dirLoadStates[dir] !== 'loaded' && this.dirLoadStates[dir] !== 'loading') {
          await this.loadDir(ws, dir)
        }
      }

      if (changed) {
        await this.saveWorkspaceMeta()
      }
    },

    async syncSelectionAfterRemoval(removedPaths: string[]) {
      const remaining = removePathsAndDescendants(this.selectedPaths, removedPaths)
      if (remaining.length !== this.selectedPaths.length) {
        this.selectedPaths = remaining
        await this.saveWorkspaceMeta()
      }
    },

    syncOpenedFilesAfterRemoval(removedPaths: string[]) {
      const prevIds = this.tabs.map((tab) => tab.id).join('\0')
      this.tabs = removeFileTabsByPaths(this.tabs, removedPaths)
      this.removeOpenedTextFileStates(removedPaths)
      if (this.activeFileRelativePath && removedPaths.some((path) => isSameOrChildPath(path, this.activeFileRelativePath))) {
        const nextTab = this.tabs[0]
        if (nextTab) {
          this.activeTabId = nextTab.id
          if (nextTab.kind === 'file') this.activateFileTab(nextTab.relativePath)
          else this.activateSystemTab(nextTab.page)
        } else {
          this.activeTabId = ''
          this.resetActiveFileState()
        }
      }
      this.syncLegacyTabState()
      return this.tabs.map((tab) => tab.id).join('\0') !== prevIds
    },

    syncOpenedFilesAfterMove(items: { from: string; to: string }[]) {
      for (const relativePath of Object.keys(this.openedTextFileContents)) {
        const rel = normalizeDir(relativePath)
        if (remapByMoves(rel, items) !== rel) this.cancelDraftRecoveryTimer(rel)
      }
      const result = remapFileTabsByMoves(this.tabs, items)
      const preview = this.tabs.find((tab) => tab.id === this.previewTabId)
      if (preview?.kind === 'file') {
        const nextId = getFileTabId(remapByMoves(preview.relativePath, items))
        if (nextId !== preview.id) this.visualTabSlots = this.documentTabOrder.map(id => id === preview.id ? nextId : id)
        this.previewTabId = nextId
      }
      this.tabs = result.tabs
      const activeTab = this.activeTabId ? this.tabs.find((tab) => tab.id === this.activeTabId) : null
      if (!activeTab && this.activeFileRelativePath) {
        const remappedActive = remapByMoves(this.activeFileRelativePath, items)
        this.activeTabId = this.tabs.some((tab) => tab.id === getFileTabId(remappedActive)) ? getFileTabId(remappedActive) : this.activeTabId
      }
      this.remapOpenedTextFileStates(items)
      this.syncLegacyTabState()
      return result.changed
    },

    async applyHistoryEffects(effects: HistoryEffects, options: { reopenRestored?: boolean } = {}) {
      let shouldSaveMeta = false

      if (effects.trashedItems?.length) {
        const result = stashFileCreationTimes(
          this.fileCreationTimes,
          this.trashedFileCreationTimes,
          effects.trashedItems,
        )
        this.fileCreationTimes = result.creationTimes
        this.trashedFileCreationTimes = result.trashedCreationTimes
        if (result.changed) shouldSaveMeta = true
      }

      if (effects.restoredItems?.length) {
        const result = restoreFileCreationTimes(
          this.fileCreationTimes,
          this.trashedFileCreationTimes,
          effects.restoredItems,
        )
        this.fileCreationTimes = result.creationTimes
        this.trashedFileCreationTimes = result.trashedCreationTimes
        if (result.changed) shouldSaveMeta = true
      }

      if (effects.restoredPaths?.length) {
        const restoredPaths = effects.restoredPaths.map(normalizeDir).filter(Boolean)
        if (restoredPaths.length > 0 && (
          restoredPaths.length !== this.selectedPaths.length
          || restoredPaths.some((path, index) => path !== this.selectedPaths[index])
        )) {
          this.selectedPaths = restoredPaths
          shouldSaveMeta = true
        }
      }

      if (effects.removedPaths?.length) {
        const removedPaths = effects.removedPaths
        const creationTimeResult = removeFileCreationTimes(this.fileCreationTimes, removedPaths)
        this.fileCreationTimes = creationTimeResult.creationTimes
        if (creationTimeResult.changed) shouldSaveMeta = true
        const isActiveFileRemoved = removedPaths.some((path) => isSameOrChildPath(path, this.activeFileRelativePath))
        if (isActiveFileRemoved) {
          this.resetActiveFileState()
        }

        if (this.syncOpenedFilesAfterRemoval(removedPaths)) {
          shouldSaveMeta = true
        }
        await this.removeDraftRecoveryForPaths(removedPaths)

        await this.syncSelectionAfterRemoval(removedPaths)
      }

      if (effects.movedItems?.length) {
        const movedItems = effects.movedItems
        const creationTimeResult = remapFileCreationTimes(this.fileCreationTimes, movedItems)
        this.fileCreationTimes = creationTimeResult.creationTimes
        if (creationTimeResult.changed) shouldSaveMeta = true
        const activeBeforeMove = this.activeFileRelativePath
        const activeAfterMove = activeBeforeMove ? remapByMoves(activeBeforeMove, movedItems) : activeBeforeMove

        if (this.syncOpenedFilesAfterMove(movedItems)) {
          shouldSaveMeta = true
        }
        await this.migrateDraftRecoveryAfterMove(movedItems)

        const nextSelectedPaths = this.selectedPaths.map((path) => remapByMoves(path, movedItems))
        if (nextSelectedPaths.some((path, index) => path !== this.selectedPaths[index])) {
          this.selectedPaths = nextSelectedPaths
          shouldSaveMeta = true
        }

        const nextExpandedDirs = this.expandedDirs.map((path) => remapByMoves(path, movedItems))
        if (nextExpandedDirs.some((path, index) => path !== this.expandedDirs[index])) {
          this.expandedDirs = nextExpandedDirs
          shouldSaveMeta = true
        }

        if (activeAfterMove && activeAfterMove !== activeBeforeMove) {
          this.setActiveFileRelative(activeAfterMove)
          shouldSaveMeta = true
        }
      }

      if (options.reopenRestored && effects.restoredPaths?.length) {
        const workspaceId = this.activeWorkspaceId
        for (const restoredPath of effects.restoredPaths) {
          if (!workspaceId || !isSupportedPath(restoredPath)) continue
          const entry = await window.electronAPI.fs.isFile(workspaceId, restoredPath)
          if (workspaceId !== this.activeWorkspaceId) break
          if (!entry.success || !entry.data) continue
          this.setActiveFileRelative(restoredPath)
          shouldSaveMeta = true
          break
        }
      }

      if (shouldSaveMeta) {
        await this.saveWorkspaceMeta()
      }
    },

    async refreshHistoryDirs(workspaceId: string, effects?: HistoryEffects | null) {
      const currentDir = this.getCurrentDir()
      await this.refreshDirs(workspaceId, [currentDir, ...(effects?.affectedDirs || [])])
    },

    selectPath(path: string, multi: boolean = false, rightClick: boolean = false) {
      const p = normalizeDir(path)
      if (rightClick) {
        if (!this.selectedPaths.includes(p)) {
          this.selectedPaths = [p]
        }
      } else if (multi) {
        if (this.selectedPaths.includes(p)) {
          this.selectedPaths = this.selectedPaths.filter((x) => x !== p)
        } else {
          this.selectedPaths.push(p)
        }
      } else {
        this.selectedPaths = [p]
      }
      this.saveWorkspaceMeta().catch(console.error)
    },

    clearSelection() {
      this.selectedPaths = []
      this.saveWorkspaceMeta().catch(console.error)
    },

    async init() {
      this.applyTheme()
      if (!((window as any).electronAPI && (window as any).electronAPI.workspace)) {
        this.setError('请使用 Electron 启动应用')
        return
      }
      const urlParams = new URLSearchParams(window.location.search)
      const wsFromUrl = urlParams.get('workspaceId')
      
      const stateResult = await window.electronAPI.workspace.getState()
      if (!stateResult.success || !stateResult.data) {
        this.setError(stateResult.error || 'Failed to load workspaces')
        return
      }

      const listResult = await window.electronAPI.workspace.list()
      if (!listResult.success || !listResult.data) {
        this.setError(listResult.error || 'Failed to load workspaces')
        return
      }

      this.workspaces = listResult.data
      let nextActive = wsFromUrl || stateResult.data.activeId || this.workspaces[0]?.id || null
      while (nextActive) {
        const canOpen = await this.ensureWorkspaceCanOpen(nextActive)
        if (canOpen) break
        await this.refreshWorkspaces()
        nextActive = this.workspaces[0]?.id || null
      }
      this.activeWorkspaceId = nextActive

      if (!this.workspaces.length) {
        this.hasElectronWindowAPI = Boolean((window as any).electronAPI?.window)
        return
      }

      if (this.activeWorkspaceId) {
        await this.switchWorkspaceInternal(this.activeWorkspaceId)
      }

      this.hasElectronWindowAPI = Boolean((window as any).electronAPI?.window)
    },

    async switchWorkspaceFlow() {
      await this.openWorkspaceInNewWindowFlow()
    },

    async openWorkspaceInNewWindowFlow() {
      this.clearError()
      this.setBusy(true, '正在选择文件夹...')
      const dir = await window.electronAPI.workspace.selectDir()
      if (!dir) {
        this.setBusy(false)
        return
      }
      this.setBusy(true, '正在打开工作空间...')
      const defaultName = dir.split(/[\\/]/).pop() || 'Workspace'
      const result = await window.electronAPI.workspace.create(dir, defaultName)
      this.setBusy(false)
      if (!result.success || !result.data) {
        this.setError(result.error || 'Failed to create workspace')
        return
      }
      await this.refreshWorkspaces()
      await this.openWorkspaceInNewWindow(result.data.id)
    },

    async createWorkspaceFlow() {
      await this.openWorkspaceInNewWindowFlow()
    },

    async newWorkspaceFlow() {
      await this.newWorkspaceInNewWindowFlow()
    },

    async newWorkspaceInNewWindowFlow() {
      this.clearError()
      this.setBusy(true, '正在选择保存位置...')
      const parent = await window.electronAPI.workspace.selectDir()
      if (!parent) {
        this.setBusy(false)
        return
      }
      this.setBusy(false)
      const name = ((await this.requestTextInput('新建工作空间', 'Workspace', '输入工作空间名称')) ?? '').trim()
      if (!name) return
      const useTemplate = await this.requestConfirmation({
        title: '创建工作空间',
        message: '是否基于模板生成初始内容？',
        confirmText: '基于模板',
        cancelText: '空工作空间',
      })
      this.setBusy(true, '正在创建工作空间...')
      const r = await window.electronAPI.workspace.new(parent, name, useTemplate ? 'basic' : 'empty')
      this.setBusy(false)
      if (!r.success || !r.data) {
        this.setError(r.error || 'Failed to create workspace')
        return
      }
      await this.refreshWorkspaces()
      await this.openWorkspaceInNewWindow(r.data.id)
    },

    async refreshWorkspaces() {
      const listResult = await window.electronAPI.workspace.list()
      if (!listResult.success || !listResult.data) {
        this.setError(listResult.error || 'Failed to load workspaces')
        return
      }
      this.workspaces = listResult.data
      if (this.activeWorkspaceId && !this.workspaces.some((w) => w.id === this.activeWorkspaceId)) {
        this.activeWorkspaceId = this.workspaces[0]?.id || null
      }
    },

    async removeMissingWorkspaceRecord(id: string, info?: { name?: string; path?: string }) {
      const fallback = this.workspaces.find((w) => w.id === id)
      const name = info?.name || fallback?.name || '该工作空间'
      const workspacePath = info?.path || fallback?.path || ''
      await showMessageDialog({
        type: 'warning',
        title: '工作空间已丢失',
        message: `${name} 已被移动或删除，已从最近打开记录中移除。`,
        detail: workspacePath,
        buttons: ['确定'],
        defaultId: 0,
        cancelId: 0,
      })

      const removeResult = await window.electronAPI.workspace.remove(id)
      if (!removeResult.success && removeResult.error !== 'Workspace not found') {
        this.setError(removeResult.error || 'Failed to remove workspace')
      }
      await this.refreshWorkspaces()
    },

    async ensureWorkspaceCanOpen(id: string) {
      const existsResult = await window.electronAPI.workspace.checkExists(id)
      if (!existsResult.success) {
        this.setError(existsResult.error || 'Failed to check workspace')
        return false
      }
      if (!existsResult.data) return false
      if (existsResult.data.exists) return true
      await this.removeMissingWorkspaceRecord(id, existsResult.data)
      return false
    },

    async clearActiveWorkspace() {
      const prev = this.watchedWorkspaceId
      if (prev) {
        await window.electronAPI.fs.watchStop(prev)
      }
      this.activeWorkspaceId = null
      this.previewTabId = ''
      this.activeAgentReferencePreview = null
      this.resetActiveFileState()
      this.tabs = []
      this.visualTabSlots = []
      this.activeTabId = ''
      this.activeSystemPage = null
      this.watchedWorkspaceId = null
      this.openedTextFileContents = {}
      this.sidebarLayout = createSidebarLayout()
      this.resetAiAssistantState()
      this.selectedPaths = []
      this.expandedDirs = []
      this.noteOrder = {}
      this.outlineExpandedHeadingIds = {}
      this.fileCreationTimes = {}
      this.trashedFileCreationTimes = {}
      this.dirEntries = {}
      this.dirLoadStates = {}
      this.dirLoadErrors = {}
      this.dirLoadRequestIds = {}
      this.undoStack = []
      this.redoStack = []

      await window.electronAPI.workspace.setActive(null)
    },

    async adoptExternalDocument(relativePath: string, doc: ExternalDocumentData, diskContent: string, claim: () => Promise<unknown> = async () => {}) {
      const workspaceId = this.activeWorkspaceId
      if (!workspaceId || this.isFileDirty(relativePath) || this.openedTextFileContents[relativePath]?.isSaving) throw new Error('目标标签存在未保存内容，已保留两个编辑现场')
      const revision = createDraftRecoveryRevision()
      const result = await window.electronAPI.draftRecovery.save({ workspaceId, relativePath, draftContent: doc.content, baseContent: doc.baseContent, revision })
      if (!result.success) throw new Error(result.error || '工作空间恢复草稿保存失败')
      try { await claim() } catch (error) {
        await window.electronAPI.draftRecovery.remove(workspaceId, relativePath, revision).catch(() => {})
        throw error
      }
      this.openedTextFileContents[relativePath] = {
        content: doc.content, loadedContent: doc.baseContent,
        isPartial: false, isLoading: false, isLoadingMore: false, isSaving: false,
        nextOffset: 0, totalBytes: 0, useChunkedPreview: false,
        loadRequestId: ++this.nextTextFileLoadRequestId,
        hasPendingEditorChanges: false, recoveryRevision: revision,
        recoveryConflict: diskContent !== doc.baseContent,
        saveError: diskContent !== doc.baseContent ? '文件已被其他程序修改，已保留交接草稿；保存前请确认。' : '',
      }
      this.openFileTab(relativePath)
      // Workspace recovery is durable before removing the external backup.
      await window.electronAPI.externalDocuments.close(doc.id).catch(() => {})
    },

    async openWorkspaceInNewWindow(id: string) {
      if (!id || useExternalDocumentsStore().transferring) return
      const canOpen = await this.ensureWorkspaceCanOpen(id)
      if (!canOpen) return
      const external = useExternalDocumentsStore()
      if (external.activeId && id !== this.activeWorkspaceId) {
        const transferred = await external.transferCurrent(id)
        // Only retire an empty single-file window after the target accepted ownership.
        // Other external tabs (including pending edits) must stay in their source window.
        if (transferred && !this.activeWorkspaceId && external.documents.length === 0
          && new URLSearchParams(window.location.search).get('editorOnly') === '1') {
          await window.electronAPI.window.close()
        }
        return
      }
      await (window as any).electronAPI?.window?.openWorkspace?.(id)
    },

    async switchWorkspace(id: string) {
      if (!id) return
      if (this.isWorkspaceTransitioning) return

      const canOpen = await this.ensureWorkspaceCanOpen(id)
      if (!canOpen) return

      this.setWorkspaceTransition(true, '正在保存...')
      const okToLeave = await this.ensureSavedBeforeWorkspaceChange()
      if (!okToLeave) {
        this.setWorkspaceTransition(false, '')
        return
      }

      try {
        await this.saveWorkspaceMeta()
      } catch {}

      this.setWorkspaceTransition(true, '正在切换工作空间...')
      const prev = this.watchedWorkspaceId
      if (prev && prev !== id) {
        await window.electronAPI.fs.watchStop(prev)
      }
      this.dirEntries = {}
      this.dirLoadStates = {}
      this.dirLoadErrors = {}
      this.dirLoadRequestIds = {}
      this.undoStack = []
      this.redoStack = []
      this.activeWorkspaceId = null // clear ID during transition to block watchers/snapshots from saving incorrectly
      await this.switchWorkspaceInternal(id)
      this.setWorkspaceTransition(false, '')
    },

    async switchWorkspaceInternal(id: string) {
      this.aiAssistantLoadStatus = 'loading'
      this.activeWorkspaceId = id
      this.resetActiveFileState()
      const activeResult = await window.electronAPI.workspace.setActive(id)
      if (!activeResult.success) {
        this.activeWorkspaceId = null
        this.setError(activeResult.error || 'Failed to set active workspace')
        return
      }
      await this.loadWorkspaceMeta(id)
      await this.reconcileTrashedCreationTimes(id)

      this.attachFsEvents()
      window.electronAPI.fs.watchStart(id).then(() => {
        if (this.activeWorkspaceId === id) this.watchedWorkspaceId = id
      }).catch(() => {})

      this.loadDir(id, '').then(() => {
        if (this.activeWorkspaceId === id) {
          this.loadRestoredDirsInBackground(id).catch(() => {})
        }
      }).catch(() => {})
    },

    async loadWorkspaceMeta(id: string) {
      this.aiAssistantLoadStatus = 'loading'
      this.activeAgentReferencePreview = null
      this.previewTabId = ''
      const metaResult = await window.electronAPI.workspaceMeta.get(id)
      this.visualTabSlots = []
      if (!metaResult.success || !metaResult.data) {
        this.expandedDirs = []
        this.selectedPaths = []
        this.noteOrder = {}
        this.tabs = []
        this.activeTabId = ''
        this.activeSystemPage = null
        this.openedTextFileContents = {}
        this.sidebarLayout = createSidebarLayout()
        this.fileSortMode = 'name'
        this.fileCreationTimes = {}
        this.trashedFileCreationTimes = {}
        this.resetAiAssistantState()
        this.fileSessions = {}
        this.outlineExpandedHeadingIds = {}
        this.loadAiAssistantState(id).catch(() => {})
        return
      }
      this.expandedDirs = Array.isArray(metaResult.data.expandedDirs) ? metaResult.data.expandedDirs : []
      this.selectedPaths = Array.isArray(metaResult.data.selectedPaths) ? metaResult.data.selectedPaths.map(normalizeDir) : []
      this.noteOrder = metaResult.data.noteOrder || {}
      const legacyOpenedFiles = Array.isArray(metaResult.data.openedFiles) ? metaResult.data.openedFiles.map(normalizeDir) : []
      const restoredTabs = normalizeWorkspaceTabs(metaResult.data.tabs)
        .filter(tab => tab.kind !== 'system' || tab.page !== 'agent-reference-preview')
      this.tabs = restoredTabs.length > 0 ? restoredTabs : createTabsFromOpenedFiles(legacyOpenedFiles)

      const activeTabIdFromMeta = typeof metaResult.data.activeTabId === 'string' ? metaResult.data.activeTabId : ''
      const activeFileTabId = metaResult.data.activeFile ? getFileTabId(metaResult.data.activeFile) : ''
      this.activeTabId = this.tabs.some((tab) => tab.id === activeTabIdFromMeta)
        ? activeTabIdFromMeta
        : this.tabs.some((tab) => tab.id === activeFileTabId)
          ? activeFileTabId
          : this.tabs[this.tabs.length - 1]?.id || ''
      this.syncLegacyTabState()

      this.fileSessions = metaResult.data.fileSessions || {}
      this.outlineExpandedHeadingIds = metaResult.data.outlineExpansionStateVersion === 1
        ? metaResult.data.outlineExpandedHeadingIds || {}
        : {}
      this.openedTextFileContents = {}
      this.sidebarLayout = restoreSidebarLayout(metaResult.data)
      this.fileSortMode = metaResult.data.fileSortMode === 'created-asc' || metaResult.data.fileSortMode === 'created-desc'
        ? metaResult.data.fileSortMode
        : 'name'
      this.fileCreationTimes = normalizeFileCreationTimes(metaResult.data.fileCreationTimes)
      this.trashedFileCreationTimes = normalizeTrashedFileCreationTimes(metaResult.data.trashedFileCreationTimes)
      
      // Restore active tab
      if (this.activeTabId) {
        this.activateTab(this.activeTabId)
      }
      this.resetAiAssistantState()
      this.loadAiAssistantState(id).catch(() => {})
    },

    async loadAiAssistantState(id: string) {
      const requestId = ++this.aiAssistantLoadRequestId
      this.aiAssistantLoadStatus = 'loading'
      try {
        const aiResult = await window.electronAPI.workspaceAi.get(id)
        if (this.activeWorkspaceId !== id || this.aiAssistantLoadRequestId !== requestId) return
        if (!aiResult.success || !aiResult.data) {
          this.aiAssistantLoadStatus = 'error'
          this.setError(aiResult.error || '加载 AI 会话失败，请重新打开工作空间后重试')
          return
        }
        this.aiAssistant = normalizeAiAssistantState(aiResult.data)
        this.aiAssistantLoadStatus = 'ready'
        const { useAiAssistantStore } = await import('./ai-assistant')
        if (this.activeWorkspaceId !== id || this.aiAssistantLoadRequestId !== requestId) return
        await useAiAssistantStore().hydrateAgentHistory(id, this.aiAssistant.conversations)
      } catch {
        if (this.activeWorkspaceId !== id || this.aiAssistantLoadRequestId !== requestId) return
        this.aiAssistantLoadStatus = 'error'
        this.setError('加载 AI 会话失败，请重新打开工作空间后重试')
      }
    },

    async saveWorkspaceMeta() {
      // Trigger snapshot save synchronously before writing to disk
      if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
        window.dispatchEvent(new CustomEvent('request-save-snapshot'))
      }

      const id = this.activeWorkspaceId
      if (!id) return

      const { cleanedSessions, meta } = buildWorkspaceMetaPayload({
        expandedDirs: this.expandedDirs,
        selectedPaths: this.selectedPaths,
        noteOrder: this.noteOrder,
        tabs: this.tabs,
        previewTabId: this.previewTabId,
        activeTabId: this.activeTabId,
        activeSidebarPanel: this.activeSidebarPanel,
        fileSidebarOpen: this.fileSidebarOpen,
        activeAuxiliaryPanel: this.activeAuxiliaryPanel,
        sidebarLayout: this.sidebarLayout,
        activeFileRelativePath: this.activeFileRelativePath,
        fileSessions: this.fileSessions,
        outlineExpandedHeadingIds: this.outlineExpandedHeadingIds,
        fileSortMode: this.fileSortMode,
        fileCreationTimes: this.fileCreationTimes,
        trashedFileCreationTimes: this.trashedFileCreationTimes,
      })
      this.fileSessions = cleanedSessions
      await window.electronAPI.workspaceMeta.set(id, meta)
    },

    setFileSortMode(mode: 'name' | 'created-asc' | 'created-desc') {
      this.fileSortMode = mode
      this.saveWorkspaceMeta().catch(() => {})
    },

    async reconcileTrashedCreationTimes(workspaceId: string) {
      const result = await window.electronAPI.fs.listTrash(workspaceId)
      if (this.activeWorkspaceId !== workspaceId || !result.success || !result.data) return
      const reconciled = reconcileTrashedFileCreationTimes(
        this.trashedFileCreationTimes,
        result.data.map((item) => item.trashRelativePath),
      )
      if (!reconciled.changed) return
      this.trashedFileCreationTimes = reconciled.trashedCreationTimes
      await this.saveWorkspaceMeta()
    },

    saveFileSession(relPath: string, session: Partial<EditorSession>, skipSaveMeta = false) {
      if (!relPath) return
      // Prevent saving session if there is no active workspace yet or we are transitioning
      if (!this.activeWorkspaceId || this.isWorkspaceTransitioning) return

      const existing = this.fileSessions[relPath] || { updatedAt: Date.now() }
      this.fileSessions[relPath] = {
        ...existing,
        ...session,
        updatedAt: Date.now()
      }
      // Trigger a debounced or unawaited save to ensure it is persisted immediately
      if (!skipSaveMeta) {
        this.saveWorkspaceMeta().catch(() => {})
      }
    },

    async reorderWorkspaces(nextOrder: string[]) {
      this.workspaces = nextOrder.map((id) => this.workspaces.find((w) => w.id === id)).filter(Boolean) as Workspace[]
      await window.electronAPI.workspace.reorder(nextOrder)
    },

    async renameWorkspace(id: string) {
      const ws = this.workspaces.find((w) => w.id === id)
      if (!ws) return
      const name = ((await this.requestTextInput('重命名工作空间', ws.name)) ?? '').trim()
      if (!name) return
      const r = await window.electronAPI.workspace.rename(id, name)
      if (!r.success) this.setError(r.error || 'Failed to rename workspace')
      await this.refreshWorkspaces()
    },

    async removeWorkspace(id: string, skipConfirm = false) {
      const ws = this.workspaces.find((w) => w.id === id)
      if (!ws) return
      if (!skipConfirm) {
        const ok = await this.requestConfirmation({
          title: '移除工作空间？',
          message: `从列表移除工作空间：${ws.name}？`,
          confirmText: '移除',
          danger: true,
        })
        if (!ok) return
      }
      const r = await window.electronAPI.workspace.remove(id)
      if (!r.success) this.setError(r.error || 'Failed to remove workspace')
      await this.refreshWorkspaces()
      if (this.activeWorkspaceId) await this.switchWorkspace(this.activeWorkspaceId)
    },

    async loadDir(workspaceId: string, dirRelativePath: string) {
      const dir = normalizeDir(dirRelativePath)
      const requestId = ++this.nextDirLoadRequestId
      this.dirLoadRequestIds[dir] = requestId
      this.dirLoadStates[dir] = 'loading'
      this.dirLoadErrors[dir] = ''
      const r = await window.electronAPI.fs.listDir(workspaceId, dir || '.')
      if (this.activeWorkspaceId !== workspaceId || this.dirLoadRequestIds[dir] !== requestId) return
      if (!r.success || !r.data) {
        if (isMissingDirectoryResult(r)) {
          if (dir === '') {
            this.dirLoadStates[dir] = 'error'
            this.dirLoadErrors[dir] = r.error || '工作空间目录不存在'
            return
          }
          this.expandedDirs = this.expandedDirs.filter((p) => p !== dir)
          this.selectedPaths = this.selectedPaths.filter((p) => p !== dir && !p.startsWith(dir + '/'))
          if (this.activeFileRelativePath && this.activeFileRelativePath.startsWith(dir + '/')) {
            this.resetActiveFileState()
          }
          delete this.dirEntries[dir]
          delete this.dirLoadStates[dir]
          delete this.dirLoadErrors[dir]
          await this.saveWorkspaceMeta()
        } else {
          this.dirLoadStates[dir] = 'error'
          this.dirLoadErrors[dir] = r.error || 'Failed to list directory'
          this.setError(r.error || 'Failed to list directory')
        }
        return
      }
      const creationTimeResult = applyPersistentCreationTimes(r.data, this.fileCreationTimes)
      this.fileCreationTimes = creationTimeResult.creationTimes
      this.dirEntries[dir] = creationTimeResult.entries
      this.dirLoadStates[dir] = 'loaded'
      this.dirLoadErrors[dir] = ''
      if (creationTimeResult.changed) this.saveWorkspaceMeta().catch(() => {})
      window.electronAPI.fs.watchAdd?.(workspaceId, [dir || '.']).catch(() => {})
    },

    async loadRestoredDirsInBackground(workspaceId: string) {
      const wsId = workspaceId
      const dirs = new Set<string>()

      for (const p of this.selectedPaths) {
        const d = normalizeDir(pathDir(p))
        if (d) dirs.add(d)
      }

      for (const p of this.expandedDirs) {
        const d = normalizeDir(p)
        if (d) dirs.add(d)
      }

      const sorted = Array.from(dirs).sort((a, b) => a.split('/').length - b.split('/').length)

      for (const d of sorted) {
        if (this.activeWorkspaceId !== wsId) return
        const key = d
        if (this.dirEntries[key]) continue
        await this.loadDir(wsId, d)
        await new Promise<void>((resolve) => setTimeout(resolve, 0))
      }
    },

    async selectDir(dirRelativePath: string) {
      const ws = this.activeWorkspaceId
      if (!ws) return
      this.selectPath(dirRelativePath, false, false)
      await this.loadDir(ws, normalizeDir(dirRelativePath))
      await this.saveWorkspaceMeta()
    },

    async collapseAllDirs() {
      this.expandedDirs = []
      await this.saveWorkspaceMeta()
    },

    async collapseDir(dirRelativePath: string) {
      const dir = normalizeDir(dirRelativePath)
      if (!dir) return this.collapseAllDirs()
      this.expandedDirs = this.expandedDirs.filter((path) => {
        const expandedDir = normalizeDir(path)
        return expandedDir !== dir && !expandedDir.startsWith(dir + '/')
      })
      await this.saveWorkspaceMeta()
    },

    async toggleDirExpanded(dirRelativePath: string) {
      const dir = normalizeDir(dirRelativePath)
      const set = new Set(this.expandedDirs.map(normalizeDir))
      if (set.has(dir)) set.delete(dir)
      else set.add(dir)
      this.expandedDirs = Array.from(set)
      const ws = this.activeWorkspaceId
      if (ws) await this.loadDir(ws, dir)
      await this.saveWorkspaceMeta()
    },

    setActiveFileRelative(relativePath: string) {
      this.openFileTab(relativePath)
    },

    activateFileTab(relativePath: string) {
      const rel = normalizeDir(relativePath)
      if (!rel) {
        this.resetActiveFileState()
        return
      }

      const ws = this.activeWorkspace
      if (!ws) return
      this.activeSystemPage = null
      this.selectedPaths = [rel]
      this.activeFileRelativePath = rel
      this.activeFilePath = this.resolveAbsolutePath(rel)

      this.loadTextFileContent(rel).catch(() => {})
    },

    activateSystemTab(page: SystemPageId) {
      this.activeSystemPage = page
    },

    cancelDraftRecoveryTimer(relativePath: string) {
      const workspaceId = this.activeWorkspaceId
      const rel = normalizeDir(relativePath)
      if (!workspaceId || !rel) return
      const key = draftRecoveryKey(workspaceId, rel)
      const timer = draftRecoveryTimers.get(key)
      if (timer) clearTimeout(timer)
      draftRecoveryTimers.delete(key)
    },

    async persistDraftRecoveryNow(relativePath: string) {
      const workspaceId = this.activeWorkspaceId
      const rel = normalizeDir(relativePath)
      const state = this.openedTextFileContents[rel]
      if (!workspaceId || !rel || !state || state.isPartial || state.content === state.loadedContent) return
      this.cancelDraftRecoveryTimer(rel)
      const revision = state.recoveryRevision || createDraftRecoveryRevision()
      state.recoveryRevision = revision
      const recoveryApi = window.electronAPI.draftRecovery
      if (!recoveryApi) return revision
      if (state.viewport?.recoveryBlocked) return
      try {
        const result = await recoveryApi.save({
          workspaceId,
          relativePath: rel,
          draftContent: state.viewport ? JSON.stringify({ viewport: 1, ...state.viewport, original: state.loadedContent, edited: state.content }) : state.content,
          baseContent: state.viewport ? `viewport:${state.viewport.revision}` : state.loadedContent,
          revision,
        })
        if (!result.success && this.activeWorkspaceId === workspaceId) {
          state.saveError = result.error || '恢复草稿保存失败'
        }
      } catch (error) {
        if (this.activeWorkspaceId === workspaceId) {
          state.saveError = `恢复草稿保存失败: ${error instanceof Error ? error.message : String(error)}`
        }
      }
      return revision
    },

    scheduleDraftRecovery(relativePath: string) {
      const workspaceId = this.activeWorkspaceId
      const rel = normalizeDir(relativePath)
      const state = this.openedTextFileContents[rel]
      if (!workspaceId || !rel || !state || state.isPartial) return
      this.cancelDraftRecoveryTimer(rel)
      if (state.content === state.loadedContent) {
        const recoveryRevision = state.recoveryRevision
        state.recoveryRevision = undefined
        state.recoveryConflict = false
        if (recoveryRevision) {
          window.electronAPI.draftRecovery?.remove(workspaceId, rel, recoveryRevision).catch(() => {})
        }
        return
      }
      state.recoveryRevision = createDraftRecoveryRevision()
      const draftContent = state.content
      const baseContent = state.loadedContent
      const revision = state.recoveryRevision
      const key = draftRecoveryKey(workspaceId, rel)
      const timer = setTimeout(() => {
        draftRecoveryTimers.delete(key)
        if (state.viewport) { void this.persistDraftRecoveryNow(rel); return }
        window.electronAPI.draftRecovery?.save({
          workspaceId,
          relativePath: rel,
          draftContent,
          baseContent,
          revision,
        }).then((result) => {
          if (!result.success && this.activeWorkspaceId === workspaceId) {
            const current = this.openedTextFileContents[rel]
            if (current?.recoveryRevision === revision) current.saveError = result.error || '恢复草稿保存失败'
          }
        }).catch(() => {})
      }, DRAFT_RECOVERY_DEBOUNCE_MS)
      draftRecoveryTimers.set(key, timer)
    },

    async restoreDraftRecovery(relativePath: string, diskContent: string) {
      const workspaceId = this.activeWorkspaceId
      const rel = normalizeDir(relativePath)
      const recoveryApi = window.electronAPI.draftRecovery
      if (!workspaceId || !rel || !recoveryApi) return
      const loadRequestId = this.openedTextFileContents[rel]?.loadRequestId
      const result = await recoveryApi.get(workspaceId, rel, diskContent)
      if (!result.success || !result.data || result.data.status === 'none') return
      if (this.activeWorkspaceId !== workspaceId) return
      const current = this.openedTextFileContents[rel]
      if (!current || current.loadRequestId !== loadRequestId || current.hasPendingEditorChanges || current.isPartial || current.content !== diskContent || current.loadedContent !== diskContent) return
      const conflict = result.data.status === 'conflict'
      this.openedTextFileContents[rel] = {
        ...current,
        content: result.data.draft.draftContent,
        loadedContent: diskContent,
        recoveryRevision: result.data.draft.revision,
        recoveryConflict: conflict,
        saveError: conflict ? '文件在 Looma 关闭期间被外部修改，已恢复未保存草稿；保存前请确认内容。' : '',
      }

      if (this.isFileDirty(rel)) this.retainTab(getFileTabId(rel))
      if (conflict) this.setError(this.openedTextFileContents[rel].saveError)
    },

    createTextFileEditorBinding(relativePath: string) {
      const rel = normalizeDir(relativePath)
      const workspaceId = this.activeWorkspaceId
      const requestId = this.openedTextFileContents[rel]?.loadRequestId
      // KeepAlive can emit blur/save after removal, even after this path is reopened.
      const isCurrent = (): boolean => this.activeWorkspaceId === workspaceId
        && Boolean(this.openedTextFileContents[rel])
        && this.openedTextFileContents[rel].loadRequestId === requestId
        && this.tabs.some((tab) => tab.id === getFileTabId(rel))
      return {
        key: JSON.stringify([workspaceId, rel, requestId]),
        events: {
          'update:content': (content: string): void => {
            if (isCurrent()) this.setActiveFileContent(content, rel)
          },
          'edit-pending': (): void => {
            if (isCurrent()) this.markTextFileEditPending(rel)
          },
          save: async (content: string, _relativePath?: string, explicit = false): Promise<void> => {
            if (!isCurrent()) return
            this.setActiveFileContent(content, rel)
            await this.saveActiveFileContent(content, rel, { automatic: !explicit })
          },
          'load-more': (): void => {
            if (isCurrent()) void this.loadNextTextFileChunk(rel)
          },
          'ensure-loaded': (): void => {
            if (isCurrent()) void this.ensureTextFileFullyLoaded(rel)
          },
        },
      }
    },

    setActiveFileContent(content: string, relativePath?: string) {
      const rel = normalizeDir(relativePath ?? this.activeFileRelativePath)
      if (!rel) return
      const existing = this.openedTextFileContents[rel]
      if (existing?.isPartial) return
      if (existing?.viewport?.recoveryBlocked) return
      if (existing?.content !== content) this.retainTab(getFileTabId(rel))
      this.openedTextFileContents[rel] = {
        ...(existing || {
          isPartial: false,
          isLoading: false,
          isLoadingMore: false,
          nextOffset: 0,
          totalBytes: 0,
          loadRequestId: 0,
          useChunkedPreview: false,
        }),
        content,
        loadedContent: existing?.loadedContent ?? '',
        isSaving: existing?.isSaving ?? false,
        saveError: existing?.saveError ?? '',
        hasPendingEditorChanges: false,
        editRevision: (existing?.editRevision ?? 0) + (existing?.content !== content ? 1 : 0),
        saveConfirmationDismissed: existing?.content === content ? existing?.saveConfirmationDismissed : false,
      }
      this.scheduleDraftRecovery(rel)
    },

    markTextFileEditPending(relativePath?: string) {
      const rel = normalizeDir(relativePath ?? this.activeFileRelativePath)
      const state = this.openedTextFileContents[rel]
      if (!state || state.isPartial) return
      state.hasPendingEditorChanges = true
      state.editRevision = (state.editRevision ?? 0) + 1
      state.saveConfirmationDismissed = false
      this.retainTab(getFileTabId(rel))
    },

    async loadActiveFileContent() {
      await this.loadTextFileContent(this.activeFileRelativePath)
    },

    async loadTextFileContent(relativePath: string) {
      const rel = normalizeDir(relativePath)
      const workspaceId = this.activeWorkspaceId
      const absPath = this.resolveAbsolutePath(rel)
      const existing = this.openedTextFileContents[rel]
      if (existing?.isLoading || existing?.isPartial) {
        return { success: true as const }
      }
      if (existing && existing.content !== existing.loadedContent) {
        return { success: true as const }
      }
      if (existing && !existing.saveError) {
        return { success: true as const }
      }
      if (!absPath || !isSupportedPath(absPath) || !isEditableTextPath(absPath)) {
        return { success: true as const }
      }

      const loadRequestId = ++this.nextTextFileLoadRequestId
      this.openedTextFileContents[rel] = {
        content: '',
        loadedContent: '',
        isSaving: false,
        saveError: '',
        isPartial: true,
        isLoading: true,
        isLoadingMore: false,
        nextOffset: 0,
        totalBytes: 0,
        loadRequestId,
        useChunkedPreview: false,
      }

      if (!isWorkspaceMarkdownPath(absPath)) {
        const r = await window.electronAPI.file.readMarkdown(absPath)
        if (!workspaceId || this.activeWorkspaceId !== workspaceId || this.resolveAbsolutePath(rel) !== absPath) return { success: true as const }
        if (this.openedTextFileContents[rel]?.loadRequestId !== loadRequestId) return { success: true as const }
        if (!r.success || r.data === undefined) {
          const error = r.error || '无法读取文件。'
          Object.assign(this.openedTextFileContents[rel], { isLoading: false, isPartial: false, saveError: error, loadError: error })
          this.setError(r.error || 'Failed to load file')
          return r
        }
        this.openedTextFileContents[rel] = {
          content: r.data,
          loadedContent: r.data,
          isSaving: false,
          saveError: '',
          isPartial: false,
          isLoading: false,
          isLoadingMore: false,
          nextOffset: new Blob([r.data]).size,
          totalBytes: new Blob([r.data]).size,
          loadRequestId,
          useChunkedPreview: false,
        }

        await this.restoreDraftRecovery(rel, r.data)
        return r
      }

      const fileApi = window.electronAPI.file
      if (fileApi.getFileStats) {
        const info = await fileApi.getFileStats(absPath).catch(() => undefined)
        if (this.activeWorkspaceId !== workspaceId || this.openedTextFileContents[rel]?.loadRequestId !== loadRequestId) return { success: true as const }
        if (info?.success && info.data && info.data.size >= VIEWPORT_NOTE_BYTES) {
          const anchor = this.fileSessions[rel]?.markdownViewportByte ?? 0
          return this.openTextViewport(rel, Math.max(0, anchor - NOTE_VIEWPORT_BYTES / 4), anchor)
        }
      }
      const r = await fileApi.readTextChunk(absPath, 0, NOTE_INITIAL_CHUNK_BYTES)
      if (!workspaceId || this.activeWorkspaceId !== workspaceId || this.resolveAbsolutePath(rel) !== absPath) return
      if (this.openedTextFileContents[rel]?.loadRequestId !== loadRequestId) return { success: true as const }
      if (!r.success || r.data === undefined) {
        this.setError(r.error || 'Failed to load file')
        const failedState = this.openedTextFileContents[rel]
        if (failedState) {
          failedState.isLoading = false
          failedState.isPartial = false
          failedState.saveError = r.error || 'Failed to load file'
          failedState.loadError = failedState.saveError
        }
        return r
      }
      if (r.data.totalBytes >= VIEWPORT_NOTE_BYTES) {
        return this.openTextViewport(rel, this.fileSessions[rel]?.markdownViewportByte ?? 0)
      }
      const isPartial = !r.data.done
      this.openedTextFileContents[rel] = {
        content: r.data.content,
        loadedContent: isPartial ? '' : r.data.content,
        isSaving: false,
        saveError: '',
        isPartial,
        isLoading: false,
        isLoadingMore: false,
        nextOffset: r.data.nextOffset,
        totalBytes: r.data.totalBytes,
        loadRequestId,
        useChunkedPreview: r.data.totalBytes >= LARGE_NOTE_BYTES,
      }

      if (!isPartial) await this.restoreDraftRecovery(rel, r.data.content)
      return r
    },

    async openTextViewport(rel: string, offset: number, anchor = offset, refresh = false): Promise<Result<void>> {
      const state = this.openedTextFileContents[rel]
      const workspaceId = this.activeWorkspaceId
      const file = this.resolveAbsolutePath(rel)
      if (!state || !file || !workspaceId) return { success: false, error: '笔记已关闭。' }
      const requestId = state.loadRequestId
      const initial = !state.viewport
      const current = () => this.activeWorkspaceId === workspaceId && this.openedTextFileContents[rel]?.loadRequestId === requestId
      state.isLoadingMore = true
      try {
        const api = window.electronAPI
        const read = (at: number, revision?: string) => api.file.readTextWindow(file, at, NOTE_VIEWPORT_BYTES, revision)
        const target = Number.isSafeInteger(offset) && offset >= 0 ? offset : 0
        let result = await read(target, refresh ? undefined : state.viewport?.revision)
        if (result.success && result.data?.done && !result.data.content && result.data.totalBytes && target > 0) {
          result = await read(Math.max(0, result.data.totalBytes - NOTE_VIEWPORT_BYTES), result.data.revision)
        }
        if (!result.success || !result.data) throw new Error(result.error || '无法读取大文件片段。')
        let data = result.data
        let edited = data.content
        let recoveryBlocked = false
        let recoveryRevision: string | undefined
        let saveError = ''
        if (initial && api.draftRecovery) {
          const lookup = await api.draftRecovery.get(workspaceId, rel, `viewport:${data.revision}`)
          if (!lookup.success) throw new Error(lookup.error || '无法检查恢复草稿。')
          if (lookup.data && lookup.data.status !== 'none') {
            const draft = lookup.data.draft
            let saved: { viewport?: number; offset: number; end: number; revision: string; original: string; edited: string } | undefined
            if (draft.draftContent.length <= 5 * 1024 * 1024) {
              try { saved = JSON.parse(draft.draftContent) } catch { /* legacy draft */ }
            }
            recoveryRevision = draft.revision
            if (saved?.viewport === 1 && Number.isSafeInteger(saved.offset) && saved.offset >= 0
              && Number.isSafeInteger(saved.end) && saved.end >= saved.offset && typeof saved.revision === 'string'
              && typeof saved.original === 'string' && typeof saved.edited === 'string') {
              const restored = await read(saved.offset, data.revision)
              if (restored.success && restored.data && saved.revision === data.revision
                && restored.data.offset === saved.offset && restored.data.content.startsWith(saved.original)) {
                data = { ...restored.data, content: saved.original, nextOffset: saved.end }
                edited = saved.edited
                anchor = saved.offset
              } else {
                data = { ...data, content: saved.original, offset: saved.offset, nextOffset: saved.end, revision: saved.revision }
                edited = saved.edited
                anchor = saved.offset
                recoveryBlocked = true
                saveError = '磁盘文件已变化；已显示恢复草稿供复制，不会覆盖原文件。'
              }
            } else {
              recoveryBlocked = true
              saveError = '此笔记有旧版恢复草稿，草稿已保留，大文件模式不会覆盖它。'
            }
          }
        }
        if (!current() || this.isFileDirty(rel)) return { success: false, error: '笔记已修改或关闭，未切换片段。' }
        if (refresh && state.viewport?.revision === data.revision) return { success: true }
        this.openedTextFileContents[rel] = {
          content: edited, loadedContent: data.content, isSaving: false, saveError, isPartial: false,
          isLoading: false, isLoadingMore: false, totalBytes: data.totalBytes, useChunkedPreview: true,
          loadRequestId: ++this.nextTextFileLoadRequestId, recoveryRevision,
          viewport: { offset: data.offset, end: data.nextOffset, revision: data.revision, anchor, recoveryBlocked },
        }
        if (edited !== data.content) this.retainTab(getFileTabId(rel))
        return { success: true }
      } catch (error) {
        const message = error instanceof Error ? error.message : '无法读取大文件片段。'
        if (current()) {
          const latest = this.openedTextFileContents[rel]
          latest.saveError = message
          latest.isLoading = false
          if (initial) { latest.loadError = message; latest.isPartial = false }
        }
        return { success: false, error: message }
      } finally {
        if (current()) this.openedTextFileContents[rel].isLoadingMore = false
      }
    },

    async moveTextViewport(relativePath: string, offset: number, anchor = offset): Promise<Result<void>> {
      const rel = normalizeDir(relativePath)
      const state = this.openedTextFileContents[rel]
      if (!state?.viewport || state.isSaving || state.isLoadingMore || state.viewport.recoveryBlocked) return { success: false }
      if (this.isFileDirty(rel)) {
        const result = await this.saveTextViewport(rel)
        if (!result.success || this.isFileDirty(rel) || this.openedTextFileContents[rel]?.loadRequestId !== state.loadRequestId) return { success: false, error: result.error }
        const delta = (this.openedTextFileContents[rel].totalBytes ?? 0) - (state.totalBytes ?? 0)
        // Offsets beyond the previous window move with the changed bytes.
        if (offset >= state.viewport.end) offset += delta
        if (anchor >= state.viewport.end) anchor += delta
      }
      return this.openTextViewport(rel, offset, anchor)
    },

    async saveTextViewport(rel: string): Promise<Result<void>> {
      const state = this.openedTextFileContents[rel]
      const file = this.resolveAbsolutePath(rel)
      const workspaceId = this.activeWorkspaceId
      const viewport = state?.viewport
      if (!file || !workspaceId || !viewport || state.isSaving || state.isLoadingMore || viewport.recoveryBlocked || state.hasPendingEditorChanges) return { success: false, error: '当前片段不能保存。' }
      const edited = state.content
      const patch = getViewportMarkdownEdit(state.loadedContent, edited, viewport.offset)
      if (!patch) return { success: true }
      const current = () => this.activeWorkspaceId === workspaceId && this.openedTextFileContents[rel]?.loadRequestId === state.loadRequestId
        ? this.openedTextFileContents[rel] : undefined
      state.isSaving = true
      try {
        const dropRevision = await this.persistDraftRecoveryNow(rel)
        if (!current()) return { success: false, error: '笔记已关闭。' }
        const result = await window.electronAPI.file.writeTextPatches(file, viewport.revision, [patch])
        if (!result.success || !result.data) throw new Error(result.error || '无法保存当前片段。')
        const latest = current()
        if (latest) {
          latest.loadedContent = edited
          latest.viewport = { ...viewport, revision: result.data.revision, end: viewport.offset + new TextEncoder().encode(edited).length }
          latest.totalBytes = result.data.totalBytes
          latest.saveError = ''
          if (latest.content !== edited) this.scheduleDraftRecovery(rel)
          else if (latest.recoveryRevision === dropRevision) latest.recoveryRevision = undefined
        }
        if (dropRevision) await window.electronAPI.draftRecovery?.remove(workspaceId, rel, dropRevision).catch(() => {})
        return { success: true }
      } catch (error) {
        const message = error instanceof Error ? error.message : '无法保存当前片段。'
        const latest = current()
        if (latest) latest.saveError = message
        return { success: false, error: message }
      } finally {
        const latest = current()
        if (latest) latest.isSaving = false
      }
    },

    async loadNextTextFileChunk(relativePath: string) {
      const rel = normalizeDir(relativePath)
      const state = this.openedTextFileContents[rel]
      const workspaceId = this.activeWorkspaceId
      const absPath = this.resolveAbsolutePath(rel)
      if (!state || state.viewport || !state.isPartial || state.isLoading || state.isLoadingMore || !workspaceId || !absPath) {
        return { success: true as const }
      }

      const requestId = state.loadRequestId
      const offset = state.nextOffset
      state.isLoadingMore = true
      const result = await window.electronAPI.file.readTextChunk(absPath, offset, NOTE_NEXT_CHUNK_BYTES).catch((error: unknown) => {
        console.error('加载剩余笔记内容失败', error)
        return { success: false as const, error: '加载剩余笔记内容失败，请重试。' }
      })
      const current = this.openedTextFileContents[rel]
      if (!current || current.loadRequestId !== requestId || this.activeWorkspaceId !== workspaceId || this.resolveAbsolutePath(rel) !== absPath) {
        return { success: true as const }
      }
      current.isLoadingMore = false
      if (!result.success || !result.data) {
        current.saveError = result.error || 'Failed to load more content'
        this.setError(current.saveError)
        return result
      }
      if (result.data.offset !== offset || result.data.nextOffset <= offset) {
        current.saveError = '分块读取未能继续，请重新打开文件。'
        return { success: false as const, error: current.saveError }
      }

      current.content += result.data.content
      current.nextOffset = result.data.nextOffset
      current.totalBytes = result.data.totalBytes
      current.isPartial = !result.data.done
      if (result.data.done) {
        current.loadedContent = current.content
        await this.restoreDraftRecovery(rel, current.content)
      }

      return result
    },

    async ensureTextFileFullyLoaded(relativePath: string, options: { shouldContinue?: () => boolean } = {}) {
      const rel = normalizeDir(relativePath)
      const workspaceId = this.activeWorkspaceId
      let state = this.openedTextFileContents[rel]
      if (!state) {
        const initial = await this.loadTextFileContent(rel)
        if (initial && !initial.success) return initial
        state = this.openedTextFileContents[rel]
      }

      if (state?.viewport) return { success: false as const, error: '大文件按需加载，不提供全文正文。' }
      const requestId = state?.loadRequestId
      const canContinue = () => options.shouldContinue?.() !== false
        && this.activeWorkspaceId === workspaceId
        && this.openedTextFileContents[rel]?.loadRequestId === requestId
      const stopped = () => ({ success: false as const, error: '笔记已切换或关闭，已停止后台加载。' })
      while (state?.isPartial) {
        if (!canContinue()) return stopped()
        if (state.isLoading || state.isLoadingMore) {
          await new Promise<void>((resolve) => setTimeout(resolve, 16))
        } else {
          const result = await this.loadNextTextFileChunk(rel)
          if (!result.success) return result
        }
        state = this.openedTextFileContents[rel]
      }
      if (!canContinue()) return stopped()
      if (state?.saveError && !state.content && !state.loadedContent) {
        return { success: false as const, error: state.saveError }
      }
      return { success: true as const }
    },

    async refreshOpenTextFileContentFromDisk(relativePath: string) {
      const rel = normalizeDir(relativePath)
      const stateBeforeRead = this.openedTextFileContents[rel]
      if (!rel || !stateBeforeRead) return { success: true as const }
      if (stateBeforeRead.viewport) {
        if (stateBeforeRead.isSaving || stateBeforeRead.isLoadingMore || stateBeforeRead.isLoading || this.isFileDirty(rel) || stateBeforeRead.viewport.recoveryBlocked) return { success: true as const }
        return this.openTextViewport(rel, stateBeforeRead.viewport.offset, stateBeforeRead.viewport.anchor, true)
      }
      const workspaceId = this.activeWorkspaceId
      const absPath = this.resolveAbsolutePath(rel)
      if (!absPath || !isEditableTextPath(absPath)) return { success: true as const }
      const refreshRequestId = ++this.nextTextFileLoadRequestId
      const result = await window.electronAPI.file.readMarkdown(absPath)
      if (!result.success || result.data === undefined) return result
      const current = this.openedTextFileContents[rel]
      if (
        !workspaceId
        || this.activeWorkspaceId !== workspaceId
        || this.resolveAbsolutePath(rel) !== absPath
        || !current
      ) return { success: true as const }
      if (
        !current.isPartial
        && (current.hasPendingEditorChanges || current.content !== current.loadedContent)
      ) {
        if (result.data !== current.loadedContent) {
          const conflictMessage = '该笔记已在另一个窗口修改，当前未保存内容已保留，请先处理冲突。'
          current.saveError = conflictMessage
          current.recoveryConflict = true

          this.setError(conflictMessage)
        }
        return { success: true as const }
      }
      if (!current.isPartial && result.data === current.loadedContent) return result
      const totalBytes = new Blob([result.data]).size
      this.openedTextFileContents[rel] = {
        content: result.data,
        loadedContent: result.data,
        isSaving: false,
        saveError: '',
        isPartial: false,
        isLoading: false,
        isLoadingMore: false,
        nextOffset: totalBytes,
        totalBytes,
        loadRequestId: refreshRequestId,
        useChunkedPreview: isWorkspaceMarkdownPath(absPath) && totalBytes >= LARGE_NOTE_BYTES,
        hasPendingEditorChanges: false,
      }

      return result
    },

    async saveActiveFileContent(content?: string, relativePath?: string, options: { automatic?: boolean } = {}): Promise<Result<void>> {
      const rel = normalizeDir(relativePath ?? this.activeFileRelativePath)
      if (this.openedTextFileContents[rel]?.viewport) return this.saveTextViewport(rel)
      const workspaceId = this.activeWorkspaceId
      const requestId = this.openedTextFileContents[rel]?.loadRequestId
      const revision = this.openedTextFileContents[rel]?.editRevision
      const snapshotContent = this.openedTextFileContents[rel]?.content
      const key = JSON.stringify([workspaceId, rel, requestId])
      let saves = textFileSaves.get(this)
      if (!saves) { saves = new Map(); textFileSaves.set(this, saves) }
      const next = content ?? this.openedTextFileContents[rel]?.content
      const previous = saves.get(key)
      if (previous) {
        const canShare = !previous.automatic || options.automatic || !this.openedTextFileContents[rel]?.saveConfirmationDismissed
        if (previous.content === next && previous.revision === revision && canShare) return previous.promise
        await previous.promise
        if (this.activeWorkspaceId !== workspaceId
          || !this.openedTextFileContents[rel]
          || this.openedTextFileContents[rel].loadRequestId !== requestId
          || this.openedTextFileContents[rel].editRevision !== revision
          || this.openedTextFileContents[rel].content !== snapshotContent) {
          return { success: false, error: '笔记已更新或关闭，已取消旧版本保存。' }
        }
        return this.saveActiveFileContent(content, rel, options)
      }
      let resolve!: (result: Result<void>) => void
      const promise = new Promise<Result<void>>(done => { resolve = done })
      saves.set(key, { content: next, revision, automatic: Boolean(options.automatic), promise })
      const isCurrent = () => this.activeWorkspaceId === workspaceId
        && Boolean(this.openedTextFileContents[rel])
        && this.openedTextFileContents[rel].loadRequestId === requestId
      if (isCurrent()) this.openedTextFileContents[rel].isSaving = true
      const complete = async () => {
        try {
          if (isCurrent()) this.openedTextFileContents[rel].isSaving = false
          const refreshKey = workspaceId ? draftRecoveryKey(workspaceId, rel) : ''
          if (isCurrent() && refreshKey && pendingExternalTextRefreshes.delete(refreshKey)) {
            await this.refreshOpenTextFileContentFromDisk(rel)
          }
        } catch (error) {
          console.warn('保存后的磁盘刷新失败', error)
        } finally { saves.delete(key) }
      }
      void this.performTextFileSave(content, rel, options).then(
        async result => { await complete(); resolve(result) },
        async error => {
          const message = `保存失败：${error instanceof Error ? error.message : String(error)}`
          if (isCurrent()) this.openedTextFileContents[rel].saveError = message
          await complete()
          resolve({ success: false, error: message })
        },
      )
      return promise
    },

    async performTextFileSave(content?: string, relativePath?: string, options: { automatic?: boolean } = {}): Promise<Result<void>> {
      const rel = normalizeDir(relativePath ?? this.activeFileRelativePath)
      const absPath = this.resolveAbsolutePath(rel)
      const workspaceId = this.activeWorkspaceId
      if (!absPath) return { success: true as const }
      if (!isSupportedPath(absPath)) return { success: true as const }
      if (!isEditableTextPath(absPath)) return { success: true as const } // Don't save media files
      
      const currentState = this.openedTextFileContents[rel]
      const requestId = currentState?.loadRequestId
      const isCurrent = () => this.activeWorkspaceId === workspaceId
        && this.resolveAbsolutePath(rel) === absPath
        && Boolean(this.openedTextFileContents[rel])
        && this.openedTextFileContents[rel].loadRequestId === requestId
      const superseded = (): Result<void> => ({ success: false, error: '笔记已更新或关闭，已取消旧版本保存。' })
      const wasPartial = Boolean(currentState?.isPartial)
      if (wasPartial) {
        const loaded = await this.ensureTextFileFullyLoaded(rel)
        if (!loaded.success) return { success: false, error: loaded.error }
      }
      if (!isCurrent()) return superseded()
      const completeState = this.openedTextFileContents[rel]
      if (options.automatic && completeState.saveConfirmationDismissed) {
        return { success: false, error: '已暂停本次自动保存，请手动保存重试。' }
      }
      const snapshotContent = completeState.content
      const snapshotRevision = completeState.editRevision
      const isSnapshotCurrent = () => isCurrent()
        && this.openedTextFileContents[rel].content === snapshotContent
        && this.openedTextFileContents[rel].editRevision === snapshotRevision
        && !this.openedTextFileContents[rel].hasPendingEditorChanges
      if (!isSnapshotCurrent()) return superseded()
      const rawNext = wasPartial
        ? completeState?.content ?? ''
        : content ?? completeState?.content ?? (rel === this.activeFileRelativePath ? this.activeFileContent : '')
      const next = isWorkspaceMarkdownPath(absPath) ? normalizeMarkdownNoteLinks(rawNext) : rawNext
      let expectedContent = completeState?.loadedContent
      if (completeState?.recoveryConflict) {
        const disk = await window.electronAPI.file.readMarkdown(absPath)
        if (!isSnapshotCurrent()) return superseded()
        if (!disk.success || disk.data === undefined) return { success: false, error: disk.error || '无法读取磁盘文件，请重试。' }
        expectedContent = disk.data
        // A previous write may have succeeded before its acknowledgement was lost.
        if (disk.data !== next) {
          const confirmation = await showMessageDialog({
            type: 'warning',
            title: '检测到外部修改',
            message: `${pathBase(rel)} 的磁盘内容与当前编辑的保存基线不同。是否用当前未保存内容覆盖磁盘文件？`,
            buttons: ['覆盖磁盘文件', '取消'],
            dangerId: 0,
            defaultId: 1,
            cancelId: 1,
          })
          if (!isSnapshotCurrent()) return superseded()
          if (confirmation.response !== 0) {
            this.openedTextFileContents[rel].saveConfirmationDismissed = true
            return { success: false as const, error: '已取消覆盖外部修改的文件' }
          }
        }
      }
      const isClearingNonEmptyFile = next.length === 0 && Boolean(expectedContent?.length)
      if (isClearingNonEmptyFile) {
        const confirmation = await showMessageDialog({
          type: 'warning',
          title: '确认清空笔记',
          message: `${pathBase(rel)} 的内容将被清空，保存后文件会变为空白。是否继续？`,
          buttons: ['确认清空并保存', '取消'],
          dangerId: 0,
          defaultId: 1,
          cancelId: 1,
        })
        if (!isSnapshotCurrent()) return superseded()
        if (confirmation.response !== 0) {
          this.openedTextFileContents[rel].saveConfirmationDismissed = true
          return { success: false as const, error: '已取消清空笔记' }
        }
      }
      this.openedTextFileContents[rel] = {
        ...(completeState || currentState),
        content: next,
        loadedContent: completeState?.loadedContent ?? '',
        isSaving: true,
        saveError: '',
      }

      const savingRevision = await this.persistDraftRecoveryNow(rel)
      if (!isCurrent()) return superseded()
      const r = isClearingNonEmptyFile
        ? await window.electronAPI.file.writeMarkdown(
            absPath,
            next,
            expectedContent,
            { allowEmptyContent: true },
          )
        : await window.electronAPI.file.writeMarkdown(absPath, next, expectedContent)
      if (!isCurrent()) return superseded()
      const latestState = this.openedTextFileContents[rel]
      if (!r.success) {
        this.openedTextFileContents[rel] = {
          ...latestState,
          content: latestState?.content ?? next,
          loadedContent: latestState?.loadedContent ?? '',
          isSaving: true,
          saveError: r.error || '保存文件失败，请重试。',
          recoveryConflict: r.errorCode === 'FILE_CHANGED_ON_DISK' || latestState?.recoveryConflict,
        }

        return r
      }
      const latestContent = latestState?.content ?? next
      const stillDirty = latestContent !== next
      this.openedTextFileContents[rel] = {
        ...latestState,
        content: latestContent,
        loadedContent: next,
        isSaving: true,
        saveError: '',
        recoveryRevision: stillDirty ? latestState?.recoveryRevision : undefined,
        recoveryConflict: false,
        saveConfirmationDismissed: false,
      }

      if (workspaceId && savingRevision) {
        await window.electronAPI.draftRecovery?.remove(workspaceId, rel, savingRevision).catch(() => {})
      }
      if (stillDirty && isCurrent()) this.scheduleDraftRecovery(rel)
      return r
    },

    async ensureSavedBeforeWorkspaceChange(): Promise<boolean> {
      if (!this.hasUnsavedChanges) return true
      const r = await this.saveActiveFileContent()
      if (r.success) return true
      const ok = await this.requestConfirmation({
        title: '自动保存失败',
        message: `自动保存失败：${r.error || '未知错误'}\n\n是否强制切换并丢弃未保存变更？`,
        confirmText: '强制切换',
        cancelText: '取消切换',
        danger: true,
      })
      return ok
    },

    async completeMarkdownCreation(relativePath: string, targetDirRelativePath?: string) {
      const ws = this.activeWorkspaceId
      if (!ws) return
      const relative = normalizeDir(relativePath)
      const targetDir = normalizeDir(targetDirRelativePath ?? pathDir(relative))
      this.undoStack.unshift({ type: 'create', relativePath: relative })
      this.redoStack = []
      await this.refreshDirs(ws, [targetDir, this.getCurrentDir()])
      this.setActiveFileRelative(relative)
    },

    async createMarkdown(title?: string, dirRelativePath?: string) {
      const ws = this.activeWorkspaceId
      if (!ws) return
      const name = buildCreateMarkdownName((title ?? (await this.requestTextInput('新建文件', 'Untitled'))) ?? '')
      if (!name) return
      const currentDir = this.getCurrentDir()
      const targetDir = normalizeDir(dirRelativePath ?? currentDir) || '.'
      this.setBusy(true, '创建中...')
      const r = await window.electronAPI.fs.createFile(ws, targetDir, name)
      this.setBusy(false)
      if (!r.success || !r.data) {
        this.setError(r.error || 'Failed to create file')
        return
      }
      await this.completeMarkdownCreation(r.data, targetDir)
    },

    async createFolder(name?: string, dirRelativePath?: string) {
      const ws = this.activeWorkspaceId
      if (!ws) return
      const folderName = ((name ?? (await this.requestTextInput('新建文件夹', 'New Folder'))) ?? '').trim()
      if (!folderName) return
      const currentDir = this.getCurrentDir()
      const targetDir = normalizeDir(dirRelativePath ?? currentDir) || '.'
      this.setBusy(true, '创建中...')
      const r = await window.electronAPI.fs.createFolder(ws, targetDir, folderName)
      this.setBusy(false)
      if (!r.success || !r.data) {
        this.setError(r.error || 'Failed to create folder')
        return
      }
      this.undoStack.unshift({ type: 'create', relativePath: r.data })
      this.redoStack = []
      await this.loadDir(ws, normalizeDir(pathDir(r.data)))
      await this.loadDir(ws, currentDir)
    },

    async copyEntries(fromRelativePaths: string[], targetDirRelativePath: string) {
      const ws = this.activeWorkspaceId
      if (!ws || fromRelativePaths.length === 0) return
      
      this.setBusy(true, '复制中...')
      
      const r = await window.electronAPI.fs.copyEntries(ws, fromRelativePaths.map(normalizeDir), normalizeDir(targetDirRelativePath) || '.')
      this.setBusy(false)
      
      if (!r.success) {
        this.setError(r.error || '复制失败')
        return
      }
      
      if (r.data && r.data.copied.length > 0) {
        await this.refreshDirs(ws, [this.getCurrentDir(), targetDirRelativePath])
        this.undoStack.unshift({
          type: 'copy',
          items: r.data.copied.map((c) => ({ to: c.relativePath, sourceName: c.name, isDirectory: c.isDirectory }))
        })
        this.redoStack = []
      }
    },

    async deleteEntries(relativePaths: string[]) {
      const ws = this.activeWorkspaceId
      if (!ws || relativePaths.length === 0 || this.isBusy) return
      if (this.confirmationDialogOpen) return
      const paths = [...relativePaths]
      const confirmed = await this.requestConfirmation({
        title: '确认删除？',
        message: paths.length === 1
          ? `确定将“${paths[0]}”移入回收站吗？\n删除文件夹会同时移入其中的所有内容。`
          : `确定将选中的 ${paths.length} 个项目移入回收站吗？\n删除文件夹会同时移入其中的所有内容。`,
        confirmText: '删除',
        danger: true,
      })
      if (!confirmed || this.activeWorkspaceId !== ws || this.isBusy) return
      this.setBusy(true, '删除中...')
      
      const items: { trashRelativePath: string; restoreTo: string }[] = []
      const missingPaths: string[] = []
      for (const p of paths) {
        const r = await window.electronAPI.fs.delete(ws, normalizeDir(p))
        if (r.success && r.data) {
          items.push({ trashRelativePath: r.data.trashRelativePath, restoreTo: normalizeDir(p) })
        } else if (isMissingDirectoryResult(r)) {
          missingPaths.push(normalizeDir(p))
        } else {
          this.setError(r.error || '删除失败')
        }
      }
      this.setBusy(false)

      if (missingPaths.length > 0) {
        await this.applyHistoryEffects({ removedPaths: missingPaths })
        await this.refreshDirs(ws, missingPaths.map(pathDir))
      }
      
      if (items.length > 0) {
        const creationTimeResult = stashFileCreationTimes(
          this.fileCreationTimes,
          this.trashedFileCreationTimes,
          items,
        )
        this.fileCreationTimes = creationTimeResult.creationTimes
        this.trashedFileCreationTimes = creationTimeResult.trashedCreationTimes
        this.undoStack.unshift({
          type: 'delete',
          items
        })
        this.redoStack = []
        await this.refreshDirs(ws, [this.getCurrentDir()])
        
        const deletedPaths = items.map(i => i.restoreTo)
        const isActiveFileDeleted = deletedPaths.some(dp => 
          isSameOrChildPath(dp, this.activeFileRelativePath)
        )
        if (isActiveFileDeleted) {
          this.resetActiveFileState()
        }
        
        if (this.syncOpenedFilesAfterRemoval(deletedPaths)) {
          this.saveWorkspaceMeta().catch(() => {})
        }
        await this.removeDraftRecoveryForPaths(deletedPaths)

        await this.syncSelectionAfterRemoval(deletedPaths)
        if (creationTimeResult.changed) await this.saveWorkspaceMeta()
      }
    },

    async restoreTrashEntry(trashRelativePath: string, restoreTo: string) {
      const workspaceId = this.activeWorkspaceId
      if (!workspaceId) return { success: false, error: '未选择工作空间' }
      const normalizedRestoreTo = normalizeDir(restoreTo)
      const result = await window.electronAPI.fs.restore(workspaceId, trashRelativePath, normalizedRestoreTo)
      if (!result.success) return result

      const restored = restoreFileCreationTimes(
        this.fileCreationTimes,
        this.trashedFileCreationTimes,
        [{ trashRelativePath, restoreTo: normalizedRestoreTo }],
      )
      this.fileCreationTimes = restored.creationTimes
      this.trashedFileCreationTimes = restored.trashedCreationTimes
      if (restored.changed) await this.saveWorkspaceMeta()

      const parentDir = normalizeDir(pathDir(normalizedRestoreTo))
      await this.loadDir(workspaceId, parentDir)
      if (parentDir) await this.ensureFileParentDirsExpanded(parentDir)
      return result
    },

    async moveEntries(fromRelativePaths: string[], targetDirRelativePath: string) {
      const ws = this.activeWorkspaceId
      if (!ws || fromRelativePaths.length === 0) return
      
      this.setBusy(true, '移动中...')
      
      const items: { from: string; to: string }[] = []
      for (const fromRelative of fromRelativePaths) {
        const name = fromRelative.split('/').pop() || fromRelative
        const toRelative = (targetDirRelativePath ? targetDirRelativePath + '/' + name : name).replace(/\/{2,}/g, '/')
        
        if (normalizeDir(fromRelative) === normalizeDir(toRelative)) continue
        
        const r = await window.electronAPI.fs.move(ws, normalizeDir(fromRelative), normalizeDir(toRelative))
        if (r.success) {
          items.push({ from: normalizeDir(fromRelative), to: normalizeDir(toRelative) })
        } else {
          this.setError(r.error || '移动失败')
        }
      }
      this.setBusy(false)
      
      if (items.length > 0) {
        const creationTimeResult = remapFileCreationTimes(this.fileCreationTimes, items)
        this.fileCreationTimes = creationTimeResult.creationTimes
        this.undoStack.unshift({ type: 'move', items })
        this.redoStack = []
        
        await this.refreshDirs(ws, [this.getCurrentDir(), targetDirRelativePath])
        
        const remainingPaths = this.selectedPaths.filter(p => !items.some(i => i.from === p))
        if (remainingPaths.length !== this.selectedPaths.length) {
          this.selectedPaths = remainingPaths
          this.saveWorkspaceMeta().catch(console.error)
        }
        
        const wasActiveFile = items.some((item) => this.activeFileRelativePath === item.from)
        const activeAfterMove = wasActiveFile ? remapByMoves(this.activeFileRelativePath, items) : ''
        if (this.syncOpenedFilesAfterMove(items)) {
          if (activeAfterMove) this.activateFileTab(activeAfterMove)
          this.saveWorkspaceMeta().catch(() => {})
        }
        await this.migrateDraftRecoveryAfterMove(items)
        if (creationTimeResult.changed) await this.saveWorkspaceMeta()
      }
    },

    async renameEntry(relativePath: string, nextBaseValue?: string) {
      const ws = this.activeWorkspaceId
      if (!ws || this.isBusy) return
      const from = normalizeDir(relativePath)
      const base = pathBase(from)
      const nextBase = ((nextBaseValue ?? (await this.requestTextInput('重命名', base))) ?? base).trim()
      if (!nextBase || nextBase === base) return
      const dir = pathDir(from)
      const to = dir ? dir + '/' + nextBase : nextBase
      this.setBusy(true, '重命名中...')
      try {
        const r = await window.electronAPI.fs.rename(ws, from, nextBase)
        if (!r.success) {
          this.setError(r.error || '重命名失败')
          return
        }

        const renamedTo = normalizeDir(r.data || to)
        const movedItems = [{ from, to: renamedTo }]
        await this.applyHistoryEffects({ movedItems })

        const movedExpandedDirs = this.expandedDirs.filter((expandedDir) => (
          isSameOrChildPath(renamedTo, normalizeDir(expandedDir))
        ))
        await this.refreshDirs(ws, [dir, ...movedExpandedDirs])

        this.undoStack.unshift({ type: 'move', items: movedItems })
        this.redoStack = []
      } finally {
        this.setBusy(false)
      }
    },

    async undo() {
      const action = this.undoStack.shift()
      if (!action) return
      const ws = this.activeWorkspaceId
      if (!ws) return
      const historyResult = await executeUndoAction(action, {
        workspaceId: ws,
        api: window.electronAPI,
        setBusy: (isBusy, text) => this.setBusy(isBusy, text),
      })
      if (!historyResult) return
      this.redoStack.unshift(historyResult.action)
      await this.applyHistoryEffects(historyResult.effects)
      if (this.activeWorkspaceId) await this.refreshHistoryDirs(this.activeWorkspaceId, historyResult.effects)
    },

    async redo() {
      const action = this.redoStack.shift()
      if (!action) return
      const ws = this.activeWorkspaceId
      if (!ws) return
      const historyResult = await executeRedoAction(action, {
        workspaceId: ws,
        api: window.electronAPI,
        setBusy: (isBusy, text) => this.setBusy(isBusy, text),
      })
      if (!historyResult) return
      this.undoStack.unshift(historyResult.action)
      await this.applyHistoryEffects(historyResult.effects, { reopenRestored: action.type === 'restore' })
      if (this.activeWorkspaceId) await this.refreshHistoryDirs(this.activeWorkspaceId, historyResult.effects)
    },

    attachFsEvents() {
      if (this.fsUnsub) return
      this.fsUnsub = window.electronAPI.fs.onEvent((payload) => {
        if (payload.workspaceId !== this.activeWorkspaceId) return
        const relativePath = normalizeDir(payload.relativePath)
        const affected = normalizeDir(pathDir(relativePath))
        const key = affected
        if (this.dirEntries[key]) this.loadDir(payload.workspaceId, affected)
        const openState = this.openedTextFileContents[relativePath]
        if (payload.event !== 'change' || payload.origin === 'editor' || !openState) return
        const refreshKey = draftRecoveryKey(payload.workspaceId, relativePath)
        if (openState.isSaving) {
          pendingExternalTextRefreshes.add(refreshKey)
          return
        }
        this.refreshOpenTextFileContentFromDisk(relativePath).catch(() => {})
      })
    },

    async showItemInFolder(relativePath: string) {
      const ws = this.activeWorkspaceId
      if (!ws) return
      const r = await window.electronAPI.fs.showItemInFolder(ws, normalizeDir(relativePath))
      if (!r.success) {
        this.setError(r.error || '无法在资源管理器中显示文件')
        return
      }
    },

    async isFile(relativePath: string) {
      const ws = this.activeWorkspaceId
      if (!ws) return null
      const r = await window.electronAPI.fs.isFile(ws, normalizeDir(relativePath))
      if (!r.success) {
        this.setError(r.error || '无法判断文件类型')
        return null
      }
      return r.data
    },
  },
})
