import type { BigIntStats } from 'node:fs'
import fs, { type FileHandle } from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { TextDecoder } from 'node:util'
import type { Result } from '../../../shared/types/Result'
import type { TextWindow, TextWindowVersion, TextBytePatch } from '../../../shared/types/text-viewport'
import { withFileWriteLock } from './fileWriteLock'
import { ViewportOutlineScanner } from './viewportOutlineScanner'
import type { MarkdownOutlineItem } from '../../../shared/types/MarkdownOutlineItem'

const MAX_WINDOW = 1024 * 1024
const COPY_BYTES = 256 * 1024
const MAX_PATCHES = 1024
const MAX_INSERT_BYTES = 4 * MAX_WINDOW
const conflict = { success: false, errorCode: 'FILE_CHANGED_ON_DISK', error: '文件已在磁盘上发生变化，已停止读写。' } as const
const invalidPatch = { success: false, errorCode: 'INVALID_TEXT_PATCH', error: '修改范围或文本无效，未保存。' } as const
const unsupported = { success: false, errorCode: 'UNSUPPORTED_TEXT_ENCODING', error: '此文件不是受支持的 UTF-8 文本，未修改原文件。' } as const
const emptyBlocked = { success: false, errorCode: 'EMPTY_FILE_WRITE_BLOCKED', error: '已阻止将非空文件保存为空文件。' } as const
const isOffset = (n: number) => Number.isSafeInteger(n) && n >= 0
const isContinuation = (byte: number) => (byte & 0xc0) === 0x80
const decoder = () => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const revisionOf = (stat: BigIntStats) => [stat.dev, stat.ino, stat.birthtimeNs, stat.size, stat.mtimeNs, stat.ctimeNs].join(':')
const versionOf = (stat: BigIntStats): TextWindowVersion => ({ revision: revisionOf(stat), totalBytes: Number(stat.size) })

// Path and handle stat can report different device IDs on Windows. Use path
// stat for path identity, handle stat for the version returned to the caller.
const stillCurrent = async (file: string, handle: FileHandle, initialPath: BigIntStats, initial: BigIntStats) => {
  const latestPath = await fs.lstat(file, { bigint: true }).catch(() => undefined)
  return latestPath?.isFile() && revisionOf(latestPath) === revisionOf(initialPath)
    && revisionOf(await handle.stat({ bigint: true })) === revisionOf(initial)
}

async function openSnapshot(file: string) {
  const pathStat = await fs.lstat(file, { bigint: true })
  if (!pathStat.isFile()) return null
  const handle = await fs.open(file, 'r')
  try {
    const stat = await handle.stat({ bigint: true })
    if (stat.isFile() && isOffset(Number(stat.size)) && stat.ino === pathStat.ino
      && stat.birthtimeNs === pathStat.birthtimeNs && stat.size === pathStat.size
      && stat.mtimeNs === pathStat.mtimeNs && stat.ctimeNs === pathStat.ctimeNs
      && await stillCurrent(file, handle, pathStat, stat)) return { handle, pathStat, stat }
  } catch (error) {
    await handle.close()
    throw error
  }
  await handle.close()
  return null
}

async function readExactly(file: FileHandle, buffer: Buffer, length: number, at: number) {
  let read = 0
  while (read < length) {
    const { bytesRead } = await file.read(buffer, read, length - read, at + read)
    if (!bytesRead) return false
    read += bytesRead
  }
  return true
}

// Use a small margin to align both ends without a scan to the beginning.
function alignLeft(buffer: Buffer, at: number) {
  let index = at
  while (index > 0 && at - index < 3 && isContinuation(buffer[index])) index--
  if (index > 0 && buffer[index - 1] === 13 && buffer[index] === 10) index--
  return index
}

function alignRight(buffer: Buffer, at: number) {
  let index = at
  while (index < buffer.length && index - at < 3 && isContinuation(buffer[index])) index++
  if (index < buffer.length && buffer[index - 1] === 13 && buffer[index] === 10) index++
  return index
}

export async function readTextWindow(file: string, offset: number, length: number, expectedRevision?: string): Promise<Result<TextWindow>> {
  if (!isOffset(offset) || !isOffset(length) || !length || length > MAX_WINDOW) {
    return { success: false, errorCode: 'INVALID_TEXT_WINDOW', error: '读取范围无效。' }
  }
  try {
    const snapshot = await openSnapshot(file)
    if (!snapshot) return conflict
    const { handle, pathStat, stat } = snapshot
    try {
      const version = versionOf(stat)
      if (expectedRevision !== undefined && version.revision !== expectedRevision) return conflict
      const start = Math.min(offset, version.totalBytes)
      const end = start + Math.min(length, version.totalBytes - start)
      const base = Math.max(0, start - 4)
      const buffer = Buffer.allocUnsafe(Math.min(version.totalBytes - end, 4) + end - base)
      if (!await readExactly(handle, buffer, buffer.length, base) || !await stillCurrent(file, handle, pathStat, stat)) return conflict
      const from = alignLeft(buffer, start - base)
      const to = alignRight(buffer, end - base)
      const bytes = buffer.subarray(from, to)
      if (bytes.includes(0)) return unsupported
      try {
        const content = decoder().decode(bytes)
        const nextOffset = base + to
        return { success: true, data: { ...version, content, offset: base + from, nextOffset, done: nextOffset === version.totalBytes } }
      } catch {
        return unsupported
      }
    } finally {
      await handle.close()
    }
  } catch {
    return { success: false, error: '无法读取文件片段。' }
  }
}

const outlineCache = new Map<string, { revision: string; items: MarkdownOutlineItem[] }>()

export async function readTextOutline(file: string, revision: string): Promise<Result<MarkdownOutlineItem[]>> {
  try {
    const snapshot = await openSnapshot(file)
    if (!snapshot) return conflict
    const { handle, pathStat, stat } = snapshot
    try {
      const version = versionOf(stat)
      if (version.revision !== revision) return conflict
      const cached = outlineCache.get(file)
      if (cached?.revision === revision) return { success: true, data: cached.items }
      const scanner = new ViewportOutlineScanner()
      const utf8 = decoder()
      const buffer = Buffer.allocUnsafe(COPY_BYTES)
      for (let offset = 0; offset < version.totalBytes; offset += buffer.length) {
        const length = Math.min(buffer.length, version.totalBytes - offset)
        if (!await readExactly(handle, buffer, length, offset)) return conflict
        const bytes = buffer.subarray(0, length)
        if (bytes.includes(0)) return unsupported
        try { utf8.decode(bytes, { stream: true }) } catch { return unsupported }
        scanner.push(bytes)
      }
      try { utf8.decode() } catch { return unsupported }
      const items = scanner.finish()
      if (!await stillCurrent(file, handle, pathStat, stat)) return conflict
      outlineCache.delete(file)
      const oldest = outlineCache.keys().next().value
      if (outlineCache.size >= 3 && oldest !== undefined) outlineCache.delete(oldest)
      outlineCache.set(file, { revision, items })
      return { success: true, data: items }
    } finally {
      await handle.close()
    }
  } catch (error) {
    return { success: false, error: error instanceof RangeError ? error.message : '无法生成大文件大纲。' }
  }
}

async function isBoundary(handle: FileHandle, at: number, size: number) {
  if (at === 0 || at === size) return true
  const bytes = Buffer.allocUnsafe(2)
  return await readExactly(handle, bytes, 2, at - 1)
    && !isContinuation(bytes[1]) && !(bytes[0] === 13 && bytes[1] === 10)
}

function preparePatches(patches: readonly TextBytePatch[], size: number) {
  if (!Array.isArray(patches) || patches.length > MAX_PATCHES) return null
  let previous = 0, inserted = 0, removed = 0
  const prepared: { from: number; to: number; bytes: Buffer }[] = []
  for (const patch of patches) {
    if (!patch || !isOffset(patch.from) || !isOffset(patch.to) || patch.from < previous
      || patch.to < patch.from || patch.to > size || typeof patch.insert !== 'string'
      || patch.insert.length > MAX_INSERT_BYTES || patch.insert.includes('\0')) return null
    inserted += Buffer.byteLength(patch.insert)
    if (inserted > MAX_INSERT_BYTES) return null
    const bytes = Buffer.from(patch.insert)
    if (bytes.toString('utf8') !== patch.insert) return null // No unpaired surrogates.
    if (patch.from !== patch.to || bytes.length) prepared.push({ from: patch.from, to: patch.to, bytes })
    removed += patch.to - patch.from
    previous = patch.to
  }
  return { prepared, outputSize: size - removed + inserted }
}

async function writeExactly(handle: FileHandle, bytes: Buffer) {
  let offset = 0
  while (offset < bytes.length) {
    const { bytesWritten } = await handle.write(bytes, offset, bytes.length - offset, null)
    if (!bytesWritten) throw new Error('未能继续写入临时文件')
    offset += bytesWritten
  }
}

export async function writeTextPatches(file: string, expectedRevision: string, patches: readonly TextBytePatch[]): Promise<Result<TextWindowVersion>> {
  if (typeof file !== 'string' || typeof expectedRevision !== 'string') return invalidPatch
  return withFileWriteLock(file, async () => {
    let source: FileHandle | undefined
    let out: FileHandle | undefined
    let temporary: string | undefined
    try {
      const snapshot = await openSnapshot(file)
      if (!snapshot) return conflict
      const { stat, pathStat, handle } = snapshot
      source = handle
      const version = versionOf(stat)
      if (version.revision !== expectedRevision) return conflict
      const changes = preparePatches(patches, version.totalBytes)
      if (!changes) return invalidPatch
      const { prepared, outputSize } = changes
      if (!prepared.length) return { success: true, data: version }
      if (!outputSize && version.totalBytes) return emptyBlocked
      for (const { from, to } of prepared) {
        if (!await isBoundary(source, from, version.totalBytes) || !await isBoundary(source, to, version.totalBytes)) return invalidPatch
      }

      const target = path.join(path.dirname(file), `.${randomUUID()}.looma-tmp`)
      const output = await fs.open(target, 'wx', 0o600)
      temporary = target
      out = output
      const buffer = Buffer.allocUnsafe(COPY_BYTES)
      const utf8 = decoder()
      let cursor = 0
      // Validate even bytes explicitly removed by patches, just like the normal
      // save path. Keep a streaming decoder across buffer and patch boundaries.
      const consume = async (end: number, copy: boolean) => {
        while (cursor < end) {
          const length = Math.min(end - cursor, buffer.length)
          if (!await readExactly(handle, buffer, length, cursor)) return conflict
          const bytes = buffer.subarray(0, length)
          if (bytes.includes(0)) return unsupported
          try { utf8.decode(bytes, { stream: true }) } catch { return unsupported }
          if (copy) await writeExactly(output, bytes)
          cursor += length
        }
      }
      for (const { from, to, bytes } of prepared) {
        const copyError = await consume(from, true)
        if (copyError) return copyError
        const skipError = await consume(to, false)
        if (skipError) return skipError
        await writeExactly(output, bytes)
      }
      const tailError = await consume(version.totalBytes, true)
      if (tailError) return tailError
      try { utf8.decode() } catch { return unsupported }
      await output.chmod(Number(stat.mode) & 0o777)
      await output.sync()
      const savedStat = await output.stat({ bigint: true })
      await output.close()
      out = undefined
      if (!await stillCurrent(file, source, pathStat, stat)) return conflict
      await source.close()
      source = undefined
      await fs.rename(target, file)
      temporary = undefined
      const committed = await openSnapshot(file)
      if (!committed) return conflict
      try {
        if (committed.stat.ino !== savedStat.ino || committed.stat.birthtimeNs !== savedStat.birthtimeNs || committed.stat.mtimeNs !== savedStat.mtimeNs || committed.stat.size !== savedStat.size) return conflict
        return { success: true, data: versionOf(committed.stat) }
      } finally {
        await committed.handle.close()
      }
    } catch {
      return { success: false, error: '无法保存文件片段。' }
    } finally {
      await out?.close().catch(() => {})
      await source?.close().catch(() => {})
      if (temporary) await fs.rm(temporary, { force: true }).catch(() => {})
    }
  })
}
