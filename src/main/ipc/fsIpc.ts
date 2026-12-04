import { clipboard, ipcMain, shell } from 'electron';
import { getWorkspacePathById } from './workspaceIpc';
import { fileSystemService, fileWatchService } from '../services/file/fileSystemService';
import path from 'path';
import { getWindowWorkspace } from '../services/workspace/windowWorkspaceContext';
import { readAgentReference, readClipboardAgentAttachment } from '../services/file/agentReferenceService';
import { AGENT_REFERENCE_MAX_COUNT } from '../../shared/utils/agent-references';
import { parseWorkspaceFileTransfer, readWorkspaceFileClipboardHtml, workspaceFileClipboardHtml } from '../../shared/utils/workspace-file-transfer';

ipcMain.handle('fs:readAgentReference', async (event, workspaceId: string, relativePath: string, purpose?: 'link-preview') => {
  const ownsWorkspace = () => typeof workspaceId === 'string' && !!workspaceId && getWindowWorkspace(event.sender) === workspaceId;
  const wrongWorkspace = { success: false, error: 'Window does not own this workspace' };
  if (!ownsWorkspace()) return wrongWorkspace;
  const workspacePath = await getWorkspacePathById(workspaceId);
  if (!ownsWorkspace()) return wrongWorkspace;
  if (!workspacePath) return { success: false, error: 'Workspace not found' };
  const result = await readAgentReference(workspacePath, relativePath, purpose);
  return ownsWorkspace() ? result : wrongWorkspace;
});

ipcMain.handle('fs:copyWorkspaceFileReferences', (event, workspaceId: string, paths: unknown) => {
  if (!workspaceId || getWindowWorkspace(event.sender) !== workspaceId || !Array.isArray(paths)) return { success: false };
  const transfer = parseWorkspaceFileTransfer(JSON.stringify({ workspaceId, paths }));
  if (!transfer) return { success: false };
  clipboard.write({ text: transfer.paths.join('\n'), html: workspaceFileClipboardHtml(transfer) });
  return { success: true };
});

ipcMain.handle('fs:readAgentClipboardReferences', async (event, workspaceId: string, limit: number) => {
  const ownsWorkspace = () => !!workspaceId && getWindowWorkspace(event.sender) === workspaceId;
  if (!ownsWorkspace() || !Number.isSafeInteger(limit) || limit < 1 || limit > AGENT_REFERENCE_MAX_COUNT) return { success: false };
  const transfer = readWorkspaceFileClipboardHtml(clipboard.readHTML());
  if (transfer) {
    const rejected = { success: true, data: { references: [], rejected: true } };
    if (transfer.workspaceId !== workspaceId) return rejected;
    const root = await getWorkspacePathById(workspaceId);
    if (!ownsWorkspace()) return { success: false };
    if (!root) return rejected;
    const read = await Promise.all(transfer.paths.slice(0, limit).map(async path => {
      const result = await readAgentReference(root, path);
      return result.success && result.data ? { kind: 'file' as const, path, ...result.data } : undefined;
    }));
    if (!ownsWorkspace()) return { success: false };
    const references = read.filter(value => value !== undefined);
    return { success: true, data: { references, rejected: references.length < transfer.paths.length } };
  }
  const copied = await fileSystemService.readClipboardFilePaths();
  if (!ownsWorkspace()) return { success: false };
  const paths = copied.success ? copied.data ?? [] : [];
  const read = await Promise.all(paths.slice(0, limit).map(readClipboardAgentAttachment));
  if (!ownsWorkspace()) return { success: false };
  const references = read.filter(value => value !== undefined);
  return { success: true, data: { references, rejected: references.length < paths.length } };
});

ipcMain.handle('fs:listDir', async (_, workspaceId: string, dirRelativePath: string) => {
  const workspacePath = await getWorkspacePathById(workspaceId);
  if (!workspacePath) return { success: false, error: 'Workspace not found' };
  return await fileSystemService.listDir(workspacePath, dirRelativePath);
});

ipcMain.handle('fs:listNotes', async (event, workspaceId: string, options?: { watchDirectories?: boolean; includeCreatedAt?: boolean }) => {
  const workspacePath = await getWorkspacePathById(workspaceId);
  if (!workspacePath) return { success: false, error: 'Workspace not found' };
  const directories: string[] = [];
  const result = await fileSystemService.listNotes(workspacePath, options?.watchDirectories === true
    ? relativePath => { directories.push(relativePath); } : undefined, options?.includeCreatedAt === true);
  // Include empty directories: their first note must appear without refreshing
  // the graph or expanding the corresponding directory in the ordinary file tree.
  if (options?.watchDirectories === true && !event.sender.isDestroyed() && getWindowWorkspace(event.sender) === workspaceId) {
    fileWatchService.add(workspaceId, workspacePath, event.sender, directories);
  }
  return result;
});

ipcMain.handle('fs:createFolder', async (_, workspaceId: string, parentDirRelativePath: string, name: string) => {
  const workspacePath = await getWorkspacePathById(workspaceId);
  if (!workspacePath) return { success: false, error: 'Workspace not found' };
  return await fileSystemService.createFolder(workspacePath, parentDirRelativePath, name);
});

ipcMain.handle('fs:createFile', async (_, workspaceId: string, parentDirRelativePath: string, name: string) => {
  const workspacePath = await getWorkspacePathById(workspaceId);
  if (!workspacePath) return { success: false, error: 'Workspace not found' };
  return await fileSystemService.createFile(workspacePath, parentDirRelativePath, name);
});

ipcMain.handle('fs:rename', async (_, workspaceId: string, targetRelativePath: string, newName: string) => {  
  const workspacePath = await getWorkspacePathById(workspaceId);
  if (!workspacePath) return { success: false, error: 'Workspace not found' };
  return await fileSystemService.rename(workspacePath, targetRelativePath, newName);
});

ipcMain.handle('fs:move', async (_, workspaceId: string, fromRelativePath: string, toRelativePath: string) => {
  const workspacePath = await getWorkspacePathById(workspaceId);
  if (!workspacePath) return { success: false, error: 'Workspace not found' };
  return await fileSystemService.move(workspacePath, fromRelativePath, toRelativePath);
});

ipcMain.handle('fs:copyExternal', async (_, workspaceId: string, sourcePaths: string[], targetDirRelativePath: string) => {
  const workspacePath = await getWorkspacePathById(workspaceId);
  if (!workspacePath) return { success: false, error: 'Workspace not found' };
  return await fileSystemService.copyExternalEntries(workspacePath, sourcePaths, targetDirRelativePath);
});

ipcMain.handle('fs:copyEntries', async (_, workspaceId: string, fromRelativePaths: string[], targetDirRelativePath: string) => {
  const workspacePath = await getWorkspacePathById(workspaceId);
  if (!workspacePath) return { success: false, error: 'Workspace not found' };
  return await fileSystemService.copyEntries(workspacePath, fromRelativePaths, targetDirRelativePath);
});

ipcMain.handle('fs:clipboardReadFiles', async () => {
  return await fileSystemService.readClipboardFilePaths();
});

ipcMain.handle('fs:clipboardPasteImage', async (_, workspaceId: string, targetDirRelativePath: string) => {
  const workspacePath = await getWorkspacePathById(workspaceId);
  if (!workspacePath) return { success: false, error: 'Workspace not found' };
  return await fileSystemService.pasteClipboardImage(workspacePath, targetDirRelativePath);
});

ipcMain.handle('fs:importImage', async (_, workspaceId: string, noteRelativePath: string, sourceFilePath: string) => {
  const workspacePath = await getWorkspacePathById(workspaceId);
  if (!workspacePath) return { success: false, error: 'Workspace not found' };
  return await fileSystemService.importImageToNoteAssets(workspacePath, noteRelativePath, sourceFilePath);
});

ipcMain.handle('fs:importClipboardImage', async (_, workspaceId: string, noteRelativePath: string) => {
  const workspacePath = await getWorkspacePathById(workspaceId);
  if (!workspacePath) return { success: false, error: 'Workspace not found' };
  return await fileSystemService.importClipboardImageToNoteAssets(workspacePath, noteRelativePath);
});

ipcMain.handle('fs:delete', async (_, workspaceId: string, targetRelativePath: string) => {
  const workspacePath = await getWorkspacePathById(workspaceId);
  if (!workspacePath) return { success: false, error: 'Workspace not found' };
  return await fileSystemService.softDelete(workspaceId, workspacePath, targetRelativePath);
});

ipcMain.handle('fs:restore', async (_, workspaceId: string, trashRelativePath: string, restoreToRelativePath: string) => {
  const workspacePath = await getWorkspacePathById(workspaceId);
  if (!workspacePath) return { success: false, error: 'Workspace not found' };
  return await fileSystemService.restoreFromTrash(workspaceId, workspacePath, trashRelativePath, restoreToRelativePath);
});

ipcMain.handle('fs:emptyTrash', async (_, workspaceId: string) => {
  return await fileSystemService.emptyTrash(workspaceId);
});

ipcMain.handle('fs:listTrash', async (_, workspaceId: string) => {
  return await fileSystemService.listTrash(workspaceId);
});

ipcMain.handle('fs:watchStart', async (event, workspaceId: string) => {
  const workspacePath = await getWorkspacePathById(workspaceId);
  if (!workspacePath) return { success: false, error: 'Workspace not found' };
  fileWatchService.start(workspaceId, workspacePath, event.sender);
  return { success: true };
});

ipcMain.handle('fs:watchAdd', async (event, workspaceId: string, dirRelativePaths: string[]) => {
  const workspacePath = await getWorkspacePathById(workspaceId);
  if (!workspacePath) return { success: false, error: 'Workspace not found' };
  const paths = Array.isArray(dirRelativePaths) ? dirRelativePaths : [];
  fileWatchService.add(workspaceId, workspacePath, event.sender, paths);
  return { success: true };
});

ipcMain.handle('fs:watchStop', async (event, _workspaceId: string) => {
  await fileWatchService.stop(event.sender);
  return { success: true };
});

ipcMain.handle('fs:showItemInFolder', async (_, workspaceId: string, relativePath: string) => {
  const workspacePath = await getWorkspacePathById(workspaceId);
  if (!workspacePath) return { success: false, error: 'Workspace not found' };
  const fullPath = path.join(workspacePath, relativePath);
  shell.showItemInFolder(fullPath);
  return { success: true };
});

ipcMain.handle('fs:isFile', async (_, workspaceId: string, targetRelativePath: string, strictWorkspace?: boolean) => {
  const workspacePath = await getWorkspacePathById(workspaceId);
  if (!workspacePath) return { success: false, error: 'Workspace not found' };
  return await fileSystemService.isFile(workspacePath, targetRelativePath, strictWorkspace === true);
});
