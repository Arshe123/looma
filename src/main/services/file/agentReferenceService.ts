import { constants } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { TextDecoder } from 'node:util'
import type { Result } from '../../../shared/types/Result'
import { AGENT_REFERENCE_MAX_BYTES, type AgentReference } from '../../../shared/utils/agent-references'

const unavailable = { success: false, error: 'Unable to read workspace note' }
const NOTE_OPEN_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)

function isVisibleNotePath(relativePath: string): boolean {
  if (typeof relativePath !== 'string' || !relativePath || relativePath.includes('\0') ||
      path.isAbsolute(relativePath) || path.win32.isAbsolute(relativePath) || /^[a-z]:/i.test(relativePath)) return false

  const parts = relativePath.split(process.platform === 'win32' ? /[/\\]/ : '/')
  if (parts.some(part => !part || part.startsWith('.') ||
      (process.platform === 'win32' && (part.includes(':') || /[. ]$/.test(part))))) return false

  const extension = path.extname(relativePath).toLowerCase()
  return extension === '.md' || extension === '.txt'
}

export async function readAgentReference(workspacePath: string, relativePath: string, purpose?: 'link-preview'): Promise<Result<{ text: string; preview: boolean }>> {
  if (!isVisibleNotePath(relativePath)) return unavailable

  try {
    const root = await fs.realpath(workspacePath)
    const target = await fs.realpath(path.join(root, relativePath))
    if (!isVisibleNotePath(path.relative(root, target))) return unavailable
    return await readSnapshot(target, purpose === 'link-preview' ? 256 * 1024 : AGENT_REFERENCE_MAX_BYTES)
  } catch {
    return unavailable
  }
}

/** Only called with absolute paths obtained from the native clipboard in main. */
export async function readClipboardAgentAttachment(source: string): Promise<Extract<AgentReference, { kind: 'attachment' }> | undefined> {
  const name = path.basename(source)
  if (!path.isAbsolute(source) || name.length > 255 || /[/\\\0]/.test(name) || !/\.(md|txt)$/i.test(name)) return
  try {
    if (!(await fs.lstat(source)).isFile()) return
    const result = await readSnapshot(await fs.realpath(source))
    if (result.success && result.data) return { kind: 'attachment', name, ...result.data }
  } catch { /* Unreadable clipboard entries are skipped. */ }
}

async function readSnapshot(target: string, maxBytes = AGENT_REFERENCE_MAX_BYTES): Promise<Result<{ text: string; preview: boolean }>> {
  try {
    const expected = await fs.lstat(target, { bigint: true })
    if (!expected.isFile()) return unavailable

    const file = await fs.open(target, NOTE_OPEN_FLAGS)
    try {
      // Check the opened file's identity and recheck the canonical target before reading.
      const opened = await file.stat({ bigint: true })
      if (!opened.isFile() || opened.dev !== expected.dev || opened.ino !== expected.ino ||
          await fs.realpath(target) !== target) return unavailable

      // Read one extra byte to distinguish exact size from clipping, without relying on stat size.
      const buffer = Buffer.alloc(maxBytes + 1)
      let bytes = 0
      while (bytes < buffer.length) {
        const { bytesRead } = await file.read(buffer, bytes, buffer.length - bytes, bytes)
        if (bytesRead === 0) break
        bytes += bytesRead
      }
      const preview = bytes > maxBytes
      // Streaming decode leaves an incomplete trailing code point unflushed when clipped.
      const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
        .decode(buffer.subarray(0, Math.min(bytes, maxBytes)), { stream: preview })
      return { success: true, data: { text, preview } }
    } finally {
      await file.close()
    }
  } catch {
    return unavailable
  }
}