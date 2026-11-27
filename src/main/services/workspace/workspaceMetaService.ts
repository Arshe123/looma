import fs from 'fs/promises'
import path from 'path'
import type { Result } from '../../../shared/types/Result'
import { normalizeSidebarLayout, type SidebarLayout } from '../../../shared/types/sidebar-layout'
import { workspaceService } from './workspaceService'

const META_DIR_NAME = '.looma'
const META_FILE_NAME = 'workspace.json'

export type WorkspaceTab =
  | { id: string; kind: 'file'; relativePath: string }
  | { id: string; kind: 'system'; page: 'settings' }

export interface WorkspaceMeta {
  expandedDirs: string[]
  selectedPaths: string[]
  noteOrder: Record<string, string[]>
  openedFiles?: string[]
  activeFile?: string
  tabs?: WorkspaceTab[]
  activeTabId?: string
  fileSessions?: Record<string, any>
  outlineExpandedHeadingIds?: Record<string, string[]>
  outlineExpansionStateVersion?: 1
  activeSidebarPanel?: 'files' | 'outline' | 'ai' | 'graph' | null
  fileSidebarOpen?: boolean
  activeAuxiliaryPanel?: 'outline' | 'ai' | 'graph' | null
  sidebarLayout?: SidebarLayout
  sidebarPanels?: { id: 'files' | 'outline' | 'ai' | 'graph'; size: number }[]
  fileSortMode?: 'name' | 'created-asc' | 'created-desc'
  fileCreationTimes?: Record<string, number>
  trashedFileCreationTimes?: Record<string, { restoreTo: string; entries: Record<string, number> }>
}

// Helper to get workspace root path by ID
const getWorkspacePath = async (workspaceId: string): Promise<string | null> => {
  const stateRes = await workspaceService.getState()
  if (!stateRes.success || !stateRes.data) return null
  const ws = stateRes.data.workspaces.find(w => w.id === workspaceId)
  return ws ? ws.path : null
}

const getMetaDirPath = async (workspaceId: string): Promise<string | null> => {
  const wsPath = await getWorkspacePath(workspaceId)
  if (!wsPath) return null
  return path.join(wsPath, META_DIR_NAME)
}

const getMetaPath = async (workspaceId: string): Promise<string | null> => {
  const dirPath = await getMetaDirPath(workspaceId)
  if (!dirPath) return null
  return path.join(dirPath, META_FILE_NAME)
}

const defaultMeta: WorkspaceMeta = {
  expandedDirs: [],
  selectedPaths: [],
  noteOrder: {},
}

// Simple file locking mechanism for concurrency
const lockFile = async (filePath: string, maxRetries = 5, retryDelay = 50) => {
  const lockPath = `${filePath}.lock`
  for (let i = 0; i < maxRetries; i++) {
    try {
      await fs.writeFile(lockPath, String(process.pid), { flag: 'wx' })
      return async () => {
        try { await fs.unlink(lockPath) } catch {}
      }
    } catch (err: any) {
      if (err.code !== 'EEXIST') throw err
      await new Promise(resolve => setTimeout(resolve, retryDelay))
    }
  }
  // Force take lock if stale
  try { await fs.unlink(lockPath) } catch {}
  await fs.writeFile(lockPath, String(process.pid), { flag: 'wx' })
  return async () => {
    try { await fs.unlink(lockPath) } catch {}
  }
}

export const workspaceMetaService = {
  async getMeta(workspaceId: string): Promise<Result<WorkspaceMeta>> {
    let unlock: (() => Promise<void>) | null = null
    try {
      const metaPath = await getMetaPath(workspaceId)
      if (!metaPath) return { success: true, data: defaultMeta }

      let raw: string | null = null
      try {
        unlock = await lockFile(metaPath)
        raw = await fs.readFile(metaPath, 'utf-8')
      } catch (err: any) {
        if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') throw err
      }

      if (!raw) {
        if (unlock) await unlock()
        // Force write default meta so file is created immediately
        await workspaceMetaService.setMeta(workspaceId, defaultMeta)
        return { success: true, data: defaultMeta }
      }

      const parsed = JSON.parse(raw) as Partial<WorkspaceMeta>
      if (unlock) await unlock()
      
      const migratedMeta: WorkspaceMeta = {
        expandedDirs: Array.isArray(parsed.expandedDirs) ? parsed.expandedDirs : [],
        selectedPaths: Array.isArray(parsed.selectedPaths) ? parsed.selectedPaths : (typeof (parsed as any).selectedDir === 'string' && (parsed as any).selectedDir ? [(parsed as any).selectedDir] : []),
        noteOrder: typeof parsed.noteOrder === 'object' && parsed.noteOrder ? (parsed.noteOrder as any) : {},
        openedFiles: Array.isArray(parsed.openedFiles) ? parsed.openedFiles : [],
        activeFile: typeof parsed.activeFile === 'string' ? parsed.activeFile : undefined,
        tabs: Array.isArray(parsed.tabs) ? parsed.tabs : undefined,
        activeTabId: typeof parsed.activeTabId === 'string' ? parsed.activeTabId : undefined,
        fileSessions: typeof parsed.fileSessions === 'object' && parsed.fileSessions ? parsed.fileSessions : {},
        outlineExpandedHeadingIds:
          typeof parsed.outlineExpandedHeadingIds === 'object' && parsed.outlineExpandedHeadingIds
            ? Object.fromEntries(
                Object.entries(parsed.outlineExpandedHeadingIds)
                  .filter(([, ids]) => Array.isArray(ids))
                  .map(([key, ids]) => [key, ids.filter((id): id is string => typeof id === 'string')]),
              )
            : {},
        outlineExpansionStateVersion: parsed.outlineExpansionStateVersion === 1 ? 1 as const : undefined,
        activeSidebarPanel:
          parsed.activeSidebarPanel === null || parsed.activeSidebarPanel === 'files' || parsed.activeSidebarPanel === 'outline' || parsed.activeSidebarPanel === 'ai' || parsed.activeSidebarPanel === 'graph'
            ? parsed.activeSidebarPanel
            : undefined,
        sidebarPanels: Array.isArray(parsed.sidebarPanels) ? parsed.sidebarPanels : undefined,
        fileSidebarOpen: typeof parsed.fileSidebarOpen === 'boolean' ? parsed.fileSidebarOpen : undefined,
        activeAuxiliaryPanel: parsed.activeAuxiliaryPanel === null || parsed.activeAuxiliaryPanel === 'ai' || parsed.activeAuxiliaryPanel === 'outline' || parsed.activeAuxiliaryPanel === 'graph'
          ? parsed.activeAuxiliaryPanel : undefined,
        sidebarLayout: normalizeSidebarLayout(parsed.sidebarLayout),
        fileSortMode: parsed.fileSortMode === 'created-asc' || parsed.fileSortMode === 'created-desc'
          ? parsed.fileSortMode
          : 'name',
        fileCreationTimes:
          typeof parsed.fileCreationTimes === 'object' && parsed.fileCreationTimes
            ? Object.fromEntries(
                Object.entries(parsed.fileCreationTimes)
                  .filter(([key, value]) => key.length > 0 && typeof value === 'number' && Number.isFinite(value) && value > 0),
              )
            : {},
        trashedFileCreationTimes:
          typeof parsed.trashedFileCreationTimes === 'object' && parsed.trashedFileCreationTimes
            ? parsed.trashedFileCreationTimes
            : {},
      }

      return {
        success: true,
        data: migratedMeta,
      }
    } catch (err) {
      if (unlock) await unlock()
      return { success: true, data: defaultMeta } // Graceful degradation
    }
  },

  async setMeta(workspaceId: string, meta: WorkspaceMeta): Promise<Result<void>> {
    let unlock: (() => Promise<void>) | null = null
    try {
      const metaDirPath = await getMetaDirPath(workspaceId)
      if (!metaDirPath) return { success: false, error: '工作空间路径不存在' }
      
      try {
        const stat = await fs.stat(metaDirPath)
        if (stat.isFile()) {
          await fs.unlink(metaDirPath)
        }
      } catch {}

      try {
        await fs.mkdir(metaDirPath, { recursive: true })
      } catch {}

      const metaPath = await getMetaPath(workspaceId)
      if (!metaPath) return { success: false, error: '工作空间路径不存在' }

      unlock = await lockFile(metaPath)
      const nextMeta = { ...meta }
      delete (nextMeta as any).aiAssistant
      await fs.writeFile(metaPath, JSON.stringify(nextMeta, null, 2), 'utf-8')
      
      if (unlock) await unlock()
      return { success: true }
    } catch (error: any) {
      if (unlock) await unlock()
      return { success: false, error: `保存工作空间元数据失败: ${error?.message ?? String(error)}` }
    }
  },
}
