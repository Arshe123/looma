import type { FsEntry } from '@/renderer/stores/workspace'
import { normalizeDir, pathDir } from '@/renderer/stores/workspace-utils'

export const FILE_TREE_CREATE_FILE_EVENT = 'file-tree:create-file'
export const FILE_TREE_REVEAL_ACTIVE_FILE_EVENT = 'file-tree:reveal-active-file'
export const INLINE_MARKDOWN_FILENAME = 'Untitled'

type NameEntry = Pick<FsEntry, 'name' | 'isDirectory'>

const splitFileName = (entry: NameEntry) => {
  if (entry.isDirectory) return { name: entry.name, ext: '' }

  const name = entry.name || ''
  const dotIndex = name.lastIndexOf('.')
  if (dotIndex <= 0 || dotIndex === name.length - 1) return { name, ext: '' }

  return {
    name: name.slice(0, dotIndex),
    ext: name.slice(dotIndex),
  }
}

export const getCreateTargetDir = (
  entry: Pick<FsEntry, 'relativePath' | 'isDirectory'> | null | undefined,
) => {
  if (!entry || !entry.relativePath) return ''
  return entry.isDirectory ? normalizeDir(entry.relativePath) : pathDir(entry.relativePath)
}

export const getEntryDisplayExt = (entry: NameEntry) => splitFileName(entry).ext

export const getEntryDisplayName = (entry: NameEntry) => splitFileName(entry).name

export const getRenameInputName = (entry: NameEntry) => {
  const { name, ext } = splitFileName(entry)
  return ext.toLowerCase() === '.md' ? name : entry.name
}

const hasFileExtension = (name: string) => Boolean(splitFileName({ name, isDirectory: false }).ext)

export const buildCreateMarkdownName = (name: string) => {
  const trimmedName = name.trim()
  return !trimmedName || hasFileExtension(trimmedName) ? trimmedName : `${trimmedName}.md`
}

export const buildRenameName = (entry: NameEntry, name: string) => {
  const trimmedName = name.trim()
  const { name: originalStem, ext } = splitFileName(entry)
  if (entry.isDirectory || !trimmedName || trimmedName === entry.name) return trimmedName
  if (ext.toLowerCase() !== '.md') return buildCreateMarkdownName(trimmedName)
  // The hidden suffix must survive submitting an unchanged stem that contains dots.
  if (trimmedName === originalStem) return entry.name
  return hasFileExtension(trimmedName) ? trimmedName : `${trimmedName}${ext}`
}
