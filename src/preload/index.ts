import { contextBridge, ipcRenderer } from 'electron';
import type { UpdateState } from '../shared/types/app-update';

type FsEventPayload = { workspaceId: string; event: string; relativePath: string; origin: 'editor' | 'external' };
type RagStreamEventPayload =
  | { requestId: string; type: 'timeline'; stepId?: string; status?: 'pending' | 'active' | 'completed' | 'error'; title?: string; description?: string; detail?: string; outputs?: unknown[]; step?: Record<string, unknown> }
  | { requestId: string; type: 'progress'; stepId: string; current: number; total?: number; message?: string }
  | { requestId: string; type: 'delta'; text: string }
  | { requestId: string; type: 'sources'; sources: unknown[] }
  | { requestId: string; type: 'done'; result?: Record<string, unknown>; status?: string; document_count?: number; exists?: boolean; persist_dir?: string }
  | { requestId: string; type: 'error'; error: string; stepId?: string };
type RagChatMessagePayload = {
  role: 'user' | 'assistant' | 'system' | 'tool';
  content: string;
  name?: string;
};
type AgentToolNamePayload = 'rag_search' | 'workspace_list' | 'workspace_search' | 'file_read' | 'file_patch' | 'user_profile_read' | 'user_profile_update' | 'workspace_memory_read' | 'workspace_memory_update';
type AgentRunOptionsPayload = {
  input: string;
  history?: RagChatMessagePayload[];
  enabledTools?: AgentToolNamePayload[];
  maxIterations?: number;
  toolTimeoutSeconds?: number;
};
type AgentStreamEventPayload = { requestId: string; type: string; runId: string } & Record<string, unknown>;

type OllamaDownloadProgressPayload = {
  status: 'downloading' | 'completed' | 'error' | 'cancelled';
  receivedBytes: number;
  totalBytes?: number;
  percent?: number;
  error?: string;
};
type OllamaModelPullProgressPayload = OllamaDownloadProgressPayload & {
  model: string;
  message?: string;
};

contextBridge.exposeInMainWorld('electronAPI', {
  platform: process.platform,
  externalDocuments: {
    transfer: (workspaceId: string, id: string, content: string, baseContent: string) => ipcRenderer.invoke('externalDocuments:transfer', workspaceId, id, content, baseContent),
    claim: (token: string, error?: string) => ipcRenderer.invoke('externalDocuments:claim', token, error),
    onHandoff: (listener: (request: import('../shared/types/external-document').DocumentHandoff) => void) => {
      const handler = (_: unknown, request: import('../shared/types/external-document').DocumentHandoff) => listener(request);
      ipcRenderer.on('externalDocuments:handoff', handler);
      return () => ipcRenderer.removeListener('externalDocuments:handoff', handler);
    },
    ready: (workspaceId: string | null, openedPaths: string[]) => ipcRenderer.invoke('externalDocuments:ready', workspaceId, openedPaths),
    onOpen: (listener: (request: import('../shared/types/external-document').OpenDocumentRequest) => void) => {
      const handler = (_: unknown, request: import('../shared/types/external-document').OpenDocumentRequest) => listener(request);
      ipcRenderer.on('externalDocuments:open', handler);
      return () => ipcRenderer.removeListener('externalDocuments:open', handler);
    },
    save: (id: string, content: string, expected: string) => ipcRenderer.invoke('externalDocuments:save', id, content, expected),
    draft: (id: string, content: string, base: string) => ipcRenderer.invoke('externalDocuments:draft', id, content, base),
    close: (id: string) => ipcRenderer.invoke('externalDocuments:close', id),
    readCurrent: (id: string) => ipcRenderer.invoke('externalDocuments:readCurrent', id),
  },
  file: {
    readMarkdown: (filePath: string) => ipcRenderer.invoke('file:readMarkdown', filePath),
    readTextChunk: (filePath: string, offset: number, length: number) =>
      ipcRenderer.invoke('file:readTextChunk', filePath, offset, length),
    readTextWindow: (filePath: string, offset: number, length: number, revision?: string) =>
      ipcRenderer.invoke('file:readTextWindow', filePath, offset, length, revision),
    readTextOutline: (filePath: string, revision: string) => ipcRenderer.invoke('file:readTextOutline', filePath, revision),
    writeTextPatches: (filePath: string, revision: string, patches: import('../shared/types/text-viewport').TextBytePatch[]) =>
      ipcRenderer.invoke('file:writeTextPatches', filePath, revision, patches),
    readFileBase64: (filePath: string) => ipcRenderer.invoke('file:readFileBase64', filePath),
    getFileStats: (filePath: string) => ipcRenderer.invoke('file:getFileStats', filePath),
    selectAndCopyImage: (noteFilePath: string) => ipcRenderer.invoke('file:selectAndCopyImage', noteFilePath),
    writeMarkdown: (
      filePath: string,
      content: string,
      expectedContent?: string,
      options?: { allowEmptyContent?: boolean },
    ) => ipcRenderer.invoke('file:writeMarkdown', filePath, content, expectedContent, options),
  },
  app: {
    onCommand: (listener: (payload: { id: string }) => void) => {
      const handler = (_: unknown, payload: { id: string }) => listener(payload);
      ipcRenderer.on('app:command', handler);
      return () => ipcRenderer.removeListener('app:command', handler);
    },
    showMessageBox: (options: any) => ipcRenderer.invoke('app:showMessageBox', options),
    getVersion: () => ipcRenderer.invoke('app:getVersion'),
    openExternal: (url: string) => ipcRenderer.invoke('app:openExternal', url),
    update: {
      getState: () => ipcRenderer.invoke('app:update:getState'),
      check: () => ipcRenderer.invoke('app:update:check'),
      startupCheck: () => ipcRenderer.invoke('app:update:startupCheck'),
      download: () => ipcRenderer.invoke('app:update:download'),
      install: () => ipcRenderer.invoke('app:update:install'),
      onState: (listener: (payload: UpdateState) => void) => {
        const handler = (_: unknown, payload: UpdateState) => listener(payload);
        ipcRenderer.on('app:update:state', handler);
        return () => ipcRenderer.removeListener('app:update:state', handler);
      },
    },
  },
  workspace: {
    selectDir: () => ipcRenderer.invoke('workspace:selectDir'),
    getState: () => ipcRenderer.invoke('workspace:getState'),
    list: () => ipcRenderer.invoke('workspace:list'),
    create: (workspacePath: string, name?: string) => ipcRenderer.invoke('workspace:create', workspacePath, name),
    new: (parentDir: string, name: string, template?: 'empty' | 'basic') => ipcRenderer.invoke('workspace:new', parentDir, name, template),
    rename: (id: string, newName: string) => ipcRenderer.invoke('workspace:rename', id, newName),
    remove: (id: string) => ipcRenderer.invoke('workspace:remove', id),
    reorder: (order: string[]) => ipcRenderer.invoke('workspace:reorder', order),
    checkExists: (id: string) => ipcRenderer.invoke('workspace:checkExists', id),
    setActive: (id: string | null) => ipcRenderer.invoke('workspace:setActive', id),
  },
  workspaceMeta: {
    get: (workspaceId: string) => ipcRenderer.invoke('workspaceMeta:get', workspaceId),
    set: (workspaceId: string, meta: unknown) =>
      ipcRenderer.invoke('workspaceMeta:set', workspaceId, meta),
  },
  draftRecovery: {
    save: (input: { workspaceId: string; relativePath: string; draftContent: string; baseContent: string; revision: string }) =>
      ipcRenderer.invoke('draftRecovery:save', input),
    get: (workspaceId: string, relativePath: string, diskContent: string) =>
      ipcRenderer.invoke('draftRecovery:get', workspaceId, relativePath, diskContent),
    remove: (workspaceId: string, relativePath: string, expectedRevision?: string) =>
      ipcRenderer.invoke('draftRecovery:remove', workspaceId, relativePath, expectedRevision),
    move: (workspaceId: string, fromRelativePath: string, toRelativePath: string, expectedRevision: string) =>
      ipcRenderer.invoke('draftRecovery:move', workspaceId, fromRelativePath, toRelativePath, expectedRevision),
    movePaths: (workspaceId: string, items: { from: string; to: string }[]) =>
      ipcRenderer.invoke('draftRecovery:movePaths', workspaceId, items),
    removePaths: (workspaceId: string, relativePaths: string[]) =>
      ipcRenderer.invoke('draftRecovery:removePaths', workspaceId, relativePaths),
  },
  workspaceAi: {
    get: (workspaceId: string) => ipcRenderer.invoke('workspaceAi:get', workspaceId),
    setDraft: (workspaceId: string, conversationId: string, draft: string) => ipcRenderer.invoke('workspaceAi:setDraft', workspaceId, conversationId, draft),
    set: (workspaceId: string, state: unknown) => ipcRenderer.invoke('workspaceAi:set', workspaceId, state),
  },
  agentMemory: {
    previewCleanup: (selection: import('../shared/types/agent-memory').MemoryCleanupSelection) => ipcRenderer.invoke('agentMemory:cleanup:preview', selection),
    cleanup: (selection: import('../shared/types/agent-memory').MemoryCleanupSelection, token: string) => ipcRenderer.invoke('agentMemory:cleanup:apply', selection, token),
    onChanged: (listener: (event: import('../shared/types/agent-memory').AgentMemoryInvalidation) => void) => {
      const handler = (_: unknown, event: import('../shared/types/agent-memory').AgentMemoryInvalidation) => listener(event)
      ipcRenderer.on('agentMemory:changed', handler)
      return () => ipcRenderer.removeListener('agentMemory:changed', handler)
    },
    listUserHistory: (cursor?: string) => ipcRenderer.invoke('agentMemory:history:list', cursor),
    readUserHistory: (id: string) => ipcRenderer.invoke('agentMemory:history:read', id),
    restoreUserHistory: (id: string, revision: string) => ipcRenderer.invoke('agentMemory:history:restore', id, revision),
    read: (kind: 'soul' | 'user') => ipcRenderer.invoke('agentMemory:read', kind),
    save: (kind: 'soul' | 'user', content: string, revision: string) => ipcRenderer.invoke('agentMemory:save', kind, content, revision),
  },
  workspaceMemory: {
    context: () => ipcRenderer.invoke('workspaceMemory:context'),
    read: (workspaceId: string) => ipcRenderer.invoke('workspaceMemory:read', workspaceId),
    save: (workspaceId: string, content: string, revision: string) => ipcRenderer.invoke('workspaceMemory:save', workspaceId, content, revision),
    readMaintenance: (workspaceId: string) => ipcRenderer.invoke('workspaceMemory:maintenance:read', workspaceId),
    setMaintenance: (workspaceId: string, enabled: boolean) => ipcRenderer.invoke('workspaceMemory:maintenance:set', workspaceId, enabled),
    listHistory: (workspaceId: string, cursor?: string) => ipcRenderer.invoke('workspaceMemory:history:list', workspaceId, cursor),
    readHistory: (workspaceId: string, id: string) => ipcRenderer.invoke('workspaceMemory:history:read', workspaceId, id),
    restoreHistory: (workspaceId: string, id: string, revision: string) => ipcRenderer.invoke('workspaceMemory:history:restore', workspaceId, id, revision),
    previewCleanup: (workspaceId: string, selection: import('../shared/types/agent-memory').MemoryCleanupSelection) => ipcRenderer.invoke('workspaceMemory:cleanup:preview', workspaceId, selection),
    cleanup: (workspaceId: string, selection: import('../shared/types/agent-memory').MemoryCleanupSelection, token: string) => ipcRenderer.invoke('workspaceMemory:cleanup:apply', workspaceId, selection, token),
  },
  appSettings: {
    get: () => ipcRenderer.invoke('appSettings:get'),
    set: (settings: unknown, revision?: number) => ipcRenderer.invoke('appSettings:set', settings, revision),
    patch: (patch: unknown) => ipcRenderer.invoke('appSettings:patch', patch),
    onChanged: (callback: (revision: number) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, revision: number) => callback(revision)
      ipcRenderer.on('appSettings:changed', handler)
      return () => ipcRenderer.removeListener('appSettings:changed', handler)
    },
  },
  noteTemplates: {
    list: () => ipcRenderer.invoke('noteTemplates:list'),
    create: (input: unknown, expectedRevision: number) =>
      ipcRenderer.invoke('noteTemplates:create', input, expectedRevision),
    update: (id: string, input: unknown, expectedRevision: number) =>
      ipcRenderer.invoke('noteTemplates:update', id, input, expectedRevision),
    remove: (id: string, expectedRevision: number) =>
      ipcRenderer.invoke('noteTemplates:remove', id, expectedRevision),
    instantiate: (input: { workspaceId: string; parentDirRelativePath: string; templateId: string }) =>
      ipcRenderer.invoke('noteTemplates:instantiate', input),
  },
  ollama: {
    listModels: (baseUrl: string) => ipcRenderer.invoke('ollama:listModels', baseUrl),
    getChatModelContext: (baseUrl: string, model: string) => ipcRenderer.invoke('ollama:getChatModelContext', baseUrl, model),
    checkInstalled: (baseUrl: string) => ipcRenderer.invoke('ollama:checkInstalled', baseUrl),
    downloadInstaller: () => ipcRenderer.invoke('ollama:downloadInstaller'),
    cancelDownload: () => ipcRenderer.invoke('ollama:cancelDownload'),
    pullModel: (baseUrl: string, model: string) => ipcRenderer.invoke('ollama:pullModel', baseUrl, model),
    cancelPullModel: (model: string) => ipcRenderer.invoke('ollama:cancelPullModel', model),
    deleteModel: (baseUrl: string, model: string) => ipcRenderer.invoke('ollama:deleteModel', baseUrl, model),
    onDownloadProgress: (listener: (payload: OllamaDownloadProgressPayload) => void) => {
      const handler = (_: unknown, payload: OllamaDownloadProgressPayload) => listener(payload);
      ipcRenderer.on('ollama:downloadProgress', handler);
      return () => ipcRenderer.removeListener('ollama:downloadProgress', handler);
    },
    onPullModelProgress: (listener: (payload: OllamaModelPullProgressPayload) => void) => {
      const handler = (_: unknown, payload: OllamaModelPullProgressPayload) => listener(payload);
      ipcRenderer.on('ollama:pullModelProgress', handler);
      return () => ipcRenderer.removeListener('ollama:pullModelProgress', handler);
    },
  },
  rag: {
    health: () => ipcRenderer.invoke('rag:health'),
    status: (workspaceId: string) => ipcRenderer.invoke('rag:status', workspaceId),

    indexStream: {
      start: (requestId: string, workspaceId: string, mode: 'incremental' | 'full' | 'retry_failed' = 'incremental') =>
        ipcRenderer.invoke('rag:indexStream:start', requestId, workspaceId, mode),
      cancel: (requestId: string) => ipcRenderer.invoke('rag:indexStream:cancel', requestId),
      onEvent: (listener: (payload: RagStreamEventPayload) => void) => {
        const handler = (_: unknown, payload: RagStreamEventPayload) => listener(payload);
        ipcRenderer.on('rag:indexStream:event', handler);
        return () => ipcRenderer.removeListener('rag:indexStream:event', handler);
      },
    },
    indexFile: {
      unignore: (workspaceId: string, relativePath: string) => ipcRenderer.invoke('rag:indexFile:unignore', workspaceId, relativePath),
      ignore: (workspaceId: string, relativePath: string) => ipcRenderer.invoke('rag:indexFile:ignore', workspaceId, relativePath),
      reindex: (workspaceId: string, relativePath: string) => ipcRenderer.invoke('rag:indexFile:reindex', workspaceId, relativePath),
      chunks: (workspaceId: string, relativePath: string) => ipcRenderer.invoke('rag:indexFile:chunks', workspaceId, relativePath),
      delete: (workspaceId: string, relativePath: string) => ipcRenderer.invoke('rag:indexFile:delete', workspaceId, relativePath),
    },
    deleteIndex: (workspaceId: string) => ipcRenderer.invoke('rag:index:delete', workspaceId),
  },
  agent: {
    generateConversationTitle: (userText: string, assistantText: string) =>
      ipcRenderer.invoke('agent:generateConversationTitle', userText, assistantText),
    getRun: (workspaceId: string, runId: string) => ipcRenderer.invoke('agent:ledger:getRun', workspaceId, runId),
    getRuns: (workspaceId: string, runIds: string[]) => ipcRenderer.invoke('agent:ledger:getRuns', workspaceId, runIds),
    resumeRun: (requestId: string, workspaceId: string, parentRunId: string) => ipcRenderer.invoke('agent:runStream:resume', requestId, workspaceId, parentRunId),
    summarizeConversation: (messages: RagChatMessagePayload[], maxChars: number) =>
      ipcRenderer.invoke('agent:summarizeConversation', messages, maxChars),
    listApprovals: (workspaceId: string) => ipcRenderer.invoke('agent:approvals:list', workspaceId),
    resolveApproval: (workspaceId: string, approvalId: string, approved: boolean) =>
      ipcRenderer.invoke('agent:approval:resolve', workspaceId, approvalId, approved),
    runStream: {
      start: (requestId: string, workspaceId: string, options: AgentRunOptionsPayload) =>
        ipcRenderer.invoke('agent:runStream:start', requestId, workspaceId, options),
      cancel: (requestId: string) => ipcRenderer.invoke('agent:runStream:cancel', requestId),
      onEvent: (listener: (payload: AgentStreamEventPayload) => void) => {
        const handler = (_: unknown, payload: AgentStreamEventPayload) => listener(payload);
        ipcRenderer.on('agent:runStream:event', handler);
        return () => ipcRenderer.removeListener('agent:runStream:event', handler);
      },
    },
  },
  fs: {
    readAgentReference: (workspaceId: string, relativePath: string, purpose?: 'link-preview') =>
      ipcRenderer.invoke('fs:readAgentReference', workspaceId, relativePath, purpose),
    copyWorkspaceFileReferences: (workspaceId: string, paths: string[]) =>
      ipcRenderer.invoke('fs:copyWorkspaceFileReferences', workspaceId, paths),
    readAgentClipboardReferences: (workspaceId: string, limit: number) =>
      ipcRenderer.invoke('fs:readAgentClipboardReferences', workspaceId, limit),
    listDir: (workspaceId: string, dirRelativePath: string) => ipcRenderer.invoke('fs:listDir', workspaceId, dirRelativePath),
    listNotes: (workspaceId: string, options?: { watchDirectories?: boolean; includeCreatedAt?: boolean }) => ipcRenderer.invoke('fs:listNotes', workspaceId, options),
    createFolder: (workspaceId: string, parentDirRelativePath: string, name: string) =>
      ipcRenderer.invoke('fs:createFolder', workspaceId, parentDirRelativePath, name),
    createFile: (workspaceId: string, parentDirRelativePath: string, name: string) =>
      ipcRenderer.invoke('fs:createFile', workspaceId, parentDirRelativePath, name),
    rename: (workspaceId: string, targetRelativePath: string, newName: string) =>
      ipcRenderer.invoke('fs:rename', workspaceId, targetRelativePath, newName),
    move: (workspaceId: string, fromRelativePath: string, toRelativePath: string) =>
      ipcRenderer.invoke('fs:move', workspaceId, fromRelativePath, toRelativePath),
    copyExternal: (workspaceId: string, sourcePaths: string[], targetDirRelativePath: string) =>
      ipcRenderer.invoke('fs:copyExternal', workspaceId, sourcePaths, targetDirRelativePath),
    copyEntries: (workspaceId: string, fromRelativePaths: string[], targetDirRelativePath: string) =>
      ipcRenderer.invoke('fs:copyEntries', workspaceId, fromRelativePaths, targetDirRelativePath),
    clipboardReadFiles: () => ipcRenderer.invoke('fs:clipboardReadFiles'),
    clipboardPasteImage: (workspaceId: string, targetDirRelativePath: string) =>
      ipcRenderer.invoke('fs:clipboardPasteImage', workspaceId, targetDirRelativePath),
    importImage: (workspaceId: string, noteRelativePath: string, sourceFilePath: string) =>
      ipcRenderer.invoke('fs:importImage', workspaceId, noteRelativePath, sourceFilePath),
    importClipboardImage: (workspaceId: string, noteRelativePath: string) =>
      ipcRenderer.invoke('fs:importClipboardImage', workspaceId, noteRelativePath),
    delete: (workspaceId: string, targetRelativePath: string) =>
      ipcRenderer.invoke('fs:delete', workspaceId, targetRelativePath),
    restore: (workspaceId: string, trashRelativePath: string, restoreToRelativePath: string) =>
      ipcRenderer.invoke('fs:restore', workspaceId, trashRelativePath, restoreToRelativePath),
    emptyTrash: (workspaceId: string) => ipcRenderer.invoke('fs:emptyTrash', workspaceId),
    listTrash: (workspaceId: string) => ipcRenderer.invoke('fs:listTrash', workspaceId),
    watchStart: (workspaceId: string) => ipcRenderer.invoke('fs:watchStart', workspaceId),
    watchAdd: (workspaceId: string, dirRelativePaths: string[]) => ipcRenderer.invoke('fs:watchAdd', workspaceId, dirRelativePaths),
    watchStop: (workspaceId: string) => ipcRenderer.invoke('fs:watchStop', workspaceId),
    showItemInFolder: (workspaceId: string, relativePath: string) => ipcRenderer.invoke('fs:showItemInFolder', workspaceId, relativePath),
    onEvent: (listener: (payload: FsEventPayload) => void) => {
      const handler = (_: unknown, payload: FsEventPayload) => listener(payload);
      ipcRenderer.on('fs:event', handler);
      return () => ipcRenderer.removeListener('fs:event', handler);
    },
    isFile: (workspaceId: string, targetRelativePath: string, strictWorkspace?: boolean) => ipcRenderer.invoke('fs:isFile', workspaceId, targetRelativePath, strictWorkspace),
  },
  window: {
    close: () => ipcRenderer.invoke('window:close'),
    beginClose: () => ipcRenderer.invoke('window:beginClose'),
    cancelClose: () => ipcRenderer.invoke('window:cancelClose'),
    minimize: () => ipcRenderer.invoke('window:minimize'),
    toggleMaximize: () => ipcRenderer.invoke('window:toggleMaximize'),
    openWorkspace: (workspaceId: string) => ipcRenderer.invoke('window:openWorkspace', workspaceId),
    onPrepareClose: (callback: () => void) => {
      ipcRenderer.on('window:prepare-close', callback)
      return () => ipcRenderer.removeAllListeners('window:prepare-close')
    },
  },
});
