import type { ScrollSyncState } from '@/shared/types/ScrollSyncState'
import type { SidebarLayout, SidebarPanelId } from '@/shared/types/sidebar-layout'

export interface Workspace {
  id: string
  name: string
  path: string
  createdAt: number
  lastOpenedAt: number
}

export interface FsEntry {
  name: string
  relativePath: string
  isDirectory: boolean
  size: number
  mtimeMs: number
  birthtimeMs: number
  createdAtMs?: number
}

export interface EditorSession {
  updatedAt: number
  markdown?: {
    viewMode: 'split' | 'editor' | 'preview'
    splitRatio?: number
    editorScroll?: ScrollSyncState
    previewScroll?: ScrollSyncState
  }
  plaintext?: { fontSize: number; wordWrap: boolean }
  markdownViewportByte?: number
  codemirror?: {
    anchor: number
    head: number
    scrollTop: number
  }
}

export interface OpenTextFileState {
  content: string
  loadedContent: string
  isSaving: boolean
  saveError: string
  loadError?: string
  isPartial?: boolean
  isLoading?: boolean
  isLoadingMore?: boolean
  nextOffset?: number
  totalBytes?: number
  loadRequestId?: number
  useChunkedPreview?: boolean
  viewport?: { offset: number; end: number; revision: string; anchor?: number; recoveryBlocked?: boolean }
  recoveryRevision?: string
  recoveryConflict?: boolean
  hasPendingEditorChanges?: boolean
  editRevision?: number
  saveConfirmationDismissed?: boolean
}

export type AiAssistantMessageRole = 'assistant' | 'user' | 'system'

export interface AiAssistantMessageAction {
  type: 'build-index'
  title: string
  description: string
  buttonText: string
}

export type AiAssistantTimelineStepStatus = 'pending' | 'active' | 'completed' | 'error'

export type AiAssistantTimelineOutputType = 'text' | 'source' | 'metric' | 'code' | 'json' | 'error'

export interface AiAssistantTimelineOutput {
  id: string
  type: AiAssistantTimelineOutputType
  title?: string
  content?: string
  technicalDetail?: string
  value?: string | number
  unit?: string
  path?: string
  metadata?: Record<string, unknown>
}

export interface AiAssistantTimelineStep {
  id: string
  title: string
  description?: string
  detail?: string
  status: AiAssistantTimelineStepStatus
  startedAt: number
  endedAt?: number
  outputs: AiAssistantTimelineOutput[]
}

export interface AiAssistantModelIdentity {
  provider: string
  model: string
  displayName: string
}

export interface AiAssistantAgentSummary {
  status: 'running' | 'completed' | 'cancelled' | 'error'
  toolCallCount?: number
  sourceCount?: number
  error?: {
    message: string
    technicalDetail?: string
  }
}

export interface AiAssistantMessage {
  references?: import('../../shared/utils/agent-references').AgentReference[]
  id: number
  role: AiAssistantMessageRole
  text: string
  createdAt: number
  aiName?: string
  actions?: AiAssistantMessageAction[]
  timeline?: AiAssistantTimelineStep[]
  taskId?: string
  runId?: string
  mode?: 'rag' | 'agent'
  modelIdentity?: AiAssistantModelIdentity
  agentSummary?: AiAssistantAgentSummary
}

export interface AiAssistantConversation {
  id: string
  title: string
  createdAt: number
  updatedAt: number
  messages: AiAssistantMessage[]
  draft: string
  archived?: boolean
  archivedAt?: number
  pinned?: boolean
  pinnedAt?: number
  favorite?: boolean
  favoriteCategory?: string
  titleEdited?: boolean
  titleGenerated?: boolean
}

export interface AiAssistantState {
  schemaVersion?: number
  conversations: AiAssistantConversation[]
  activeConversationId: string | null
  temporaryDraft?: string
  isTemporaryConversation?: boolean
}

export type { SidebarPanelId } from '@/shared/types/sidebar-layout'
export type SystemPageId = 'settings' | 'rag-index' | 'ai-history' | 'agent-diff' | 'agent-reference-preview' | 'help'
export type SettingsSectionId = 'appearance' | 'editor' | 'ai' | 'memory'

export interface AgentDiffViewState {
  workspaceId: string
  conversationId: string
  approvalId: string
  path: string
  operation: 'create' | 'update'
  diff: string
  additions: number
  deletions: number
}

export type WorkspaceTabKind = 'file' | 'system'

export interface FileWorkspaceTab {
  id: string
  kind: 'file'
  relativePath: string
}

export interface SystemWorkspaceTab {
  id: string
  kind: 'system'
  page: SystemPageId
}

export type WorkspaceTab = FileWorkspaceTab | SystemWorkspaceTab

export interface SidebarPanelState {
  id: SidebarPanelId
  size: number
}

export interface WorkspaceMeta {
  expandedDirs: string[]
  selectedPaths: string[]
  noteOrder: Record<string, string[]>
  openedFiles?: string[]
  activeFile?: string
  tabs?: WorkspaceTab[]
  activeTabId?: string
  fileSessions?: Record<string, EditorSession>
  outlineExpandedHeadingIds?: Record<string, string[]>
  outlineExpansionStateVersion?: 1
  activeSidebarPanel?: SidebarPanelId | null
  fileSidebarOpen?: boolean
  activeAuxiliaryPanel?: 'outline' | 'ai' | 'graph' | null
  sidebarLayout?: SidebarLayout
  sidebarPanels?: SidebarPanelState[]
  fileSortMode?: 'name' | 'created-asc' | 'created-desc'
  fileCreationTimes?: Record<string, number>
  trashedFileCreationTimes?: Record<string, { restoreTo: string; entries: Record<string, number> }>
}

export type ResolvedThemeName = 'light' | 'dark'
export type ThemeName = ResolvedThemeName | 'system'

export type UndoAction =
  | { type: 'create'; relativePath: string }
  | { type: 'restore'; trashRelativePath: string; restoreTo: string }
  | { type: 'move'; items: { from: string; to: string }[] }
  | { type: 'delete'; items: { trashRelativePath: string; restoreTo: string }[] }
  | { type: 'copy'; items: { to: string; sourceName: string; isDirectory: boolean }[] }
