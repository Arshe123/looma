<script setup lang="ts">
import { scaleFileSize } from '@/shared/utils/format-size'
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import type { ComponentPublicInstance } from 'vue'
import { CalendarArrowDown, CalendarArrowUp, ChevronRight, FilePlus2, FolderPlus, ListCollapse, LoaderCircle, RefreshCw, Trash2 } from 'lucide-vue-next'
import { useWorkspaceStore, type FsEntry } from '../stores/workspace'
import { useSettingsStore } from '../stores/settings'
import {
  FILE_TREE_CREATE_FILE_EVENT,
  FILE_TREE_REVEAL_ACTIVE_FILE_EVENT,
  INLINE_MARKDOWN_FILENAME,
  buildCreateMarkdownName,
  buildRenameName,
  getCreateTargetDir,
  getEntryDisplayExt,
  getEntryDisplayName,
  getRenameInputName,
} from '@/shared/utils/file-tree-utils'
import { handleFileTreeGlobalKeyDown } from '@/shared/utils/file-tree-shortcuts'
import { formatAppShortcut } from '@/shared/utils/app-shortcuts'
import { appendTreeGuides, type TreeGuidedRow } from '@/shared/utils/tree-row-guides'
import { captureFileTreeDrop } from '@/shared/utils/external-file-drop'
import { WORKSPACE_FILE_DRAG_TYPE, parseWorkspaceFileTransfer } from '@/shared/utils/workspace-file-transfer'
import { isMacPlatform } from '../../shared/utils/window-chrome'
import { getFileTreeRowVisualState } from '@/shared/utils/file-tree-display'
import NoteTemplateDialog from './templates/NoteTemplateDialog.vue'

const isMac = isMacPlatform((window as any).electronAPI?.platform ?? '')
const platform = window.electronAPI.platform

const workspaceStore = useWorkspaceStore()
const settingsStore = useSettingsStore()
const expanded = computed(() => workspaceStore.activeExpandedSet)
const activeFileRel = computed(() => workspaceStore.activeFileRelativePath)
const rootDirKey = computed(() => workspaceStore.keyOfDir(''))
const rootLoadState = computed(() => workspaceStore.dirLoadStates[rootDirKey.value] || 'idle')
const rootLoadError = computed(() => workspaceStore.dirLoadErrors[rootDirKey.value] || '')
const hasRootSnapshot = computed(() => Object.prototype.hasOwnProperty.call(workspaceStore.dirEntries, rootDirKey.value))
const isInitialRootLoading = computed(() => !hasRootSnapshot.value && (rootLoadState.value === 'idle' || rootLoadState.value === 'loading'))
const fileTreeRoot = ref<HTMLElement | null>(null)
const fileTreeFocused = ref(false)

type InlineEditMode = 'create-file' | 'create-folder' | 'rename'
type InlineEditState = {
  mode: InlineEditMode
  parentDir: string
  targetPath: string
  targetName?: string
  targetIsDirectory?: boolean
  value: string
}
type FlatEntryRowBase = { kind: 'entry'; key: string; entry: FsEntry; depth: number }
type FlatInlineCreateRowBase = { kind: 'inline-create'; key: string; depth: number; parentDir: string }
type FlatRowBase = FlatEntryRowBase | FlatInlineCreateRowBase
type FlatEntryRow = TreeGuidedRow<FlatEntryRowBase>
type FlatInlineCreateRow = TreeGuidedRow<FlatInlineCreateRowBase>
type FlatRow = FlatEntryRow | FlatInlineCreateRow

type FileSortMode = 'name' | 'created-asc' | 'created-desc'
type SortCacheEntry = { source: FsEntry[]; sorted: FsEntry[] }
const sortCache = new Map<string, SortCacheEntry>()

const getChildren = (dirRelativePath: string) => {
  const key = workspaceStore.keyOfDir(dirRelativePath)
  const entries = workspaceStore.dirEntries[key] || []
  if (workspaceStore.fileSortMode === 'name') return entries

  const cacheKey = `${workspaceStore.fileSortMode}:${key}`
  const cached = sortCache.get(cacheKey)
  if (cached && cached.source === entries) return cached.sorted

  const byCreationTime = (a: FsEntry, b: FsEntry) => (a.createdAtMs ?? a.birthtimeMs ?? 0) - (b.createdAtMs ?? b.birthtimeMs ?? 0)
  const dirs = entries.filter((e) => e.isDirectory).slice()
  const files = entries.filter((e) => !e.isDirectory).slice()
  const sorted = workspaceStore.fileSortMode === 'created-asc'
    ? [...dirs.sort(byCreationTime), ...files.sort(byCreationTime)]
    : [...dirs.sort((a, b) => byCreationTime(b, a)), ...files.sort((a, b) => byCreationTime(b, a))]
  sortCache.set(cacheKey, { source: entries, sorted })
  return sorted
}

const toggleFileSort = (mode: Exclude<FileSortMode, 'name'>) => {
  workspaceStore.setFileSortMode(workspaceStore.fileSortMode === mode ? 'name' : mode)
}

const getParentDirFromPath = async (path: string) => {
  const isFile = await workspaceStore.isFile(path)
  if (!isFile) return path
  return path.split('/').slice(0, -1).join('/')
}

const shouldShowEntry = (entry: FsEntry) => entry.name === '.gitignore' || !entry.name.startsWith('.')

const isExpanded = (dirRelativePath: string) => expanded.value.has(dirRelativePath)
const toggle = async (dirRelativePath: string) => workspaceStore.toggleDirExpanded(dirRelativePath)

const menuOpen = ref(false)
const menuElement = ref<HTMLElement | null>(null)
const menuPositioned = ref(false)
const menuX = ref(0)
const menuY = ref(0)
const selectedFile = ref<FsEntry | null>(null)
const inlineEdit = ref<InlineEditState | null>(null)
const inlineInput = ref<HTMLInputElement | null>(null)
const rowElements = new Map<string, HTMLElement>()
const externalDropRowKey = ref('')
const dropErrorMessage = ref('')
const dropTechnicalDetail = ref('')
type FileClipboardState = { mode: 'copy' | 'cut'; paths: string[] }
const fileClipboard = ref<FileClipboardState | null>(null)

type TrashEntryInfo = {
  trashRelativePath: string
  originalName: string
  restoreTo: string
  size: number
  deletedAtMs: number
  isDirectory: boolean
}
const trashDialogOpen = ref(false)
const trashItems = ref<TrashEntryInfo[]>([])
const trashLoading = ref(false)
const trashError = ref('')
const noteTemplateDialogOpen = ref(false)
const noteTemplateWorkspaceId = ref('')
const noteTemplateParentDir = ref('')
let noteTemplateTrigger: HTMLElement | null = null

const openNoteTemplateDialog = () => {
  if (noteTemplateDialogOpen.value) return
  if (!workspaceStore.activeWorkspaceId) return
  closeMenu()
  noteTemplateTrigger = document.activeElement instanceof HTMLElement ? document.activeElement : null
  noteTemplateWorkspaceId.value = workspaceStore.activeWorkspaceId || ''
  noteTemplateParentDir.value = workspaceStore.getCurrentDir()
  noteTemplateDialogOpen.value = true
}

const closeNoteTemplateDialog = () => {
  noteTemplateDialogOpen.value = false
  void nextTick(() => noteTemplateTrigger?.focus())
}

const createBlankFromTemplateDialog = async (parentDirRelativePath: string) => {
  if (workspaceStore.activeWorkspaceId !== noteTemplateWorkspaceId.value) return
  await startCreateFileInDir(parentDirRelativePath)
}

const completeTemplateCreation = async (relativePath: string) => {
  if (workspaceStore.activeWorkspaceId !== noteTemplateWorkspaceId.value) return
  await workspaceStore.completeMarkdownCreation(relativePath, noteTemplateParentDir.value)
}

const formatTrashSize = (item: TrashEntryInfo) => {
  if (item.isDirectory) return '—'
  const { value, unit } = scaleFileSize(item.size, 'GB')
  return `${unit === 'B' ? value : value.toFixed(1)} ${unit}`
}

const formatTrashTime = (ms: number) =>
  new Intl.DateTimeFormat('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).format(new Date(ms))

const loadTrashItems = async () => {
  const workspaceId = workspaceStore.activeWorkspaceId
  if (!workspaceId) return
  trashLoading.value = true
  trashError.value = ''
  try {
    const r = await window.electronAPI.fs.listTrash(workspaceId)
    if (r.success && r.data) {
      trashItems.value = r.data
    } else {
      trashItems.value = []
      trashError.value = r.error || '读取回收站失败'
    }
  } finally {
    trashLoading.value = false
  }
}

const openTrashDialog = () => {
  trashDialogOpen.value = true
  loadTrashItems().catch(console.error)
}

const closeTrashDialog = () => {
  trashDialogOpen.value = false
}

const onTrashDialogKeyDown = (e: KeyboardEvent) => {
  if (e.key === 'Escape') closeTrashDialog()
}

const restoreTrashItem = async (item: TrashEntryInfo) => {
  if (!workspaceStore.activeWorkspaceId) return
  trashError.value = ''
  const r = await workspaceStore.restoreTrashEntry(item.trashRelativePath, item.restoreTo)
  if (!r.success) {
    trashError.value = r.error || '恢复失败'
    return
  }
  trashItems.value = trashItems.value.filter((i) => i.trashRelativePath !== item.trashRelativePath)
}

const inlineEditValue = computed({
  get: () => inlineEdit.value?.value ?? '',
  set: (value: string) => {
    if (inlineEdit.value) inlineEdit.value.value = value
  },
})

const setInlineInput = (el: Element | null) => {
  inlineInput.value = el instanceof HTMLInputElement ? el : null
}

const setRowElement = (relativePath: string, el: Element | ComponentPublicInstance | null) => {
  if (el instanceof HTMLElement) {
    rowElements.set(relativePath, el)
  } else {
    rowElements.delete(relativePath)
  }
}

const revealActiveFileRow = async (relativePath: string) => {
  if (!relativePath) return
  await workspaceStore.ensureFileParentDirsExpanded(relativePath)
  await nextTick()
  rowElements.get(relativePath)?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
}

const closeMenu = () => {
  menuOpen.value = false
}

const openMenu = async (event: MouseEvent, row: FsEntry) => {
  event.preventDefault()
  selectedFile.value = row
  menuPositioned.value = false
  menuX.value = event.clientX
  menuY.value = event.clientY
  menuOpen.value = true
  await nextTick()
  if (!menuOpen.value || !menuElement.value) return
  const pad = 8
  const { width, height } = menuElement.value.getBoundingClientRect()
  menuX.value = Math.max(pad, Math.min(event.clientX, window.innerWidth - width - pad))
  menuY.value = Math.max(pad, Math.min(event.clientY, window.innerHeight - height - pad))
  menuElement.value.scrollTop = 0
  menuPositioned.value = true
}

const collapseSelectedDir = () => {
  const entry = selectedFile.value
  closeMenu()
  if (entry?.isDirectory) workspaceStore.collapseDir(entry.relativePath).catch(console.error)
}

const handleRowClick = (_event: MouseEvent, row: FsEntry, isMulti: boolean) => {
  workspaceStore.selectPath(row.relativePath, isMulti, false)
  if (isMulti) return

  if (row.isDirectory) {
    workspaceStore.selectDir(row.relativePath)
    workspaceStore.toggleDirExpanded(row.relativePath)
  } else {
    workspaceStore.openPreviewFileTab(row.relativePath)
  }
}

const handleRightClick = (event: MouseEvent, row: FsEntry) => {
  event.stopPropagation()
  workspaceStore.selectPath(row.relativePath, false, true)
  openMenu(event, row)
}

const focusInlineInput = async () => {
  await nextTick()
  inlineInput.value?.focus()
  inlineInput.value?.select()
}

const ensureDirExpanded = async (dirRelativePath: string) => {
  if (!dirRelativePath) return
  if (!isExpanded(dirRelativePath)) {
    await workspaceStore.toggleDirExpanded(dirRelativePath)
  } else if (workspaceStore.activeWorkspaceId && !workspaceStore.dirEntries[workspaceStore.keyOfDir(dirRelativePath)]) {
    await workspaceStore.loadDir(workspaceStore.activeWorkspaceId, dirRelativePath)
  }
}

const startCreateFileInDir = async (parentDir: string) => {
  await ensureDirExpanded(parentDir)
  inlineEdit.value = { mode: 'create-file', parentDir, targetPath: '', value: INLINE_MARKDOWN_FILENAME }
  await focusInlineInput()
}

const startCreateFile = async (entry: FsEntry | null) => {
  closeMenu()
  await startCreateFileInDir(getCreateTargetDir(entry))
}

const startCreateFolderFromCurrentDir = async () => {
  closeMenu()
  const parentDir = workspaceStore.getCurrentDir()
  await ensureDirExpanded(parentDir)
  inlineEdit.value = { mode: 'create-folder', parentDir, targetPath: '', value: 'New Folder' }
  await focusInlineInput()
}

const startCreateFolder = async (entry: FsEntry | null) => {
  closeMenu()
  const parentDir = getCreateTargetDir(entry)
  await ensureDirExpanded(parentDir)
  inlineEdit.value = { mode: 'create-folder', parentDir, targetPath: '', value: 'New Folder' }
  await focusInlineInput()
}

const pathBaseName = (relativePath: string) => relativePath.split('/').filter(Boolean).pop() || relativePath

const startRename = async (relativePath: string) => {
  closeMenu()
  const row = flattened.value.find((item): item is FlatEntryRow => item.kind === 'entry' && item.entry.relativePath === relativePath)
  const fallbackEntry = {
    name: pathBaseName(relativePath),
    isDirectory: Boolean(workspaceStore.dirEntries[workspaceStore.keyOfDir(relativePath)]),
  }
  const entry = row?.entry || fallbackEntry
  inlineEdit.value = {
    mode: 'rename',
    parentDir: row ? getCreateTargetDir(row.entry) : '',
    targetPath: relativePath,
    targetName: entry.name,
    targetIsDirectory: entry.isDirectory,
    value: getRenameInputName(entry),
  }
  await focusInlineInput()
}

const cancelInlineEdit = () => {
  inlineEdit.value = null
}

const submitInlineEdit = async () => {
  const edit = inlineEdit.value
  if (!edit) return

  inlineEdit.value = null
  const value = edit.value.trim()
  if (!value) return

  if (edit.mode === 'rename') {
    const entry = {
      name: edit.targetName || pathBaseName(edit.targetPath),
      isDirectory: Boolean(edit.targetIsDirectory),
    }
    const nextName = buildRenameName(entry, value)
    if (nextName === entry.name) return
    await workspaceStore.renameEntry(edit.targetPath, nextName)
  } else if (edit.mode === 'create-file') {
    await workspaceStore.createMarkdown(buildCreateMarkdownName(value), edit.parentDir)
  } else {
    await workspaceStore.createFolder(value, edit.parentDir)
  }
}

const addFile = async () => {
  await startCreateFile(selectedFile.value)
}

const addFolder = async () => {
  await startCreateFolder(selectedFile.value)
}

const removeEntry = async (relativePath: string) => {
  if (workspaceStore.selectedPaths.includes(relativePath)) {
    await workspaceStore.deleteEntries(workspaceStore.selectedPaths)
  } else {
    await workspaceStore.deleteEntries([relativePath])
  }
  closeMenu()
}

const onDragStart = (event: DragEvent, entry: FsEntry) => {
  let pathsToDrag = [entry.relativePath]
  if (workspaceStore.selectedPaths.includes(entry.relativePath)) {
    pathsToDrag = [...workspaceStore.selectedPaths]
  } else {
    workspaceStore.selectPath(entry.relativePath, false, false)
  }

  const workspaceId = workspaceStore.activeWorkspaceId
  if (event.dataTransfer && workspaceId) {
    event.dataTransfer.setData(WORKSPACE_FILE_DRAG_TYPE, JSON.stringify({ workspaceId, paths: pathsToDrag }))
    event.dataTransfer.effectAllowed = 'copyMove'
  }

  const dragImage = document.createElement('div')
  dragImage.textContent = pathsToDrag.length > 1 ? `Move ${pathsToDrag.length} items` : entry.name
  dragImage.className = 'bg-accent text-white px-3 py-1 rounded text-sm whitespace-nowrap fixed -top-[1000px]'
  document.body.appendChild(dragImage)
  event.dataTransfer?.setDragImage(dragImage, 10, 10)
  setTimeout(() => document.body.removeChild(dragImage), 0)
}

const onDropToDir = async (event: DragEvent, dirRelativePath: string) => {
  event.preventDefault()
  externalDropRowKey.value = ''
  const dropPayload = captureFileTreeDrop(event.dataTransfer)
  const internalPayload = event.dataTransfer?.getData(WORKSPACE_FILE_DRAG_TYPE)
  const targetDir = await getParentDirFromPath(dirRelativePath)

  if (dropPayload.kind === 'external') {
    dropErrorMessage.value = ''
    dropTechnicalDetail.value = ''
    const sourcePaths = dropPayload.sourcePaths
    if (sourcePaths.length === 0) {
      dropErrorMessage.value = '无法读取拖入文件，请从系统文件资源管理器重新拖入。'
      dropTechnicalDetail.value = 'Electron did not expose native paths for the dropped File objects.'
      return
    }
    const workspaceId = workspaceStore.activeWorkspaceId
    if (!workspaceId) return
    workspaceStore.setBusy(true, sourcePaths.length > 1 ? `正在复制 ${sourcePaths.length} 个项目...` : '正在复制文件...')
    try {
      const result = await window.electronAPI.fs.copyExternal(workspaceId, sourcePaths, targetDir)
      if (!result.success) {
        dropErrorMessage.value = '文件复制失败，请检查目标目录、重名文件或文件占用情况。'
        dropTechnicalDetail.value = result.error || 'Unknown external file copy error.'
        return
      }
      await workspaceStore.loadDir(workspaceId, targetDir)
      if (targetDir) await ensureDirExpanded(targetDir)
    } catch (error) {
      dropErrorMessage.value = '文件复制失败，请稍后重试。'
      dropTechnicalDetail.value = error instanceof Error ? error.message : String(error)
    } finally {
      workspaceStore.setBusy(false)
    }
    return
  }

  let draggedPaths: string[] = []

  try {
    const transfer = internalPayload ? parseWorkspaceFileTransfer(internalPayload) : undefined
    if (internalPayload && (!transfer || transfer.workspaceId !== workspaceStore.activeWorkspaceId)) return
    const data = dropPayload.text
    if (transfer) draggedPaths = transfer.paths
    else if (data) {
      const parsed = JSON.parse(data)
      if (Array.isArray(parsed)) draggedPaths = parsed
    }
  } catch {
    const raw = dropPayload.text
    if (raw) draggedPaths = [raw]
  }

  if (draggedPaths.length === 0) return
  const toMove = draggedPaths.filter((from) => {
    if (!from || from === targetDir) return false
    const name = from.split('/').pop() || from
    const to = (targetDir ? `${targetDir}/${name}` : name).replace(/\/{2,}/g, '/')
    return to !== from
  })

  if (toMove.length > 0) {
    await workspaceStore.moveEntries(toMove, targetDir)
  }
}

const allowDrop = (event: DragEvent) => {
  event.preventDefault()
  if (event.dataTransfer) {
    event.dataTransfer.dropEffect = event.dataTransfer.types.includes('Files') ? 'copy' : 'move'
  }
}

const handleDragOver = (event: DragEvent, rowKey: string) => {
  allowDrop(event)
  externalDropRowKey.value = event.dataTransfer?.types.includes('Files') ? rowKey : ''
}

const handleDragLeave = (event: DragEvent, rowKey: string) => {
  const currentTarget = event.currentTarget
  const relatedTarget = event.relatedTarget
  if (currentTarget instanceof Node && relatedTarget instanceof Node && currentTarget.contains(relatedTarget)) return
  if (externalDropRowKey.value === rowKey) externalDropRowKey.value = ''
}

const clearExternalDropState = () => {
  externalDropRowKey.value = ''
}

const isInsideFileTreeRow = (target: EventTarget | null) =>
  target instanceof Element && Boolean(target.closest('[data-file-tree-row]'))

const handleRootDragOver = (event: DragEvent) => {
  if (isInsideFileTreeRow(event.target)) return
  handleDragOver(event, '__root__')
}

const handleRootDrop = (event: DragEvent) => {
  if (isInsideFileTreeRow(event.target)) return
  void onDropToDir(event, '')
}

const isCreatingInDir = (dirRelativePath: string) => {
  const edit = inlineEdit.value
  return Boolean(edit && (edit.mode === 'create-file' || edit.mode === 'create-folder') && edit.parentDir === dirRelativePath)
}

const isRenaming = (relativePath: string) => {
  const edit = inlineEdit.value
  return Boolean(edit && edit.mode === 'rename' && edit.targetPath === relativePath)
}

const isRowDraggable = (row: FlatRow): row is FlatEntryRow =>
  row.kind === 'entry' && !isRenaming(row.entry.relativePath)

const handleRowDragStart = (event: DragEvent, row: FlatRow) => {
  if (!isRowDraggable(row)) {
    event.preventDefault()
    return
  }

  onDragStart(event, row.entry)
}

const getRowClass = (row: FlatRow) => {
  if (row.kind === 'inline-create') return 'border-accent bg-accent-soft text-text-main'

  const state = getFileTreeRowVisualState({
    relativePath: row.entry.relativePath,
    selectedPaths: workspaceStore.selectedPaths,
    activeFileRelativePath: activeFileRel.value,
    fileTreeFocused: fileTreeFocused.value,
    isDirectory: row.entry.isDirectory,
    isDropTarget: externalDropRowKey.value === row.key,
  })

  if (state === 'selected' || state === 'drop') return 'border-accent bg-accent-soft text-text-main'
  if (state === 'selected-inactive') return 'border-accent/40 bg-accent-soft/40 text-text-main'
  if (state === 'active-inactive') return 'border-accent/30 bg-accent-soft/25 text-text-main'
  return ''
}

const flattened = computed((): FlatRow[] => {
  const result: FlatRowBase[] = []

  const insertCreateRow = (dirRelativePath: string, depth: number) => {
    if (!isCreatingInDir(dirRelativePath)) return
    result.push({ kind: 'inline-create', key: `inline-create:${dirRelativePath}`, depth, parentDir: dirRelativePath })
  }

  const walk = (dirRelativePath: string, entries: FsEntry[], depth: number) => {
    insertCreateRow(dirRelativePath, depth)
    for (const entry of entries.filter(shouldShowEntry)) {
      result.push({ kind: 'entry', key: entry.relativePath, entry, depth })
      if (entry.isDirectory && isExpanded(entry.relativePath)) {
        walk(entry.relativePath, getChildren(entry.relativePath), depth + 1)
      }
    }
  }

  walk('', getChildren(''), 0)
  return appendTreeGuides(result)
})

const handleCopyPath = () => {
  if (!selectedFile.value || !workspaceStore.activeWorkspace) return
  const wsPath = workspaceStore.activeWorkspace.path
  const sep = wsPath.includes('\\') ? '\\' : '/'
  const root = wsPath.endsWith(sep) ? wsPath.slice(0, -1) : wsPath
  const absPath = `${root}${sep}${selectedFile.value.relativePath.split('/').join(sep)}`
  navigator.clipboard.writeText(absPath).catch(() => {})
  closeMenu()
}

const handleCopyRelativePath = () => {
  if (!selectedFile.value) return
  navigator.clipboard.writeText(selectedFile.value.relativePath).catch(() => {})
  closeMenu()
}

const clipboardPaths = () => {
  const paths = [...workspaceStore.selectedPaths]
  if (paths.length === 0 && selectedFile.value && selectedFile.value.relativePath) {
    paths.push(selectedFile.value.relativePath)
  }
  return paths
}

const handleCopyEntries = () => {
  const paths = clipboardPaths()
  if (paths.length === 0) return
  fileClipboard.value = { mode: 'copy', paths }
  const workspaceId = workspaceStore.activeWorkspaceId
  if (workspaceId) void window.electronAPI.fs.copyWorkspaceFileReferences(workspaceId, paths).catch(console.error)
  closeMenu()
}

const handleCutEntries = () => {
  const paths = clipboardPaths()
  if (paths.length === 0) return
  fileClipboard.value = { mode: 'cut', paths }
  closeMenu()
}

const pasteTargetDir = async () => {
  const target = selectedFile.value
  if (!target || target.relativePath === '') return workspaceStore.getCurrentDir()
  return getParentDirFromPath(target.relativePath)
}

const keyboardPasteTargetDir = async () => {
  const selected = workspaceStore.selectedPaths
  if (selected.length === 1 && selected[0]) {
    const isFile = await workspaceStore.isFile(selected[0])
    if (!isFile) return selected[0]
  }
  return workspaceStore.getCurrentDir()
}

const handlePasteEntries = async (targetDirOverride?: string) => {
  const clip = fileClipboard.value
  const targetDir = targetDirOverride ?? (await pasteTargetDir())

  if (clip && clip.paths.length > 0) {
    if (clip.mode === 'cut') {
      await workspaceStore.moveEntries(clip.paths, targetDir)
      fileClipboard.value = null
    } else {
      await workspaceStore.copyEntries(clip.paths, targetDir)
    }
    closeMenu()
    return
  }

  const r = await window.electronAPI.fs.clipboardReadFiles()
  const workspaceId = workspaceStore.activeWorkspaceId
  if (!workspaceId) return
  if (r.success && r.data && r.data.length > 0) {
    dropErrorMessage.value = ''
    dropTechnicalDetail.value = ''
    workspaceStore.setBusy(true, r.data.length > 1 ? `正在粘贴 ${r.data.length} 个项目...` : '正在粘贴文件...')
    try {
      const result = await window.electronAPI.fs.copyExternal(workspaceId, r.data, targetDir)
      if (!result.success) {
        dropErrorMessage.value = '文件粘贴失败，请检查目标目录、重名文件或文件占用情况。'
        dropTechnicalDetail.value = result.error || 'Unknown clipboard file copy error.'
        return
      }
      await workspaceStore.loadDir(workspaceId, targetDir)
      if (targetDir) await ensureDirExpanded(targetDir)
    } catch (error) {
      dropErrorMessage.value = '文件粘贴失败，请稍后重试。'
      dropTechnicalDetail.value = error instanceof Error ? error.message : String(error)
    } finally {
      workspaceStore.setBusy(false)
    }
    closeMenu()
    return
  }

  // 剪贴板里没有文件路径时，尝试把剪贴板图片保存为文件（如 Snipaste 截图、网页复制的图片）
  dropErrorMessage.value = ''
  dropTechnicalDetail.value = ''
  workspaceStore.setBusy(true, '正在粘贴剪贴板图片...')
  try {
    const imageResult = await window.electronAPI.fs.clipboardPasteImage(workspaceId, targetDir)
    if (!imageResult.success) {
      dropErrorMessage.value = '剪贴板中没有可粘贴的文件或图片，请先在系统中复制文件、或截图后复制。'
      dropTechnicalDetail.value = [r.error, imageResult.error].filter(Boolean).join('；') || 'Clipboard contains neither file paths nor an image.'
      return
    }
    await workspaceStore.loadDir(workspaceId, targetDir)
    if (targetDir) await ensureDirExpanded(targetDir)
  } catch (error) {
    dropErrorMessage.value = '剪贴板图片粘贴失败，请稍后重试。'
    dropTechnicalDetail.value = error instanceof Error ? error.message : String(error)
  } finally {
    workspaceStore.setBusy(false)
  }
  closeMenu()
}

const handleRevealInExplorer = async () => {
  if (!selectedFile.value) return
  await workspaceStore.showItemInFolder(selectedFile.value.relativePath)
  closeMenu()
}

const updateFileTreeFocus = (event: Event) => {
  const target = event.target
  fileTreeFocused.value = target instanceof Node && Boolean(fileTreeRoot.value?.contains(target))
}

const onGlobalPointerDown = (event: PointerEvent) => {
  updateFileTreeFocus(event)
  closeMenu()
}
const onGlobalFocusIn = (event: FocusEvent) => updateFileTreeFocus(event)
const onWindowBlur = () => { fileTreeFocused.value = false }
const onGlobalKeyDown = (e: KeyboardEvent) => {
  if (noteTemplateDialogOpen.value) return
  handleFileTreeGlobalKeyDown({
    event: e,
    platform,
    shortcuts: settingsStore.appShortcuts,
    selectedPaths: workspaceStore.selectedPaths,
    fileTreeFocused: fileTreeFocused.value,
    hasInlineEdit: Boolean(inlineEdit.value),
    activeElement: document.activeElement,
    closeMenu,
    startRename,
    deleteEntries: (paths) => workspaceStore.deleteEntries(paths),
    copyEntries: () => handleCopyEntries(),
    cutEntries: () => handleCutEntries(),
    pasteEntries: () => keyboardPasteTargetDir().then((dir) => handlePasteEntries(dir)).catch(console.error),
  })
}

const onCreateFileRequest = () => openNoteTemplateDialog()

const onRevealActiveFileRequest = () => {
  revealActiveFileRow(activeFileRel.value).catch(console.error)
}

const retryRootLoad = () => {
  const workspaceId = workspaceStore.activeWorkspaceId
  if (!workspaceId) return
  workspaceStore.loadDir(workspaceId, '').catch(console.error)
}

onMounted(() => {
  window.addEventListener('resize', closeMenu)
  window.addEventListener('pointerdown', onGlobalPointerDown)
  window.addEventListener('focusin', onGlobalFocusIn)
  window.addEventListener('blur', onWindowBlur)
  window.addEventListener('keydown', onGlobalKeyDown)
  document.addEventListener('drop', clearExternalDropState, { capture: true })
  document.addEventListener('dragend', clearExternalDropState, { capture: true })
  window.addEventListener('blur', clearExternalDropState)
  window.addEventListener(FILE_TREE_CREATE_FILE_EVENT, onCreateFileRequest)
  window.addEventListener(FILE_TREE_REVEAL_ACTIVE_FILE_EVENT, onRevealActiveFileRequest)
  window.addEventListener('keydown', onTrashDialogKeyDown)
})

watch(activeFileRel, (relativePath) => {
  revealActiveFileRow(relativePath).catch(console.error)
}, { immediate: true })

watch(() => workspaceStore.activeWorkspaceId, () => {
  sortCache.clear()
})

onUnmounted(() => {
  window.removeEventListener('resize', closeMenu)
  window.removeEventListener('pointerdown', onGlobalPointerDown)
  window.removeEventListener('focusin', onGlobalFocusIn)
  window.removeEventListener('blur', onWindowBlur)
  window.removeEventListener('keydown', onGlobalKeyDown)
  document.removeEventListener('drop', clearExternalDropState, { capture: true })
  document.removeEventListener('dragend', clearExternalDropState, { capture: true })
  window.removeEventListener('blur', clearExternalDropState)
  window.removeEventListener(FILE_TREE_CREATE_FILE_EVENT, onCreateFileRequest)
  window.removeEventListener(FILE_TREE_REVEAL_ACTIVE_FILE_EVENT, onRevealActiveFileRequest)
  window.removeEventListener('keydown', onTrashDialogKeyDown)
  rowElements.clear()
})
</script>

<template>
  <div ref="fileTreeRoot" class="h-full min-h-0 flex flex-col">
    <div class="shrink-0 px-4 py-3 text-sm font-semibold text-text-main flex items-center justify-between gap-2">
      <span>文件</span>
      <div class="flex items-center gap-0.5">
        <button
          title="新建文件"
          class="w-6 h-6 inline-flex items-center justify-center rounded text-text-muted hover:bg-accent-soft hover:text-text-main"
          @click="openNoteTemplateDialog"
        >
          <FilePlus2 :size="14" />
        </button>
        <button
          title="新建文件夹"
          class="w-6 h-6 inline-flex items-center justify-center rounded text-text-muted hover:bg-accent-soft hover:text-text-main"
          @click="startCreateFolderFromCurrentDir"
        >
          <FolderPlus :size="14" />
        </button>
        <button
          title="按创建时间升序"
          class="w-6 h-6 inline-flex items-center justify-center rounded text-text-muted hover:bg-accent-soft hover:text-text-main"
          :class="workspaceStore.fileSortMode === 'created-asc' ? 'text-text-main bg-accent-soft' : ''"
          @click="toggleFileSort('created-asc')"
        >
          <CalendarArrowUp :size="14" />
        </button>
        <button
          title="按创建时间降序"
          class="w-6 h-6 inline-flex items-center justify-center rounded text-text-muted hover:bg-accent-soft hover:text-text-main"
          :class="workspaceStore.fileSortMode === 'created-desc' ? 'text-text-main bg-accent-soft' : ''"
          @click="toggleFileSort('created-desc')"
        >
          <CalendarArrowDown :size="14" />
        </button>
        <button
          title="全部折叠"
          aria-label="全部折叠"
          class="w-6 h-6 inline-flex items-center justify-center rounded text-text-muted hover:bg-accent-soft hover:text-text-main"
          @click="workspaceStore.collapseAllDirs()"
        >
          <ListCollapse :size="14" />
        </button>
        <button
          title="回收站"
          class="w-6 h-6 inline-flex items-center justify-center rounded text-text-muted hover:bg-accent-soft hover:text-text-main"
          @click="openTrashDialog"
        >
          <Trash2 :size="14" />
        </button>
      </div>
    </div>

    <div v-if="workspaceStore.workspaces.length === 0" class="p-4">
      <div class="text-sm font-semibold text-text-main">暂未打开工作空间。请从本地文件夹开始使用</div>
      <div class="mt-2 text-xs text-text-muted">请选择或创建一个本地文件夹作为您的工作空间。</div>
      <div class="mt-4 grid grid-cols-1 gap-2">
        <button
          class="w-full px-3 py-2 rounded-lg bg-accent hover:bg-accent-hover text-white text-sm cursor-pointer"
          @click="workspaceStore.openWorkspaceInNewWindowFlow()"
        >
          打开工作空间 ({{ formatAppShortcut(settingsStore.appShortcuts.openWorkspace, platform) }})
        </button>
        <button
          class="w-full px-3 py-2 rounded-lg bg-accent hover:bg-accent-hover text-white text-sm cursor-pointer"
          @click="workspaceStore.newWorkspaceInNewWindowFlow()"
        >
          新建工作空间 ({{ formatAppShortcut(settingsStore.appShortcuts.newWorkspace, platform) }})
        </button>
      </div>
    </div>

    <div
      v-if="workspaceStore.activeWorkspaceId"
      class="min-h-0 flex-1 overflow-y-auto px-2 pt-2 pb-2 focus-scrollbar"
      :class="externalDropRowKey === '__root__' ? 'border-l-2 border-accent bg-accent-soft/40' : ''"
      @click.self="workspaceStore.clearSelection()"
      @contextmenu.self="(e) => { workspaceStore.clearSelection(); openMenu(e, { name: '', relativePath: '', isDirectory: true, size: 0, mtimeMs: 0, birthtimeMs: 0 }) }"
      @dragover="handleRootDragOver"
      @dragleave="(e) => handleDragLeave(e, '__root__')"
      @drop="handleRootDrop"
    >
      <div v-if="dropErrorMessage" class="mx-1 mb-2 rounded-lg border border-danger/25 bg-danger/5 px-3 py-2 text-xs text-danger">
        <div>{{ dropErrorMessage }}</div>
        <details v-if="dropTechnicalDetail" class="mt-1 text-text-muted">
          <summary class="cursor-pointer">技术详情</summary>
          <div class="mt-1 break-all font-mono text-[11px]">{{ dropTechnicalDetail }}</div>
        </details>
      </div>
      <div v-if="isInitialRootLoading" class="flex items-center gap-2 px-2 py-3 text-sm text-text-muted" role="status">
        <LoaderCircle :size="16" class="shrink-0 animate-spin text-accent" />
        <span>正在加载文件…</span>
      </div>

      <div v-else-if="rootLoadState === 'error'" class="mx-1 rounded-lg border border-danger/25 bg-danger/5 px-3 py-3">
        <div class="text-sm font-medium text-text-main">文件加载失败</div>
        <div class="mt-1 text-xs text-text-muted">请检查工作空间是否仍可访问，然后重试。</div>
        <button
          class="mt-3 inline-flex items-center gap-1.5 rounded-md bg-accent px-2.5 py-1.5 text-xs text-white hover:bg-accent-hover"
          @click="retryRootLoad"
        >
          <RefreshCw :size="13" />
          重新加载
        </button>
        <details v-if="rootLoadError" class="mt-2 text-xs text-text-subtle">
          <summary class="cursor-pointer">技术详情</summary>
          <div class="mt-1 break-all">{{ rootLoadError }}</div>
        </details>
      </div>

      <div v-else-if="rootLoadState === 'loaded' && flattened.length === 0" class="px-2 py-2 rounded-md text-sm text-text-subtle">
        空文件夹
      </div>

      <div
        v-for="row in flattened"
        :key="row.key"
        data-file-tree-row
        :ref="(el) => row.kind === 'entry' && setRowElement(row.entry.relativePath, el)"
        class="group relative flex items-center gap-2 py-1.5 px-2 rounded-md border-l-2 border-transparent text-text-muted hover:bg-accent-soft hover:text-text-main"
        :style="{ paddingLeft: `${8 + row.depth * 14}px` }"
        :class="getRowClass(row)"
        :draggable="isRowDraggable(row)"
        @dragstart="(e) => handleRowDragStart(e, row)"
        @click.exact="row.kind === 'entry' && handleRowClick($event, row.entry, false)"
        @dblclick.exact="row.kind === 'entry' && !row.entry.isDirectory && workspaceStore.openFileTab(row.entry.relativePath)"
        @click.ctrl.exact="row.kind === 'entry' && handleRowClick($event, row.entry, true)"
        @click.meta.exact="row.kind === 'entry' && handleRowClick($event, row.entry, true)"
        @contextmenu="(e) => row.kind === 'entry' && handleRightClick(e, row.entry)"
        @dragover.capture="(e) => row.kind === 'entry' && handleDragOver(e, row.key)"
        @dragleave.capture="(e) => row.kind === 'entry' && handleDragLeave(e, row.key)"
        @drop.capture.stop="(e) => row.kind === 'entry' && onDropToDir(e, row.entry.relativePath)"
      >
        <span
          v-for="(guide, guideIndex) in row.guides"
          :key="guideIndex"
          class="pointer-events-none absolute top-0 border-l border-border-soft"
          :class="guide === 'none' ? 'hidden' : guide === 'continue' ? 'h-full' : 'h-1/2'"
          :style="{ left: `${8 + guideIndex * 14 + 7}px` }"
        ></span>
        <template v-if="row.kind === 'inline-create'">
          <div class="w-6 h-6"></div>
          <input
            :ref="setInlineInput"
            v-model="inlineEditValue"
            class="flex-1 min-w-0 rounded border border-accent bg-panel px-1.5 py-0.5 text-sm text-text-main outline-none"
            @click.stop
            @dblclick.stop
            @pointerdown.stop
            @keydown.enter.prevent.stop="submitInlineEdit"
            @keydown.esc.prevent.stop="cancelInlineEdit"
            @blur="submitInlineEdit"
          />
        </template>
        <template v-else>
          <button
            v-if="row.entry.isDirectory"
            class="w-6 h-6 inline-flex items-center justify-center rounded hover:bg-accent-soft text-text-muted"
            @click.stop="toggle(row.entry.relativePath)"
          >
            <ChevronRight
              :size="14"
              :class="['transition-transform', isExpanded(row.entry.relativePath) ? 'rotate-90' : 'rotate-0']"
            />
          </button>
          <div v-else class="w-6 h-6"></div>

          <input
            v-if="isRenaming(row.entry.relativePath)"
            :ref="setInlineInput"
            v-model="inlineEditValue"
            class="flex-1 min-w-0 rounded border border-accent bg-panel px-1.5 py-0.5 text-sm text-text-main outline-none"
            @click.stop
            @dblclick.stop
            @pointerdown.stop
            @keydown.enter.prevent.stop="submitInlineEdit"
            @keydown.esc.prevent.stop="cancelInlineEdit"
            @blur="submitInlineEdit"
          />
          <template v-else>
            <div class="flex-1 min-w-0 text-left text-sm truncate select-none" :title="row.entry.name">
              {{ getEntryDisplayName(row.entry) }}
            </div>
            <div
              v-if="getEntryDisplayExt(row.entry) && getEntryDisplayExt(row.entry) !== '.md'"
              class="shrink-0 rounded-md bg-panel-soft px-1.5 py-0.5 text-[11px] leading-4 text-text-muted select-none"
            >
              {{ getEntryDisplayExt(row.entry) }}
            </div>
          </template>
        </template>
      </div>

      <Teleport to="body">
      <div
        v-if="menuOpen && selectedFile"
        ref="menuElement"
        class="fixed z-50 w-[180px] max-w-[calc(100vw-16px)] max-h-[calc(100vh-16px)] overflow-y-auto rounded-lg border border-border-soft bg-panel shadow-xl py-1 text-text-main"
        :style="{ left: `${menuX}px`, top: `${menuY}px`, visibility: menuPositioned ? 'visible' : 'hidden' }"
        style="-webkit-app-region: no-drag"
        @pointerdown.stop
        @contextmenu.prevent
      >
        <button
          title="新建笔记"
          class="w-full px-3 py-2 text-left text-sm hover:bg-accent-soft"
          @click="addFile"
        >
          新建笔记
        </button>
        <button
          title="新建文件夹"
          class="w-full px-3 py-2 text-left text-sm hover:bg-accent-soft"
          @click="addFolder"
        >
          新建文件夹
        </button>
        <button
          v-if="selectedFile.isDirectory"
          title="折叠"
          class="w-full px-3 py-2 text-left text-sm hover:bg-accent-soft"
          @click="collapseSelectedDir"
        >
          折叠
        </button>
        <button
          v-if="workspaceStore.selectedPaths.length === 1"
          class="w-full px-3 py-2 text-left text-sm hover:bg-accent-soft flex items-center justify-between gap-3"
          title="重命名"
          @click="startRename(workspaceStore.selectedPaths[0])"
        >
          <span>重命名</span>
          <span class="text-xs text-text-subtle">F2</span>
        </button>
        <button
          v-if="selectedFile.relativePath !== ''"
          class="w-full px-3 py-2 text-left text-sm hover:bg-accent-soft"
          title="删除"
          @click="removeEntry(workspaceStore.selectedPaths[0])"
        >
          删除
        </button>
        <button
          v-if="workspaceStore.selectedPaths.length > 0"
          class="w-full px-3 py-2 text-left text-sm hover:bg-accent-soft flex items-center justify-between gap-3"
          title="复制"
          @click="handleCopyEntries"
        >
          <span>复制</span>
          <span class="text-xs text-text-subtle">{{ isMac ? '⌘C' : 'Ctrl+C' }}</span>
        </button>
        <button
          v-if="workspaceStore.selectedPaths.length > 0"
          class="w-full px-3 py-2 text-left text-sm hover:bg-accent-soft flex items-center justify-between gap-3"
          title="剪切"
          @click="handleCutEntries"
        >
          <span>剪切</span>
          <span class="text-xs text-text-subtle">{{ isMac ? '⌘X' : 'Ctrl+X' }}</span>
        </button>
        <button
          class="w-full px-3 py-2 text-left text-sm hover:bg-accent-soft flex items-center justify-between gap-3"
          title="粘贴"
          @click="handlePasteEntries().catch(console.error)"
        >
          <span>粘贴</span>
          <span class="text-xs text-text-subtle">{{ isMac ? '⌘V' : 'Ctrl+V' }}</span>
        </button>
        <div v-if="selectedFile.relativePath !== ''" class="h-px bg-accent-soft my-1"></div>
        <button v-if="selectedFile.relativePath !== ''" class="w-full px-3 py-2 text-left text-sm hover:bg-accent-soft" @click="handleCopyPath">
          复制绝对路径
        </button>
        <button v-if="selectedFile.relativePath !== ''" class="w-full px-3 py-2 text-left text-sm hover:bg-accent-soft" @click="handleCopyRelativePath">
          复制相对路径
        </button>
        <div v-if="selectedFile.relativePath !== ''" class="h-px bg-accent-soft my-1"></div>
        <button class="w-full px-3 py-2 text-left text-sm hover:bg-accent-soft" @click="handleRevealInExplorer">
          在文件资源管理器中显示
        </button>
      </div>
      </Teleport>
    </div>
  </div>

  <div
    v-if="trashDialogOpen"
    class="fixed inset-0 z-50 flex items-center justify-center bg-overlay p-6"
    @pointerdown.self="closeTrashDialog"
  >
    <div class="w-full max-w-lg rounded-xl border border-border-soft bg-panel shadow-2xl overflow-hidden" style="-webkit-app-region: no-drag">
      <div class="flex items-center justify-between px-4 py-3 border-b border-border-soft">
        <div class="text-sm font-semibold text-text-main">回收站 · Looma 关闭时自动清空进入系统回收站</div>
        <button
          title="关闭"
          class="w-6 h-6 inline-flex items-center justify-center rounded text-text-muted hover:bg-accent-soft hover:text-text-main"
          @click="closeTrashDialog"
        >
          <span class="text-sm leading-none">✕</span>
        </button>
      </div>
      <div class="max-h-[60vh] overflow-y-auto p-3">
        <div v-if="trashLoading" class="py-8 text-center text-sm text-text-muted">正在加载…</div>
        <div v-else-if="trashError" class="py-8 text-center text-sm text-danger">{{ trashError }}</div>
        <div v-else-if="trashItems.length === 0" class="py-8 text-center text-sm text-text-muted">回收站是空的</div>
        <div v-else class="flex flex-col gap-1">
          <div
            v-for="item in trashItems"
            :key="item.trashRelativePath"
            class="flex items-center gap-3 rounded-md px-2 py-1.5 hover:bg-accent-soft"
          >
            <div class="flex-1 min-w-0">
              <div class="text-sm text-text-main truncate select-none" :title="item.originalName">
                {{ item.originalName }}
              </div>
              <div class="text-xs text-text-subtle">
                {{ formatTrashTime(item.deletedAtMs) }} · {{ formatTrashSize(item) }}
              </div>
            </div>
            <button
              class="shrink-0 rounded-md bg-accent px-2.5 py-1 text-xs text-white hover:bg-accent-hover"
              @click="restoreTrashItem(item)"
            >
              恢复
            </button>
          </div>
        </div>
      </div>
    </div>
  </div>

  <NoteTemplateDialog
    :open="noteTemplateDialogOpen"
    :workspace-id="noteTemplateWorkspaceId"
    :parent-dir-relative-path="noteTemplateParentDir"
    @close="closeNoteTemplateDialog"
    @blank="createBlankFromTemplateDialog"
    @created="completeTemplateCreation"
  />
</template>
