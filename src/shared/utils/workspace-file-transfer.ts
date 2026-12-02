export const WORKSPACE_FILE_DRAG_TYPE = 'application/x-looma-workspace-files'
const MAX_TRANSFER_LENGTH = 256 * 1024

export type WorkspaceFileTransfer = { workspaceId: string; paths: string[] }

export function parseWorkspaceFileTransfer(raw: string): WorkspaceFileTransfer | undefined {
  if (!raw || raw.length > MAX_TRANSFER_LENGTH) return
  try {
    const { workspaceId, paths } = JSON.parse(raw) as Partial<WorkspaceFileTransfer>
    if (typeof workspaceId !== 'string' || !workspaceId || workspaceId.length > 256 || !Array.isArray(paths) || !paths.length) return
    if (!paths.every(path => typeof path === 'string' && path.length <= 4096 && !/[:\\\0]/.test(path)
      && path.split('/').every(part => part && part !== '.' && part !== '..'))) return
    return { workspaceId, paths: [...new Set(paths)] }
  } catch { /* Not a Looma file transfer. */ }
}

export const workspaceFileClipboardHtml = (transfer: WorkspaceFileTransfer) =>
  `<span data-looma-workspace-files="${encodeURIComponent(JSON.stringify(transfer))}">Looma</span>`

export function readWorkspaceFileClipboardHtml(html: string) {
  if (html.length > MAX_TRANSFER_LENGTH * 3) return
  const marker = /<span\b[^>]*\sdata-looma-workspace-files="([^"]+)"/i.exec(html)?.[1]
  if (!marker) return
  try { return parseWorkspaceFileTransfer(decodeURIComponent(marker)) } catch { return undefined }
}
