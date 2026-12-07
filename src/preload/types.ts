import type { Result } from '../shared/types/Result'
import type { SidebarLayout, SidebarPanelId } from '../shared/types/sidebar-layout'
import type { AgentContextUsage } from '../shared/types/agent-context'
import type { AgentEvent, AgentPendingFileReview, AgentSource } from '../shared/types/agent-events'
import type { AgentRun, AgentTask } from '../shared/types/agent-state'
import type { AppSettings as AppSettingsPayload, ChatContextLimits } from '../shared/utils/app-settings'
import type { NoteTemplateInput, NoteTemplateStore } from '../shared/utils/note-template'
import type { UpdateActionResult, UpdateStartupResult, UpdateState } from '../shared/types/app-update'

interface TextFileChunkPayload {
  content: string;
  offset: number;
  nextOffset: number;
  totalBytes: number;
  done: boolean;
}

interface DraftRecoveryRecordPayload {
  schemaVersion: 1;
  workspaceId: string;
  relativePath: string;
  draftContent: string;
  baseContentHash: string;
  revision: string;
  updatedAt: number;
}

type DraftRecoveryResultPayload =
  | { status: 'none' }
  | { status: 'restorable' | 'conflict'; draft: DraftRecoveryRecordPayload };

interface SidebarPanelState {
  id: SidebarPanelId;
  size: number;
}

type AiAssistantMessageRole = 'assistant' | 'user' | 'system';

interface AiAssistantMessagePayload {
  references?: import('../shared/utils/agent-references').AgentReference[];
  id: number;
  role: AiAssistantMessageRole;
  text: string;
  createdAt: number;
  aiName?: string;
  actions?: AiAssistantMessageActionPayload[];
  timeline?: AiAssistantTimelineStepPayload[];
  taskId?: string;
  runId?: string;
  mode?: 'rag' | 'agent';
  modelIdentity?: { provider: string; model: string; displayName: string };
  agentSummary?: {
    status: 'running' | 'completed' | 'cancelled' | 'error';
    toolCallCount?: number;
    sourceCount?: number;
    error?: { message: string; technicalDetail?: string };
  };
}

interface AiAssistantMessageActionPayload {
  type: 'build-index';
  title: string;
  description: string;
  buttonText: string;
}

type AiAssistantTimelineStepStatusPayload = 'pending' | 'active' | 'completed' | 'error';
type AiAssistantTimelineOutputTypePayload = 'text' | 'source' | 'metric' | 'code' | 'json' | 'error';

interface AiAssistantTimelineOutputPayload {
  id: string;
  type: AiAssistantTimelineOutputTypePayload;
  title?: string;
  content?: string;
  technicalDetail?: string;
  value?: string | number;
  unit?: string;
  path?: string;
  metadata?: Record<string, unknown>;
}

interface AiAssistantTimelineStepPayload {
  id: string;
  title: string;
  description?: string;
  detail?: string;
  status: AiAssistantTimelineStepStatusPayload;
  startedAt: number;
  endedAt?: number;
  outputs: AiAssistantTimelineOutputPayload[];
}

interface AiAssistantStatePayload {
  schemaVersion?: number;
  conversations: AiAssistantConversationPayload[];
  activeConversationId: string | null;
  temporaryDraft?: string;
  isTemporaryConversation?: boolean;
}

interface AiAssistantConversationPayload {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  messages: AiAssistantMessagePayload[];
  draft: string;
  archived?: boolean;
  archivedAt?: number;
  pinned?: boolean;
  pinnedAt?: number;
  favorite?: boolean;
  favoriteCategory?: string;
  titleEdited?: boolean;
  titleGenerated?: boolean;
}

interface WorkspaceTabPayloadBase {
  id: string;
}

interface FileWorkspaceTabPayload extends WorkspaceTabPayloadBase {
  kind: 'file';
  relativePath: string;
}

interface SystemWorkspaceTabPayload extends WorkspaceTabPayloadBase {
  kind: 'system';
  page: 'settings' | 'rag-index' | 'ai-history' | 'agent-diff' | 'agent-reference-preview' | 'help';
}

type WorkspaceTabPayload = FileWorkspaceTabPayload | SystemWorkspaceTabPayload;

interface WorkspaceMetaPayload {
  expandedDirs: string[];
  selectedPaths: string[];
  noteOrder: Record<string, string[]>;
  openedFiles?: string[];
  activeFile?: string;
  tabs?: WorkspaceTabPayload[];
  activeTabId?: string;
  fileSessions?: Record<string, any>;
  outlineExpandedHeadingIds?: Record<string, string[]>;
  outlineExpansionStateVersion?: 1;
  activeSidebarPanel?: SidebarPanelId | null;
  fileSidebarOpen?: boolean;
  activeAuxiliaryPanel?: 'outline' | 'ai' | 'graph' | null;
  sidebarLayout?: SidebarLayout;
  sidebarPanels?: SidebarPanelState[];
  fileSortMode?: 'name' | 'created-asc' | 'created-desc';
  fileCreationTimes?: Record<string, number>;
  trashedFileCreationTimes?: Record<string, { restoreTo: string; entries: Record<string, number> }>;
}

interface RagChatMessagePayload {
  role: 'user' | 'assistant' | 'system' | 'tool';
  content: string;
  name?: string;
}

interface RagSourcePayload {
  score: number | null;
  text: string;
  metadata: Record<string, unknown>;
}

interface RagIndexPayload {
  status: string;
  success?: boolean;
  document_count?: number;
  file_count?: number;
  exists?: boolean;
  persist_dir?: string;
  embedding_model?: string;
  embedding_provider?: string;
  error?: string;
}

interface RagIndexSummaryPayload {
  indexed: number;
  notIndexed: number;
  outdated: number;
  deleted: number;
  failed: number;
  ignored: number;
}

interface RagIndexCompatibilityPayload {
  compatible: boolean;
  needRebuild: boolean;
  reason: string;
}

interface RagIndexFileStatusPayload {
  path: string;
  status: 'indexed' | 'not_indexed' | 'outdated' | 'deleted' | 'failed' | 'ignored';
  contentHash?: string;
  mtimeMs?: number;
  size?: number;
  chunkIds?: string[];
  chunkCount?: number;
  lastIndexedAt?: string | null;
  error?: string | null;
}

interface RagFileChunkPayload {
  id: string;
  index: number;
  text: string;
  textLength?: number;
  metadata: Record<string, unknown>;
  filePath?: string;
}

interface RagFileChunksPayload {
  status: string;
  path: string;
  chunkCount: number;
  chunks: RagFileChunkPayload[];
  manifest?: RagIndexFileStatusPayload | null;
  persist_dir?: string;
  requiresRebuild?: boolean;
  error?: string;
}

interface RagIndexStatusPayload {
  exists: boolean;
  persist_dir?: string;
  error?: string;
  workspaceId?: string;
  indexCompatible?: boolean;
  needRebuild?: boolean;
  compatibility?: RagIndexCompatibilityPayload;
  summary?: RagIndexSummaryPayload;
  files?: RagIndexFileStatusPayload[];
  metadata?: Record<string, unknown> | null;
}

type RagStreamEventPayload =
  | { requestId: string; type: 'timeline'; stepId?: string; status?: AiAssistantTimelineStepStatusPayload; title?: string; description?: string; detail?: string; outputs?: Partial<AiAssistantTimelineOutputPayload>[]; step?: Partial<AiAssistantTimelineStepPayload> & { stepId?: string } }
  | { requestId: string; type: 'progress'; stepId: string; current: number; total?: number; message?: string }
  | { requestId: string; type: 'delta'; text: string }
  | { requestId: string; type: 'sources'; sources: RagSourcePayload[] }
  | { requestId: string; type: 'done'; result?: RagIndexPayload; status?: string; document_count?: number; file_count?: number; exists?: boolean; persist_dir?: string }
  | { requestId: string; type: 'error'; error: string; stepId?: string };

type AgentToolNamePayload = 'rag_search' | 'workspace_list' | 'workspace_search' | 'file_read' | 'file_patch' | 'user_profile_read' | 'user_profile_update' | 'workspace_memory_read' | 'workspace_memory_update';
interface AgentRunOptionsPayload {
  conversationId?: string;
  input: string;
  history?: RagChatMessagePayload[];
}
interface AgentErrorPayload {
  code: string;
  message: string;
  technical_detail?: string | null;
  retryable: boolean;
}
interface AgentRunHistoryPayload {
  task: AgentTask | null;
  run: AgentRun;
  events: AgentEvent[];
  sources: AgentSource[];
  history: RagChatMessagePayload[];
  auditIssues: Array<{ code: string; runId?: string; callId?: string; detail: string }>;
  recovery: { recoverable: boolean; checkpointAvailable: boolean; reason: string };
}
type AgentStreamEventData =
  | { requestId: string; type: 'memory_updated'; runId: string }
  | { requestId: string; type: 'run_started'; runId: string; startedAt: string }
  | { requestId: string; type: 'timeline'; runId: string; step: number; stepId: string; status: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled'; summary: string }
  | { requestId: string; type: 'tool_call'; runId: string; step: number; stepId: string; callId: string; tool: AgentToolNamePayload; arguments: Record<string, unknown>; thought_summary: string }
  | { requestId: string; type: 'tool_result'; runId: string; step: number; stepId: string; callId: string; result: Record<string, unknown> }
  | { requestId: string; type: 'approval_required'; runId: string; step: number; stepId: string; callId: string; approvalId: string; tool: 'file_patch'; proposal: { requiresApproval: true; path: string; operation: 'create' | 'update'; unified_diff: string; expected_sha256: string | null; proposed_sha256: string; proposed_content: '' }; requestedAt: string; deadlineAt: string }
  | { requestId: string; type: 'approval_resolved'; runId: string; step: number; stepId: string; callId: string; approvalId: string; resolution: { status: 'approved' | 'rejected' | 'expired' | 'cancelled'; reason?: string | null; resolvedAt?: string | null; applied?: boolean | null } }
  | { requestId: string; type: 'sources'; runId: string; sources: Array<Record<string, unknown>> }
  | { requestId: string; type: 'delta'; runId: string; text: string; content: string }
  | { requestId: string; type: 'done'; runId: string; status: 'completed' | 'cancelled'; answer?: string }
  | { requestId: string; type: 'usage_updated'; runId: string; operationId: string; phase: 'decision' | 'tool' | 'finalization' | 'continuation'; provider?: string | null; model?: string | null; inputTokens?: number | null; outputTokens?: number | null; latencyMs: number; cost?: { amount: number; currency: 'USD'; estimated: boolean } | null }
  | ({ requestId: string; type: 'context_usage'; runId: string } & AgentContextUsage)
  | { requestId: string; type: 'continuation_created' | 'run_interrupted' | 'recovery_failed'; runId: string; parentRunId?: string; reason?: string; message?: string }
  | { requestId: string; type: 'error'; runId: string; error: AgentErrorPayload };
type AgentStreamEventPayload = AgentStreamEventData & { agentEvents?: AgentEvent[]; agentSources?: AgentSource[] };

interface OllamaDownloadProgressPayload {
  status: 'downloading' | 'completed' | 'error' | 'cancelled';
  receivedBytes: number;
  totalBytes?: number;
  percent?: number;
  error?: string;
}

interface OllamaModelPullProgressPayload extends OllamaDownloadProgressPayload {
  model: string;
  message?: string;
}

interface ElectronAPI {
  workspaceMemory: import('../shared/types/agent-memory').WorkspaceMemoryAPI;
  agentMemory: {
    previewCleanup: (selection: import('../shared/types/agent-memory').MemoryCleanupSelection) => Promise<Result<import('../shared/types/agent-memory').MemoryCleanupPreview>>;
    cleanup: (selection: import('../shared/types/agent-memory').MemoryCleanupSelection, token: string) => Promise<Result<void>>;
    onChanged: (listener: (event: import('../shared/types/agent-memory').AgentMemoryInvalidation) => void) => () => void;
    listUserHistory: (cursor?: string) => Promise<Result<import('../shared/types/agent-memory').UserProfileHistoryPage>>;
    readUserHistory: (id: string) => Promise<Result<import('../shared/types/agent-memory').UserProfileHistoryEntry>>;
    restoreUserHistory: (id: string, revision: string) => Promise<Result<import('../shared/types/agent-memory').AgentMemoryDocument>>;
    read: (kind: import('../shared/types/agent-memory').AgentMemoryKind) => Promise<Result<import('../shared/types/agent-memory').AgentMemoryDocument>>;
    save: (kind: import('../shared/types/agent-memory').AgentMemoryKind, content: string, revision: string) => Promise<Result<import('../shared/types/agent-memory').AgentMemoryDocument>>;
  };
  externalDocuments: import('../shared/types/external-document').ExternalDocumentsAPI;
  platform: string;
  file: {
    readMarkdown: (filePath: string) => Promise<Result<string>>;
    readTextChunk: (filePath: string, offset: number, length: number) => Promise<Result<TextFileChunkPayload>>;
    readTextWindow: (filePath: string, offset: number, length: number, revision?: string) => Promise<Result<import('../shared/types/text-viewport').TextWindow>>;
    readTextOutline: (filePath: string, revision: string) => Promise<Result<import('../shared/types/MarkdownOutlineItem').MarkdownOutlineItem[]>>;
    writeTextPatches: (filePath: string, revision: string, patches: import('../shared/types/text-viewport').TextBytePatch[]) => Promise<Result<import('../shared/types/text-viewport').TextWindowVersion>>;
    readFileBase64: (filePath: string) => Promise<Result<string>>;
    getFileStats: (filePath: string) => Promise<Result<{ size: number }>>;
    selectAndCopyImage: (noteFilePath: string) => Promise<Result<{ relativePath: string; fileName: string } | null>>;
    writeMarkdown: (
      filePath: string,
      content: string,
      expectedContent?: string,
      options?: { allowEmptyContent?: boolean },
    ) => Promise<Result<void>>;
  };
  app: {
    onCommand: (listener: (payload: { id: string }) => void) => () => void;
    showMessageBox: (options: any) => Promise<{ response: number; checkboxChecked: boolean }>;
    getVersion: () => Promise<string>;
    openExternal: (url: string) => Promise<{ success: boolean; error?: string }>;
    update: {
      getState: () => Promise<UpdateState>;
      check: () => Promise<UpdateActionResult>;
      startupCheck: () => Promise<UpdateStartupResult>;
      download: () => Promise<UpdateActionResult>;
      install: () => Promise<UpdateActionResult>;
      onState: (listener: (payload: UpdateState) => void) => () => void;
    };
  };
  workspace: {
    selectDir: () => Promise<string | null>;
    getState: () => Promise<Result<{
      workspaces: Array<{ id: string; name: string; path: string; createdAt: number; lastOpenedAt: number }>;
      order: string[];
      activeId: string | null;
    }>>;
    list: () => Promise<Result<Array<{ id: string; name: string; path: string; createdAt: number; lastOpenedAt: number }>>>;
    create: (workspacePath: string, name?: string) => Promise<Result<{ id: string; name: string; path: string }>>;
    new: (parentDir: string, name: string, template?: 'empty' | 'basic') => Promise<Result<{ id: string; name: string; path: string }>>;
    rename: (id: string, newName: string) => Promise<Result<void>>;
    remove: (id: string) => Promise<Result<void>>;
    reorder: (order: string[]) => Promise<Result<void>>;
    checkExists: (id: string) => Promise<Result<{ exists: boolean, path: string, name: string }>>;
    setActive: (id: string | null) => Promise<Result<void>>;
  };
  workspaceMeta: {
    get: (workspaceId: string) => Promise<Result<WorkspaceMetaPayload>>;
    set: (workspaceId: string, meta: WorkspaceMetaPayload) => Promise<Result<void>>;
  };
  draftRecovery: {
    save: (input: {
      workspaceId: string;
      relativePath: string;
      draftContent: string;
      baseContent: string;
      revision: string;
    }) => Promise<Result<DraftRecoveryRecordPayload>>;
    get: (workspaceId: string, relativePath: string, diskContent: string) => Promise<Result<DraftRecoveryResultPayload>>;
    remove: (workspaceId: string, relativePath: string, expectedRevision?: string) => Promise<Result<boolean>>;
    move: (workspaceId: string, fromRelativePath: string, toRelativePath: string, expectedRevision: string) => Promise<Result<boolean>>;
    movePaths: (workspaceId: string, items: { from: string; to: string }[]) => Promise<Result<number>>;
    removePaths: (workspaceId: string, relativePaths: string[]) => Promise<Result<number>>;
  };
  workspaceAi: {
    get: (workspaceId: string) => Promise<Result<AiAssistantStatePayload>>;
    setDraft: (workspaceId: string, conversationId: string, draft: string) => Promise<Result<void>>;
    set: (workspaceId: string, state: AiAssistantStatePayload) => Promise<Result<void>>;
  };
  appSettings: {
    get: () => Promise<Result<AppSettingsPayload> & { revision?: number }>;
    set: (settings: AppSettingsPayload, revision?: number) => Promise<Result<AppSettingsPayload> & { revision?: number }>;
    patch: (patch: unknown) => Promise<Result<AppSettingsPayload> & { revision?: number }>;
    onChanged: (callback: (revision: number) => void) => () => void;
  };
  noteTemplates: {
    list: () => Promise<Result<NoteTemplateStore>>;
    create: (input: NoteTemplateInput, expectedRevision: number) => Promise<Result<NoteTemplateStore>>;
    update: (id: string, input: NoteTemplateInput, expectedRevision: number) => Promise<Result<NoteTemplateStore>>;
    remove: (id: string, expectedRevision: number) => Promise<Result<NoteTemplateStore>>;
    instantiate: (input: {
      workspaceId: string;
      parentDirRelativePath: string;
      templateId: string;
    }) => Promise<Result<{ relativePath: string; renderedFileName: string }>>;
  };
  ollama: {
    listModels: (baseUrl: string) => Promise<Result<{ models: string[] }>>;
    getChatModelContext: (baseUrl: string, model: string) => Promise<Result<Partial<ChatContextLimits> | null>>;
    checkInstalled: (baseUrl: string) => Promise<Result<{ installed: boolean; version?: string }>>;
    downloadInstaller: () => Promise<Result<{ installerPath: string }>>;
    cancelDownload: () => Promise<Result<void>>;
    pullModel: (baseUrl: string, model: string) => Promise<Result<void>>;
    cancelPullModel: (model: string) => Promise<Result<void>>;
    deleteModel: (baseUrl: string, model: string) => Promise<Result<void>>;
    onDownloadProgress: (listener: (payload: OllamaDownloadProgressPayload) => void) => () => void;
    onPullModelProgress: (listener: (payload: OllamaModelPullProgressPayload) => void) => () => void;
  };
  rag: {
    health: () => Promise<Result<{ status: string; service: string }>>;
    status: (workspaceId: string) => Promise<Result<RagIndexStatusPayload>>;

    indexStream: {
      start: (requestId: string, workspaceId: string, mode?: 'incremental' | 'full' | 'retry_failed') => Promise<Result<void>>;
      cancel: (requestId: string) => Promise<Result<void>>;
      onEvent: (listener: (payload: RagStreamEventPayload) => void) => () => void;
    };
    indexFile: {
      unignore: (workspaceId: string, relativePath: string) => Promise<Result<RagIndexPayload>>;
      ignore: (workspaceId: string, relativePath: string) => Promise<Result<RagIndexPayload>>;
      reindex: (workspaceId: string, relativePath: string) => Promise<Result<RagIndexPayload>>;
      chunks: (workspaceId: string, relativePath: string) => Promise<Result<RagFileChunksPayload>>;
      delete: (workspaceId: string, relativePath: string) => Promise<Result<RagIndexPayload>>;
    };
    deleteIndex: (workspaceId: string) => Promise<Result<void>>;
  };
  agent: {
    getRun: (workspaceId: string, runId: string) => Promise<Result<AgentRunHistoryPayload>>;
    getRuns: (workspaceId: string, runIds: string[]) => Promise<Result<{ runs: Record<string, AgentRunHistoryPayload | null> }>>;
    resumeRun: (requestId: string, workspaceId: string, parentRunId: string) => Promise<Result<{ taskId: string; runId: string; parentRunId: string }>>;
    summarizeConversation: (messages: RagChatMessagePayload[], maxChars: number) => Promise<Result<{ answer: string }>>;
    generateConversationTitle: (userText: string, assistantText: string) => Promise<Result<{ title: string }>>;
    listApprovals: (workspaceId: string) => Promise<Result<AgentPendingFileReview[]>>;
    resolveApproval: (workspaceId: string, approvalId: string, approved: boolean) => Promise<Result<{ applied: boolean }>>;
    runStream: {
      start: (requestId: string, workspaceId: string, options: AgentRunOptionsPayload) => Promise<Result<{ taskId: string; runId: string }>>;
      cancel: (requestId: string) => Promise<Result<{ agentEvents: AgentEvent[] }>>;
      onEvent: (listener: (payload: AgentStreamEventPayload) => void) => () => void;
    };
  };
  fs: {
    readAgentReference: (workspaceId: string, relativePath: string, purpose?: 'link-preview') => Promise<Result<{ text: string; preview: boolean }>>;
    copyWorkspaceFileReferences: (workspaceId: string, paths: string[]) => Promise<Result<void>>;
    readAgentClipboardReferences: (workspaceId: string, limit: number) => Promise<Result<{
      references: Extract<import('../shared/utils/agent-references').AgentReference, { kind: 'attachment' | 'file' }>[];
      rejected: boolean;
    }>>;
    listDir: (workspaceId: string, dirRelativePath: string) => Promise<Result<Array<{ name: string; relativePath: string; isDirectory: boolean; size: number; mtimeMs: number; birthtimeMs: number }>>>;
    listNotes: <T extends boolean = false>(workspaceId: string, options?: { watchDirectories?: boolean; includeCreatedAt?: T }) => Promise<Result<T extends true ? Array<{ path: string; createdAt: number }> : string[]>>;
    rename: (workspaceId: string, targetRelativePath: string, newName: string) => Promise<Result<string>>;
    createFolder: (workspaceId: string, parentDirRelativePath: string, name: string) => Promise<Result<string>>;
    createFile: (workspaceId: string, parentDirRelativePath: string, name: string) => Promise<Result<string>>;
    move: (workspaceId: string, fromRelativePath: string, toRelativePath: string) => Promise<Result<void>>;
    copyExternal: (workspaceId: string, sourcePaths: string[], targetDirRelativePath: string) => Promise<Result<{
      copied: Array<{ name: string; relativePath: string; isDirectory: boolean }>;
    }>>;
    copyEntries: (workspaceId: string, fromRelativePaths: string[], targetDirRelativePath: string) => Promise<Result<{
      copied: Array<{ name: string; relativePath: string; isDirectory: boolean }>;
    }>>;
    clipboardReadFiles: () => Promise<Result<string[]>>;
    clipboardPasteImage: (workspaceId: string, targetDirRelativePath: string) => Promise<Result<{
      name: string;
      relativePath: string;
    }>>;
    importImage: (workspaceId: string, noteRelativePath: string, sourceFilePath: string) => Promise<Result<{
      relativePath: string;
      fileName: string;
    }>>;
    importClipboardImage: (workspaceId: string, noteRelativePath: string) => Promise<Result<{
      relativePath: string;
      fileName: string;
    }>>;
    delete: (workspaceId: string, targetRelativePath: string) => Promise<Result<{ trashRelativePath: string }>>;
    restore: (workspaceId: string, trashRelativePath: string, restoreToRelativePath: string) => Promise<Result<void>>;
    emptyTrash: (workspaceId: string) => Promise<Result<void>>;
    listTrash: (workspaceId: string) => Promise<Result<Array<{
      trashRelativePath: string;
      originalName: string;
      restoreTo: string;
      size: number;
      deletedAtMs: number;
      isDirectory: boolean;
    }>>>;
    watchStart: (workspaceId: string) => Promise<Result<void>>;
    watchAdd: (workspaceId: string, dirRelativePaths: string[]) => Promise<Result<void>>;
    watchStop: (workspaceId: string) => Promise<Result<void>>;
    showItemInFolder: (workspaceId: string, relativePath: string) => Promise<Result<void>>;
    isFile: (workspaceId: string, targetRelativePath: string, strictWorkspace?: boolean) => Promise<Result<boolean>>;
    onEvent: (listener: (payload: { workspaceId: string; event: string; relativePath: string; origin: 'editor' | 'external' }) => void) => () => void;
  };
  window: {
    minimize: () => Promise<void>;
    toggleMaximize: () => Promise<void>;
    close: () => Promise<void>;
    beginClose: () => Promise<void>;
    cancelClose: () => Promise<void>;
    onPrepareClose: (callback: () => void) => () => void;
  };
}

declare global {
  interface Window {
    electronAPI: ElectronAPI;
  }
}
