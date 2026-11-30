import { app, shell, clipboard } from 'electron'
import chokidar, { type FSWatcher } from 'chokidar'
import fs from 'fs/promises'
import path from 'path'
import { createHash, randomUUID } from 'crypto'
import type { WebContents } from 'electron'
import type { Result } from '../../../shared/types/Result'
import { withFileWriteLock } from './fileWriteLock'
import { fileService } from './fileService'
import { readRegularFileIdentity, sameFileIdentity, type FileIdentity } from './fileIdentity'

export type WatchState = {
  workspacePath: string
  watcher: FSWatcher
  watchedTargets: Set<string>
  pendingEditorWrites: Map<string, PendingEditorWrite>
}

type PendingEditorWrite = {
  token: string
  expectedSha256: string
  expiresAt: number
}

export interface AgentFileProposal {
  path: string
  operation: 'create' | 'update'
  unified_diff: string
  expected_sha256: string | null
  proposed_sha256: string
  proposed_content: string
}

export interface AgentFileApplyResult {
  path: string
  operation: 'create' | 'update'
  sha256: string
}

interface FsEntry {
  name: string
  relativePath: string
  isDirectory: boolean
  size: number
  mtimeMs: number
  birthtimeMs: number
}

export interface ExternalCopyEntry {
  name: string
  relativePath: string
  isDirectory: boolean
}

export interface TrashEntryInfo {
  trashRelativePath: string
  originalName: string
  restoreTo: string
  size: number
  deletedAtMs: number
  isDirectory: boolean
}

export type CreatedFileTransaction = {
  relativePath: string
  absolutePath: string
  dev: number | bigint
  ino: number | bigint
  birthtimeMs: number | bigint
}

const toPosix = (p: string) => p.split(path.sep).join('/')

const resolveInWorkspace = (workspacePath: string, relativePath: string) => {
  const root = path.resolve(workspacePath)
  const target = path.resolve(root, relativePath)
  if (target === root) return { ok: true as const, root, target }
  if (!target.startsWith(root + path.sep)) return { ok: false as const, error: '这不是工作空间内的路径' }
  return { ok: true as const, root, target }
}

const MAX_AGENT_PATCH_BYTES = 200_000
const sha256 = (value: Buffer) => createHash('sha256').update(value).digest('hex')
const isWithin = (root: string, target: string) => target === root || target.startsWith(root + path.sep)

const validateAgentRelativePath = (relativePath: string) => {
  if (!relativePath || relativePath.includes('\0') || path.isAbsolute(relativePath) || /^[A-Za-z]:/.test(relativePath) || /^[/\\]{2}/.test(relativePath)) {
    throw new Error('无效的工作空间相对路径')
  }
  const parts = relativePath.replace(/\\/g, '/').split('/')
  const reserved = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i
  if (parts.some((part) => !part || part === '.' || part === '..' || part.includes(':')
    || part.endsWith('.') || part.endsWith(' ') || part.toLowerCase() === '.looma' || reserved.test(part))) {
    throw new Error('路径包含不允许的目录段')
  }
  return parts
}

const assertNoLinksOrReparsePoints = async (root: string, parts: string[]) => {
  let current = root
  for (const part of parts) {
    current = path.join(current, part)
    try {
      const stats = await fs.lstat(current)
      if (stats.isSymbolicLink() || (!stats.isFile() && !stats.isDirectory())) {
        throw new Error('Agent 文件操作不允许经过链接或特殊文件')
      }
    } catch (error: any) {
      if (error?.code === 'ENOENT') break
      throw error
    }
  }
}

const applyAgentFileProposalUnlocked = async (
  workspacePath: string,
  proposal: AgentFileProposal,
): Promise<Result<AgentFileApplyResult>> => {
  let tempPath = ''
  try {
    if (!proposal || !['create', 'update'].includes(proposal.operation)) throw new Error('无效的修改提案')
    const parts = validateAgentRelativePath(proposal.path)
    const root = await fs.realpath(path.resolve(workspacePath))
    const target = path.resolve(root, ...parts)
    if (!isWithin(root, target)) throw new Error('目标路径不在工作空间内')
    await assertNoLinksOrReparsePoints(root, parts)

    const parent = path.dirname(target)
    const parentReal = await fs.realpath(parent)
    if (!isWithin(root, parentReal)) throw new Error('目标目录不在工作空间内')
    const parentStats = await fs.lstat(parentReal)
    if (!parentStats.isDirectory() || parentStats.isSymbolicLink()) throw new Error('目标父目录不安全')

    const proposed = Buffer.from(proposal.proposed_content, 'utf8')
    if (!proposal.proposed_content || proposed.length > MAX_AGENT_PATCH_BYTES || proposed.includes(0)) {
      throw new Error('提案内容为空、过大或不是文本')
    }
    if (!/^[a-f0-9]{64}$/.test(proposal.proposed_sha256) || sha256(proposed) !== proposal.proposed_sha256) {
      throw new Error('提案内容校验失败')
    }

    let mode: number | undefined
    if (proposal.operation === 'create') {
      if (proposal.expected_sha256 !== null) throw new Error('新建提案不能包含原文件 hash')
      try {
        await fs.lstat(target)
        throw new Error('目标文件已经存在')
      } catch (error: any) {
        if (error?.code !== 'ENOENT') throw error
      }
    } else {
      if (!/^[a-f0-9]{64}$/.test(proposal.expected_sha256 || '')) throw new Error('更新提案缺少有效 hash')
      const targetStats = await fs.lstat(target)
      if (!targetStats.isFile() || targetStats.isSymbolicLink()) throw new Error('目标不是安全的普通文件')
      const current = await fs.readFile(target)
      if (current.length > MAX_AGENT_PATCH_BYTES || current.includes(0)) throw new Error('目标文件过大或不是文本')
      new TextDecoder('utf-8', { fatal: true }).decode(current)
      if (sha256(current) !== proposal.expected_sha256) throw new Error('文件已在审批期间发生变化，请重新生成修改提案')
      mode = targetStats.mode
    }

    await assertNoLinksOrReparsePoints(root, parts)
    if (await fs.realpath(parent) !== parentReal) throw new Error('目标目录在审批期间发生变化')
    if (proposal.operation === 'create') {
      try {
        await fs.lstat(target)
        throw new Error('目标文件已经存在')
      } catch (error: any) {
        if (error?.code !== 'ENOENT') throw error
      }
    } else {
      const latestStats = await fs.lstat(target)
      if (!latestStats.isFile() || latestStats.isSymbolicLink()) throw new Error('目标文件类型在审批期间发生变化')
      const latest = await fs.readFile(target)
      if (sha256(latest) !== proposal.expected_sha256) throw new Error('文件已在审批期间发生变化，请重新生成修改提案')
    }

    tempPath = path.join(parentReal, `.looma-agent-${randomUUID()}.tmp`)
    const handle = await fs.open(tempPath, 'wx', mode)
    try {
      await handle.writeFile(proposed)
      await handle.sync()
    } finally {
      await handle.close()
    }

    if (proposal.operation === 'create') {
      // link() is the no-overwrite atomic commit: a concurrent creator makes it fail with EEXIST.
      await fs.link(tempPath, target)
      await fs.unlink(tempPath)
    } else {
      await fs.rename(tempPath, target)
    }
    tempPath = ''
    const written = await fs.readFile(target)
    if (sha256(written) !== sha256(proposed)) throw new Error('写入后的文件校验失败')
    return {
      success: true,
      data: { path: proposal.path.replace(/\\/g, '/'), operation: proposal.operation, sha256: sha256(written) },
    }
  } catch (error: any) {
    if (tempPath) await fs.unlink(tempPath).catch(() => {})
    return { success: false, error: error?.message || '应用文件修改失败', errorCode: 'AGENT_PATCH_APPLY_FAILED' }
  }
}

export const applyAgentFileProposal = async (
  workspacePath: string,
  proposal: AgentFileProposal,
): Promise<Result<AgentFileApplyResult>> => {
  const relativePath = typeof proposal?.path === 'string' ? proposal.path : '__invalid_agent_path__'
  return withFileWriteLock(path.resolve(workspacePath, relativePath), () => (
    applyAgentFileProposalUnlocked(workspacePath, proposal)
  ))
}

const toFsEntryFromDirent = async (root: string, parentAbs: string, d: import('fs').Dirent): Promise<FsEntry> => {
  const abs = path.join(parentAbs, d.name)
  const rel = path.relative(root, abs)
  let size = 0
  let mtimeMs = 0
  let birthtimeMs = 0
  try {
    const stats = await fs.stat(abs)
    size = stats.size
    mtimeMs = stats.mtimeMs
    birthtimeMs = stats.birthtimeMs
  } catch {
    // 条目可能在 stat 前已被删除，保留默认值
  }
  return {
    name: d.name,
    relativePath: toPosix(rel),
    isDirectory: d.isDirectory(),
    size,
    mtimeMs,
    birthtimeMs,
  }
}

const ensureDir = async (p: string) => {
  await fs.mkdir(p, { recursive: true })
}

const pathExists = async (p: string) => {
  try {
    await fs.access(p)
    return true
  } catch {
    return false
  }
}

const safeRename = async (oldPath: string, newPath: string) => {
  try {
    await fs.rename(oldPath, newPath)
  } catch (error: any) {
    if (error.code === 'EXDEV') {
      await fs.cp(oldPath, newPath, { recursive: true })
      await fs.rm(oldPath, { recursive: true, force: true })
    } else {
      throw error
    }
  }
}

const getTrashDir = (workspaceId: string) => {
  return path.join(app.getPath('appData'), 'workspace-meta', 'looma', 'trash', workspaceId)
}

export const parseTrashFileName = (fileName: string): { stamp: number; originalName: string; restoreTo: string } | null => {
  const sepIdx = fileName.indexOf('_')
  if (sepIdx <= 0) return null
  const stamp = Number(fileName.slice(0, sepIdx))
  if (!Number.isFinite(stamp) || stamp <= 0) return null
  const remainder = fileName.slice(sepIdx + 1)
  const uuidMatch = remainder.match(/^v2_[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}_/i)
  const encoded = uuidMatch ? remainder.slice(uuidMatch[0].length) : remainder
  let decoded = encoded
  try {
    decoded = decodeURIComponent(encoded)
  } catch {
    // 旧格式文件名可能包含非法 % 序列，保留原始字符串
  }
  const originalName = decoded.split('/').pop() || decoded
  return { stamp, originalName, restoreTo: decoded }
}

export const parseMacPlistFilePaths = (plistText: string): string[] => {
  const matches = [...plistText.matchAll(/<string>([^<]*)<\/string>/g)]
  return matches.map((m) => m[1]).filter((p) => path.isAbsolute(p))
}

export const parseFileNameWFilePaths = (buffer: Buffer): string[] => {
  return buffer.toString('utf16le').split('\0').filter((p) => path.win32.isAbsolute(p))
}

export const parseUriListFilePaths = (uriList: string): string[] => {
  return uriList
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith('file://'))
    .map((line) => decodeURIComponent(line.replace(/^file:\/\//, '')))
    .filter((p) => path.isAbsolute(p))
}

export const fileSystemService = {
  async listDir(workspacePath: string, dirRelativePath: string): Promise<Result<FsEntry[]>> {
    try {
      const resolved = resolveInWorkspace(workspacePath, dirRelativePath || '.')
      if (!resolved.ok) return { success: false, error: resolved.error }

      const items = await fs.readdir(resolved.target, { withFileTypes: true })
      const entries = await Promise.all(items.map((d) => toFsEntryFromDirent(resolved.root, resolved.target, d)))

      entries.sort((a, b) => {
        if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1
        return a.name.localeCompare(b.name)
      })

      return { success: true, data: entries }
    } catch (error: any) {
      if (error?.code === 'ENOENT') {
        return { success: false, error: `目录不存在: ${dirRelativePath}`, errorCode: 'ENOENT' }
      }
      return { success: false, error: `列出目录失败: ${error?.message ?? String(error)}` }
    }
  },

  /**
   * 递归列出工作区内所有可引用的笔记文件（.md / .txt）。
   * 跳过隐藏目录（.looma 等），供笔记引用选择器使用。
   */
  async listNotes(workspacePath: string, onDirectory?: (relativePath: string) => void, includeCreatedAt = false): Promise<Result<Array<string | { path: string; createdAt: number }>>> {
    try {
      const notes: string[] = []
      const walk = async (dirAbs: string) => {
        onDirectory?.(toPosix(path.relative(workspacePath, dirAbs)) || '.')
        const items = await fs.readdir(dirAbs, { withFileTypes: true })
        for (const item of items) {
          if (item.name.startsWith('.')) continue
          const abs = path.join(dirAbs, item.name)
          if (item.isDirectory()) {
            await walk(abs)
            continue
          }
          const ext = path.extname(item.name).toLowerCase()
          if (ext === '.md' || ext === '.txt') {
            notes.push(toPosix(path.relative(workspacePath, abs)))
          }
        }
      }
      await walk(workspacePath)
      notes.sort((a, b) => a.localeCompare(b, 'zh-Hans-CN'))
      if (!includeCreatedAt) return { success: true, data: notes }
      const inventory = new Array<{ path: string; createdAt: number }>(notes.length)
      let cursor = 0
      await Promise.all(Array.from({ length: Math.min(4, notes.length) }, async () => {
        while (cursor < notes.length) {
          const index = cursor++, relativePath = notes[index]
          try {
            const stat = await fs.stat(path.join(workspacePath, relativePath))
            inventory[index] = { path: relativePath, createdAt: stat.birthtimeMs > 0 ? stat.birthtimeMs : 0 }
          } catch { inventory[index] = { path: relativePath, createdAt: 0 } }
        }
      }))
      return { success: true, data: inventory }
    } catch (error: any) {
      return { success: false, error: `列出笔记失败: ${error?.message ?? String(error)}` }
    }
  },

  async createFolder(workspacePath: string, parentDirRelativePath: string, name: string): Promise<Result<string>> {
    try {
      const resolvedParent = resolveInWorkspace(workspacePath, parentDirRelativePath || '.')
      if (!resolvedParent.ok) return { success: false, error: resolvedParent.error }

      const folderName = name.trim()
      if (!folderName) return { success: false, error: '文件夹名称不能为空' }
      const destAbs = path.join(resolvedParent.target, folderName)
      const destRel = toPosix(path.relative(resolvedParent.root, destAbs))
      await fs.mkdir(destAbs, { recursive: false })
      return { success: true, data: destRel }
    } catch (error: any) {
      return { success: false, error: `创建目录失败: ${error?.message ?? String(error)}` }
    }
  },

  async createFileForTransaction(
    workspacePath: string,
    parentDirRelativePath: string,
    name: string,
    content = '',
  ): Promise<Result<CreatedFileTransaction>> {
    try {
      const resolvedParent = resolveInWorkspace(workspacePath, parentDirRelativePath || '.')
      if (!resolvedParent.ok) return { success: false, error: resolvedParent.error }

      const fileName = name.trim()
      if (!fileName || fileName === '.md') return { success: false, error: '文件名不能为空' }
      if (fileName === '.' || fileName === '..' || fileName.includes('/') || fileName.includes('\\')) {
        return { success: false, errorCode: 'PATH_TRAVERSAL', error: '文件名不能包含路径分隔符' }
      }
      let checkedParentPath = resolvedParent.root
      const parentParts = path.relative(resolvedParent.root, resolvedParent.target).split(path.sep).filter(Boolean)
      for (const part of parentParts) {
        checkedParentPath = path.join(checkedParentPath, part)
        if ((await fs.lstat(checkedParentPath)).isSymbolicLink()) {
          return { success: false, errorCode: 'PATH_TRAVERSAL', error: '目标目录不能经过符号链接' }
        }
      }
      const realWorkspacePath = await fs.realpath(resolvedParent.root)
      const realParentPath = await fs.realpath(resolvedParent.target)
      if (!isWithin(realWorkspacePath, realParentPath)) {
        return { success: false, errorCode: 'PATH_TRAVERSAL', error: '目标目录不在工作空间内' }
      }
      const destAbs = path.join(realParentPath, fileName)
      const destRel = toPosix(path.relative(resolvedParent.root, path.join(resolvedParent.target, fileName)))
      const handle = await fs.open(destAbs, 'wx')
      let openedStat: FileIdentity | null = null
      let creationError: unknown
      try {
        openedStat = await handle.stat({ bigint: true })
        const verifyDestination = async () => {
          const [latestParentPath, destinationPath, destinationStat] = await Promise.all([
            fs.realpath(resolvedParent.target),
            fs.realpath(destAbs),
            readRegularFileIdentity(destAbs),
          ])
          if (latestParentPath !== realParentPath
            || !isWithin(realWorkspacePath, destinationPath)
            || !sameFileIdentity(destinationStat, openedStat)) {
            const error = new Error('目标目录或文件在创建期间发生变化') as NodeJS.ErrnoException
            error.code = 'PATH_TRAVERSAL'
            throw error
          }
        }

        await verifyDestination()
        await handle.writeFile(content, { encoding: 'utf-8' })
        await handle.sync()
        await verifyDestination()
      } catch (error) {
        creationError = error
      } finally {
        await handle.close()
      }
      if (creationError) {
        try {
          const [destinationPath, destinationStat] = await Promise.all([
            fs.realpath(destAbs),
            readRegularFileIdentity(destAbs),
          ])
          if (openedStat
            && isWithin(realWorkspacePath, destinationPath)
            && sameFileIdentity(destinationStat, openedStat)) {
            await fs.unlink(destAbs)
          }
        } catch {
          // Never delete through an unverified path during rollback.
        }
        throw creationError
      }
      if (!openedStat) throw new Error('无法确认新建文件状态')
      return {
        success: true,
        data: {
          relativePath: destRel,
          absolutePath: destAbs,
          dev: openedStat.dev,
          ino: openedStat.ino,
          birthtimeMs: openedStat.birthtimeMs,
        },
      }
    } catch (error: any) {
      return {
        success: false,
        errorCode: error?.code === 'EEXIST'
          ? 'TARGET_EXISTS'
          : error?.code === 'PATH_TRAVERSAL' ? 'PATH_TRAVERSAL' : undefined,
        error: `创建文件失败: ${error?.message ?? String(error)}`,
      }
    }
  },

  async createFile(workspacePath: string, parentDirRelativePath: string, name: string, content = ''): Promise<Result<string>> {
    const result = await this.createFileForTransaction(workspacePath, parentDirRelativePath, name, content)
    if (!result.success || !result.data) {
      return { success: false, errorCode: result.errorCode, error: result.error }
    }
    return { success: true, data: result.data.relativePath }
  },

  async move(workspacePath: string, fromRelativePath: string, toRelativePath: string): Promise<Result<void>> {
    try {
      const fromResolved = resolveInWorkspace(workspacePath, fromRelativePath)
      if (!fromResolved.ok) return { success: false, error: fromResolved.error }
      const toResolved = resolveInWorkspace(workspacePath, toRelativePath)
      if (!toResolved.ok) return { success: false, error: toResolved.error }

      if (await pathExists(toResolved.target)) {
        return { success: false, error: '目标路径已存在' }
      }

      await ensureDir(path.dirname(toResolved.target))
      await safeRename(fromResolved.target, toResolved.target)
      return { success: true }
    } catch (error: any) {
      return { success: false, error: `移动失败: ${error?.message ?? String(error)}` }
    }
  },

  async copyExternalEntries(
    workspacePath: string,
    sourcePaths: string[],
    targetDirRelativePath: string,
  ): Promise<Result<{ copied: ExternalCopyEntry[] }>> {
    try {
      if (!Array.isArray(sourcePaths) || sourcePaths.length === 0) {
        return { success: false, error: '没有可复制的外部文件' }
      }

      const targetDirResolved = resolveInWorkspace(workspacePath, targetDirRelativePath || '.')
      if (!targetDirResolved.ok) return { success: false, error: targetDirResolved.error }
      const targetDirStats = await fs.lstat(targetDirResolved.target)
      if (!targetDirStats.isDirectory() || targetDirStats.isSymbolicLink()) {
        return { success: false, error: '目标位置不是可写入的普通目录' }
      }

      const workspaceRoot = path.resolve(targetDirResolved.root)
      const planned: Array<{
        source: string
        destination: string
        entry: ExternalCopyEntry
      }> = []
      const destinationKeys = new Set<string>()

      for (const rawSourcePath of sourcePaths) {
        if (typeof rawSourcePath !== 'string' || !path.isAbsolute(rawSourcePath)) {
          return { success: false, error: '外部文件缺少有效的本地绝对路径' }
        }
        const source = path.resolve(rawSourcePath)
        const sourceStats = await fs.lstat(source)
        if (sourceStats.isSymbolicLink() || (!sourceStats.isFile() && !sourceStats.isDirectory())) {
          return { success: false, error: `不支持复制链接或特殊文件: ${path.basename(source)}` }
        }
        if (sourceStats.isDirectory() && isWithin(source, workspaceRoot)) {
          return { success: false, error: '不能复制包含当前工作空间的目录' }
        }

        const name = path.basename(source)
        if (!name) return { success: false, error: '无法识别外部文件名称' }
        const destination = path.join(targetDirResolved.target, name)
        if (source === destination || (sourceStats.isDirectory() && isWithin(source, destination))) {
          return { success: false, error: `不能将 ${name} 复制到自身内部` }
        }
        const destinationKey = process.platform === 'win32' ? destination.toLowerCase() : destination
        if (destinationKeys.has(destinationKey)) {
          return { success: false, error: `拖入内容包含重名项: ${name}` }
        }
        destinationKeys.add(destinationKey)
        if (await pathExists(destination)) {
          return { success: false, error: `目标路径已存在: ${name}` }
        }

        planned.push({
          source,
          destination,
          entry: {
            name,
            relativePath: toPosix(path.relative(workspaceRoot, destination)),
            isDirectory: sourceStats.isDirectory(),
          },
        })
      }

      const copied: ExternalCopyEntry[] = []
      const copiedDestinations: string[] = []
      try {
        for (const item of planned) {
          await fs.cp(item.source, item.destination, {
            recursive: true,
            errorOnExist: true,
            force: false,
          })
          copiedDestinations.push(item.destination)
          copied.push(item.entry)
        }
      } catch (error) {
        await Promise.allSettled(
          copiedDestinations.reverse().map(destination => fs.rm(destination, { recursive: true, force: true })),
        )
        throw error
      }
      return { success: true, data: { copied } }
    } catch (error: any) {
      return { success: false, error: `复制外部文件失败: ${error?.message ?? String(error)}` }
    }
  },

  async copyEntries(
    workspacePath: string,
    fromRelativePaths: string[],
    targetDirRelativePath: string,
  ): Promise<Result<{ copied: ExternalCopyEntry[] }>> {
    try {
      if (!Array.isArray(fromRelativePaths) || fromRelativePaths.length === 0) {
        return { success: false, error: '没有可复制的条目' }
      }

      const targetDirResolved = resolveInWorkspace(workspacePath, targetDirRelativePath || '.')
      if (!targetDirResolved.ok) return { success: false, error: targetDirResolved.error }
      const targetDirStats = await fs.lstat(targetDirResolved.target)
      if (!targetDirStats.isDirectory() || targetDirStats.isSymbolicLink()) {
        return { success: false, error: '目标位置不是可写入的普通目录' }
      }

      const workspaceRoot = path.resolve(targetDirResolved.root)
      const planned: Array<{
        source: string
        destination: string
        entry: ExternalCopyEntry
      }> = []
      const destinationKeys = new Set<string>()

      const findFreeDestination = async (dirAbs: string, name: string): Promise<string> => {
        const ext = path.extname(name)
        const base = ext ? name.slice(0, -ext.length) : name
        let candidate = name
        let index = 2
        while (await pathExists(path.join(dirAbs, candidate))) {
          candidate = `${base} (${index})${ext}`
          index += 1
        }
        return candidate
      }

      for (const rawRelativePath of fromRelativePaths) {
        if (typeof rawRelativePath !== 'string' || !rawRelativePath) {
          return { success: false, error: '复制条目缺少有效的相对路径' }
        }
        const sourceResolved = resolveInWorkspace(workspacePath, rawRelativePath)
        if (!sourceResolved.ok) return { success: false, error: sourceResolved.error }
        const source = path.resolve(sourceResolved.target)
        const sourceStats = await fs.lstat(source)
        if (sourceStats.isSymbolicLink() || (!sourceStats.isFile() && !sourceStats.isDirectory())) {
          return { success: false, error: `不支持复制链接或特殊文件: ${path.basename(source)}` }
        }
        if (sourceStats.isDirectory() && isWithin(source, targetDirResolved.target)) {
          return { success: false, error: `不能将文件夹 ${path.basename(source)} 复制到自身内部` }
        }

        const name = path.basename(source)
        if (!name) return { success: false, error: '无法识别复制条目名称' }
        const finalName = await findFreeDestination(targetDirResolved.target, name)
        const destination = path.join(targetDirResolved.target, finalName)
        const destinationKey = process.platform === 'win32' ? destination.toLowerCase() : destination
        if (destinationKeys.has(destinationKey)) {
          return { success: false, error: `复制内容包含重名项: ${name}` }
        }
        destinationKeys.add(destinationKey)

        planned.push({
          source,
          destination,
          entry: {
            name: finalName,
            relativePath: toPosix(path.relative(workspaceRoot, destination)),
            isDirectory: sourceStats.isDirectory(),
          },
        })
      }

      const copied: ExternalCopyEntry[] = []
      const copiedDestinations: string[] = []
      try {
        for (const item of planned) {
          await fs.cp(item.source, item.destination, {
            recursive: true,
            errorOnExist: true,
            force: false,
          })
          copiedDestinations.push(item.destination)
          copied.push(item.entry)
        }
      } catch (error) {
        await Promise.allSettled(
          copiedDestinations.reverse().map(destination => fs.rm(destination, { recursive: true, force: true })),
        )
        throw error
      }
      return { success: true, data: { copied } }
    } catch (error: any) {
      return { success: false, error: `复制失败: ${error?.message ?? String(error)}` }
    }
  },

  async readClipboardFilePaths(): Promise<Result<string[]>> {
    try {
      if (process.platform === 'darwin') {
        const plistBuffer = clipboard.readBuffer('NSFilenamesPboardType')
        if (plistBuffer && plistBuffer.length > 0) {
          const paths = parseMacPlistFilePaths(plistBuffer.toString('utf8'))
          if (paths.length > 0) return { success: true, data: paths }
        }
        const fileUrl = clipboard.read('public.file-url')
        if (fileUrl) {
          const filePath = decodeURIComponent(fileUrl.replace(/^file:\/\//, ''))
          if (path.isAbsolute(filePath)) return { success: true, data: [filePath] }
        }
        return { success: false, error: '剪贴板中没有文件' }
      }

      if (process.platform === 'win32') {
        const fileNameW = clipboard.readBuffer('FileNameW')
        if (fileNameW && fileNameW.length > 0) {
          const paths = parseFileNameWFilePaths(fileNameW)
          if (paths.length > 0) return { success: true, data: paths }
        }
        const fileName = clipboard.readBuffer('FileName')
        if (fileName && fileName.length > 0) {
          const paths = fileName.toString('utf8').split('\0').filter((p) => path.win32.isAbsolute(p))
          if (paths.length > 0) return { success: true, data: paths }
        }
        return { success: false, error: '剪贴板中没有文件' }
      }

      const uriList = clipboard.read('text/uri-list')
      if (uriList) {
        const paths = parseUriListFilePaths(uriList)
        if (paths.length > 0) return { success: true, data: paths }
      }
      return { success: false, error: '剪贴板中没有文件' }
    } catch (error: any) {
      return { success: false, error: `读取剪贴板失败: ${error?.message ?? String(error)}` }
    }
  },

  async pasteClipboardImage(
    workspacePath: string,
    targetDirRelativePath: string,
  ): Promise<Result<{ name: string; relativePath: string }>> {
    try {
      const targetDirResolved = resolveInWorkspace(workspacePath, targetDirRelativePath || '.')
      if (!targetDirResolved.ok) return { success: false, error: targetDirResolved.error }
      const targetDirStats = await fs.lstat(targetDirResolved.target)
      if (!targetDirStats.isDirectory() || targetDirStats.isSymbolicLink()) {
        return { success: false, error: '目标位置不是可写入的普通目录' }
      }

      const image = clipboard.readImage()
      if (image.isEmpty()) return { success: false, error: '剪贴板中没有图片' }

      // 根据剪贴板携带的原始格式决定编码：JPEG 原样转 JPEG，其余统一 PNG（截图无损）
      const isJpeg = clipboard.availableFormats().some((format) => /jpe?g/i.test(format))
      const extension = isJpeg ? '.jpg' : '.png'
      const content = isJpeg ? image.toJPEG(95) : image.toPNG()

      const stamp = new Date()
      const pad = (value: number) => String(value).padStart(2, '0')
      const baseName =
        `截图-${stamp.getFullYear()}${pad(stamp.getMonth() + 1)}${pad(stamp.getDate())}` +
        `-${pad(stamp.getHours())}${pad(stamp.getMinutes())}${pad(stamp.getSeconds())}`
      let finalName = `${baseName}${extension}`
      let index = 2
      while (await pathExists(path.join(targetDirResolved.target, finalName))) {
        finalName = `${baseName} (${index})${extension}`
        index += 1
      }

      const destination = path.join(targetDirResolved.target, finalName)
      await fs.writeFile(destination, content)
      return {
        success: true,
        data: {
          name: finalName,
          relativePath: toPosix(path.relative(targetDirResolved.root, destination)),
        },
      }
    } catch (error: any) {
      return { success: false, error: `粘贴剪贴板图片失败: ${error?.message ?? String(error)}` }
    }
  },

  async rename(workspacePath: string, targetRelativePath: string, newName: string): Promise<Result<string>> {
    try {
      const targetResolved = resolveInWorkspace(workspacePath, targetRelativePath)
      if (!targetResolved.ok) return { success: false, error: targetResolved.error }

      const newNameTrimmed = newName.trim()
      if (!newNameTrimmed) return { success: false, error: '新名称不能为空' }
      const oldPath = path.resolve(targetResolved.target)
      const newPath = path.resolve(path.dirname(oldPath), newNameTrimmed)
      const isCaseOnlyRename = process.platform === 'win32' && oldPath.toLowerCase() === newPath.toLowerCase()

      if (oldPath === newPath) {
        return { success: true, data: toPosix(path.relative(targetResolved.root, oldPath)) }
      }

      if (!isCaseOnlyRename && await pathExists(newPath)) {
        return { success: false, error: '新名称已存在' }
      }
      await safeRename(oldPath, newPath)
      return { success: true, data: toPosix(path.relative(targetResolved.root, newPath)) }
    } catch (error: any) {
      return { success: false, error: `重命名失败: ${error?.message ?? String(error)}` }
    }
  },

  async listTrash(workspaceId: string): Promise<Result<TrashEntryInfo[]>> {
    try {
      const trashDir = getTrashDir(workspaceId)
      if (!(await pathExists(trashDir))) return { success: true, data: [] }

      const entries = await fs.readdir(trashDir)
      const items: TrashEntryInfo[] = []
      for (const fileName of entries) {
        const parsed = parseTrashFileName(fileName)
        if (!parsed) continue
        const abs = path.join(trashDir, fileName)
        let stats: import('fs').Stats
        try {
          stats = await fs.stat(abs)
        } catch {
          continue
        }
        items.push({
          trashRelativePath: toPosix(path.relative(trashDir, abs)),
          originalName: parsed.originalName,
          restoreTo: parsed.restoreTo,
          size: stats.isDirectory() ? 0 : stats.size,
          deletedAtMs: parsed.stamp,
          isDirectory: stats.isDirectory(),
        })
      }
      items.sort((a, b) => b.deletedAtMs - a.deletedAtMs)
      return { success: true, data: items }
    } catch (error: any) {
      return { success: false, error: `读取回收站失败: ${error?.message ?? String(error)}` }
    }
  },

  async softDelete(workspaceId: string, workspacePath: string, targetRelativePath: string): Promise<Result<{ trashRelativePath: string }>> {
    try {
      const targetResolved = resolveInWorkspace(workspacePath, targetRelativePath)
      if (!targetResolved.ok) return { success: false, error: targetResolved.error }

      const trashDir = getTrashDir(workspaceId)
      await ensureDir(trashDir)
      const stamp = Date.now()
      const relPath = toPosix(path.relative(targetResolved.root, targetResolved.target))
      const trashAbs = path.join(trashDir, `${stamp}_v2_${randomUUID()}_${encodeURIComponent(relPath)}`)
      await safeRename(targetResolved.target, trashAbs)
      return { success: true, data: { trashRelativePath: toPosix(path.relative(trashDir, trashAbs)) } }
    } catch (error: any) {
      return {
        success: false,
        error: `删除失败: ${error?.message ?? String(error)}`,
        errorCode: typeof error?.code === 'string' ? error.code : undefined,
      }
    }
  },

  async isFile(workspacePath: string, targetRelativePath: string, strictWorkspace = false): Promise<Result<boolean>> {
    try {
      if (strictWorkspace) {
        const parts = validateAgentRelativePath(targetRelativePath)
        const root = await fs.realpath(workspacePath)
        await assertNoLinksOrReparsePoints(root, parts)
        return { success: true, data: (await fs.lstat(path.join(root, ...parts))).isFile() }
      }
      const stats = await fs.stat(path.join(workspacePath, targetRelativePath))
      return { success: true, data: stats.isFile() }
    } catch (error: any) {
      return { success: false, error: `检查文件类型失败: ${error?.message ?? String(error)}` }
    }
  },

  async importImageToNoteAssets(
    workspacePath: string,
    noteRelativePath: string,
    sourceFilePath: string,
  ): Promise<Result<{ relativePath: string; fileName: string }>> {
    try {
      const noteResolved = resolveInWorkspace(workspacePath, noteRelativePath)
      if (!noteResolved.ok) return { success: false, error: noteResolved.error }
      const noteStats = await fs.lstat(noteResolved.target)
      if (!noteStats.isFile() || noteStats.isSymbolicLink()) {
        return { success: false, error: '当前笔记不是可写入的普通文件' }
      }
      if (!sourceFilePath || !path.isAbsolute(sourceFilePath)) {
        return { success: false, error: '图片缺少有效的本地绝对路径' }
      }
      return await fileService.copyImageToNoteAssets(noteResolved.target, sourceFilePath)
    } catch (error: any) {
      return { success: false, error: `导入图片失败: ${error?.message ?? String(error)}` }
    }
  },

  async importClipboardImageToNoteAssets(
    workspacePath: string,
    noteRelativePath: string,
  ): Promise<Result<{ relativePath: string; fileName: string }>> {
    try {
      const noteResolved = resolveInWorkspace(workspacePath, noteRelativePath)
      if (!noteResolved.ok) return { success: false, error: noteResolved.error }
      const noteStats = await fs.lstat(noteResolved.target)
      if (!noteStats.isFile() || noteStats.isSymbolicLink()) {
        return { success: false, error: '当前笔记不是可写入的普通文件' }
      }

      const image = clipboard.readImage()
      if (image.isEmpty()) return { success: false, error: '剪贴板中没有图片' }

      const isJpeg = clipboard.availableFormats().some(format => /jpe?g/i.test(format))
      const extension = isJpeg ? '.jpg' : '.png'
      const content = isJpeg ? image.toJPEG(95) : image.toPNG()
      const assetsDirectory = path.join(path.dirname(noteResolved.target), 'assets')
      await fs.mkdir(assetsDirectory, { recursive: true })

      const stamp = new Date()
      const pad = (value: number) => String(value).padStart(2, '0')
      const baseName =
        `截图-${stamp.getFullYear()}${pad(stamp.getMonth() + 1)}${pad(stamp.getDate())}` +
        `-${pad(stamp.getHours())}${pad(stamp.getMinutes())}${pad(stamp.getSeconds())}`
      let fileName = `${baseName}${extension}`
      let index = 2
      while (await pathExists(path.join(assetsDirectory, fileName))) {
        fileName = `${baseName} (${index})${extension}`
        index += 1
      }

      await fs.writeFile(path.join(assetsDirectory, fileName), content)
      return {
        success: true,
        data: { relativePath: `assets/${fileName}`, fileName },
      }
    } catch (error: any) {
      return { success: false, error: `导入剪贴板图片失败: ${error?.message ?? String(error)}` }
    }
  },

  async restoreFromTrash(
    workspaceId: string,
    workspacePath: string,
    trashRelativePath: string,
    restoreToRelativePath: string,
  ): Promise<Result<void>> {
    try {
      const restoreResolved = resolveInWorkspace(workspacePath, restoreToRelativePath)
      if (!restoreResolved.ok) return { success: false, error: restoreResolved.error }
      if (await pathExists(restoreResolved.target)) {
        return {
          success: false,
          error: '原位置已有同名文件或文件夹，请先重命名或移动现有项目',
          errorCode: 'RESTORE_TARGET_EXISTS',
        }
      }

      const trashDir = getTrashDir(workspaceId)
      const trashAbs = path.resolve(trashDir, trashRelativePath)
      if (!trashAbs.startsWith(path.resolve(trashDir) + path.sep)) return { success: false, error: '无效的回收站路径' }

      await ensureDir(path.dirname(restoreResolved.target))
      await safeRename(trashAbs, restoreResolved.target)
      return { success: true }
    } catch (error: any) {
      return { success: false, error: `恢复失败: ${error?.message ?? String(error)}` }
    }
  },

  async emptyTrash(workspaceId: string): Promise<Result<void>> {
    try {
      const trashDir = getTrashDir(workspaceId)
      if (!(await pathExists(trashDir))) return { success: true }

      const entries = await fs.readdir(trashDir)
      const failures: string[] = []

      for (const entry of entries) {
        const target = path.join(trashDir, entry)
        let stagingDir: string | undefined
        let renamedTarget: string | undefined
        try {
          const parsed = parseTrashFileName(entry)
          if (parsed && parsed.originalName !== '.' && parsed.originalName !== '..') {
            // 独立目录避免不同原路径下的同名项目互相覆盖。
            stagingDir = await fs.mkdtemp(path.join(trashDir, '.transfer-'))
            const originalTarget = path.join(stagingDir, path.basename(parsed.originalName))
            await fs.rename(target, originalTarget)
            renamedTarget = originalTarget
          }
          try {
            await shell.trashItem(renamedTarget ?? target)
          } catch (error) {
            // 转移失败时恢复暂存名称，保证应用回收站仍可识别和恢复。
            if (renamedTarget) await fs.rename(renamedTarget, target)
            throw error
          }
        } catch (error: any) {
          failures.push(`${entry}: ${error?.message ?? String(error)}`)
        } finally {
          // 只删除空目录，不能误删转移或回滚失败后仍保留的笔记。
          if (stagingDir) await fs.rmdir(stagingDir).catch(() => {})
        }
      }

      if (failures.length > 0) {
        return { success: false, error: `清空回收站失败: ${failures.join('; ')}` }
      }

      return { success: true }
    } catch (error: any) {
      return { success: false, error: `清空回收站失败: ${error?.message ?? String(error)}` }
    }
  },
}

const watchers = new Map<number, WatchState>()
const EDITOR_WRITE_EVENT_TTL_MS = 5000

const defaultWatchIgnored = [
  '**/.git/**',
  '**/node_modules/**',
  '**/dist/**',
  '**/build/**',
  '**/.looma/**',
]

export const fileWatchService = {
  registerEditorWrite(webContents: WebContents, filePath: string, content: string) {
    const state = watchers.get(webContents.id)
    if (!state) return null
    const absolutePath = path.resolve(filePath)
    if (!isWithin(path.resolve(state.workspacePath), absolutePath)) return null
    const token = randomUUID()
    state.pendingEditorWrites.set(absolutePath, {
      token,
      expectedSha256: sha256(Buffer.from(content, 'utf8')),
      expiresAt: Date.now() + EDITOR_WRITE_EVENT_TTL_MS,
    })
    return token
  },

  cancelEditorWrite(webContents: WebContents, filePath: string, token: string | null) {
    if (!token) return
    const pendingWrites = watchers.get(webContents.id)?.pendingEditorWrites
    const absolutePath = path.resolve(filePath)
    if (pendingWrites?.get(absolutePath)?.token === token) pendingWrites.delete(absolutePath)
  },

  start(workspaceId: string, workspacePath: string, webContents: WebContents) {
    const existing = watchers.get(webContents.id)
    if (existing) {
      watchers.delete(webContents.id)
      existing.watcher.close().catch(() => {})
    }

    const watcher = chokidar.watch(workspacePath, {
      ignoreInitial: true,
      awaitWriteFinish: { stabilityThreshold: 150, pollInterval: 25 },
      depth: 1,
      ignored: defaultWatchIgnored,
    })

    const resolveOrigin = async (event: string, absPath: string) => {
      if (event !== 'change') return 'external' as const
      const absolutePath = path.resolve(absPath)
      const pending = pendingEditorWrites.get(absolutePath)
      if (!pending) return 'external' as const
      if (pending.expiresAt < Date.now()) {
        pendingEditorWrites.delete(absolutePath)
        return 'external' as const
      }
      try {
        const current = await fs.readFile(absolutePath)
        return sha256(current) === pending.expectedSha256 ? 'editor' as const : 'external' as const
      } catch {
        return 'external' as const
      } finally {
        pendingEditorWrites.delete(absolutePath)
      }
    }

    const send = async (event: string, absPath: string) => {
      const rel = toPosix(path.relative(workspacePath, absPath))
      const origin = await resolveOrigin(event, absPath)
      if (!webContents.isDestroyed()) {
        webContents.send('fs:event', { workspaceId, event, relativePath: rel, origin })
      }
    }

    watcher
      .on('add', (p) => { void send('add', p) })
      .on('addDir', (p) => { void send('addDir', p) })
      .on('change', (p) => { void send('change', p) })
      .on('unlink', (p) => { void send('unlink', p) })
      .on('unlinkDir', (p) => { void send('unlinkDir', p) })

    const watchedTargets = new Set<string>()
    watchedTargets.add(path.resolve(workspacePath))
    const pendingEditorWrites = new Map<string, PendingEditorWrite>()

    watchers.set(webContents.id, { workspacePath, watcher, watchedTargets, pendingEditorWrites })

    webContents.once('destroyed', async () => {
      await this.stop(webContents)
    })
  },

  add(workspaceId: string, workspacePath: string, webContents: WebContents, relativePaths: string[]) {
    if (!Array.isArray(relativePaths) || relativePaths.length === 0) return

    if (!watchers.get(webContents.id)) {
      this.start(workspaceId, workspacePath, webContents)
    }

    const state = watchers.get(webContents.id)
    if (!state) return

    const toAdd: string[] = []
    for (const rel of relativePaths) {
      const resolved = resolveInWorkspace(state.workspacePath, rel || '.')
      if (!resolved.ok) continue
      const abs = path.resolve(resolved.target)
      if (state.watchedTargets.has(abs)) continue
      state.watchedTargets.add(abs)
      toAdd.push(abs)
    }

    if (toAdd.length > 0) {
      try {
        state.watcher.add(toAdd)
      } catch {
        // 蹇界暐娣诲姞鐩戝惉璺緞鏃剁殑閿欒
      }
    }
  },

  async stop(webContents: WebContents) {
    const existing = watchers.get(webContents.id)
    if (!existing) return
    watchers.delete(webContents.id)
    await existing.watcher.close()
  },
}
