import { getSourceLanguage } from './source-file-types'

const MEDIA_EXTS = new Set(['ico', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'mp4', 'webm', 'ogg'])

export const normalizeDir = (p: string) => {
  const x = (p || '').trim().split('\\').join('/').replace(/^\/+/, '').replace(/\/+$/, '')
  if (!x) return ''
  if (x === '.' || x === './') return ''
  return x
}

export const fileExt = (p: string) => {
  const name = p.split(/[\\/]/).pop() || ''
  const dot = name.lastIndexOf('.')
  return dot < 0 ? '' : name.slice(dot + 1).toLowerCase()
}

// Workspace files without a suffix use the Markdown editor, not a fabricated disk path.
export const workspaceFileType = (p: string) => {
  const name = p.split(/[\\/]/).pop() || ''
  if (!name || name === '.' || name === '..') return ''
  return name.includes('.') ? fileExt(name) : 'md'
}

export const isWorkspaceMarkdownPath = (p: string) => workspaceFileType(p) === 'md' && !getSourceLanguage(p)

export const isSupportedPath = (p: string) => {
  return isEditableTextPath(p) || MEDIA_EXTS.has(workspaceFileType(p))
}

export const isEditableTextPath = (p: string) => {
  const type = workspaceFileType(p)
  return type === 'md' || type === 'txt' || Boolean(getSourceLanguage(p))
}

export const isSameOrChildPath = (target: string, candidate: string) => candidate === target || candidate.startsWith(`${target}/`)

export const remapByMoves = (relativePath: string, items: { from: string; to: string }[]) => {
  const match = items.find((i) => isSameOrChildPath(i.from, relativePath))
  if (!match) return relativePath
  return relativePath.replace(match.from, match.to)
}

export const removePathsAndDescendants = (source: string[], targets: string[]) =>
  source.filter((p) => !targets.some((t) => isSameOrChildPath(t, p)))

export const pathSep = (p: string) => (p.includes('\\') ? '\\' : '/')

export const pathDir = (p: string) => {
  const x = normalizeDir(p)
  const idx = x.lastIndexOf('/')
  return idx === -1 ? '' : x.slice(0, idx)
}

export const pathBase = (p: string) => {
  const x = normalizeDir(p)
  const idx = x.lastIndexOf('/')
  return idx === -1 ? x : x.slice(idx + 1)
}

export const resolveCurrentDir = (selectedPaths: string[], dirEntries: Record<string, unknown>) => {
  const selected = selectedPaths[0]
  if (!selected) return ''
  return dirEntries[normalizeDir(selected)] ? selected : pathDir(selected)
}

export const isMissingDirectoryResult = (result: unknown) => Boolean(
  result
  && typeof result === 'object'
  && (result as { errorCode?: unknown }).errorCode === 'ENOENT',
)
