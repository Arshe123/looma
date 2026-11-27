import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useWorkspaceStore } from '../workspace'

describe('independent workspace panels', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.stubGlobal('window', { electronAPI: { workspaceMeta: { set: vi.fn().mockResolvedValue({ success: true }) } } })
  })
  afterEach(() => { vi.unstubAllGlobals() })

  it('opens AI without replacing the file tree, and toggles either side independently', () => {
    const store = useWorkspaceStore()
    expect(store.fileSidebarOpen).toBe(true)
    expect(store.activeAuxiliaryPanel).toBe(null)
    store.toggleSidebarPanel('ai')
    expect(store.fileSidebarOpen).toBe(true)
    expect(store.activeAuxiliaryPanel).toBe('ai')
    store.toggleSidebarPanel('files')
    expect(store.fileSidebarOpen).toBe(false)
    expect(store.activeAuxiliaryPanel).toBe('ai')
    store.toggleSidebarPanel('outline')
    expect(store.activeAuxiliaryPanel).toBe('outline')
    store.toggleSidebarPanel('outline')
    expect(store.activeAuxiliaryPanel).toBe(null)
    expect(store.fileSidebarOpen).toBe(false)
  })

  it('moves an open panel to the other side, replacing only that side’s open panel', () => {
    const store = useWorkspaceStore()
    store.toggleSidebarPanel('ai')
    store.moveSidebarPanel('ai', 'left', 'files')
    expect(store.sidebarLayout).toEqual({
      left: { items: ['ai', 'files'], active: 'ai' },
      right: { items: ['outline', 'graph'], active: null },
    })
    store.openSidebarPanel('graph')
    store.moveSidebarPanel('files', 'right', null)
    expect(store.sidebarLayout.right).toEqual({ items: ['outline', 'graph', 'files'], active: 'graph' })
    store.openSidebarPanel('files')
    expect(store.sidebarLayout.left.active).toBe('ai')
    expect(store.sidebarLayout.right.active).toBe('files')
    store.moveSidebarPanel('files', 'right', 'outline')
    expect(store.sidebarLayout.right).toEqual({ items: ['files', 'outline', 'graph'], active: 'files' })
  })

  it('restores saved sides and explicit closed states before reading legacy fields', async () => {
    const store = useWorkspaceStore()
    store.activeWorkspaceId = 'test'
    vi.spyOn(store, 'loadAiAssistantState').mockResolvedValue()
    store.moveSidebarPanel('files', 'right', 'ai')
    store.toggleSidebarPanel('files')
    await store.saveWorkspaceMeta()
    const [, meta] = vi.mocked(window.electronAPI.workspaceMeta.set).mock.lastCall!
    expect(meta.sidebarLayout).toEqual({
      left: { items: [], active: null },
      right: { items: ['outline', 'files', 'ai', 'graph'], active: null },
    })
    window.electronAPI.workspaceMeta.get = vi.fn().mockResolvedValue({ success: true, data: { ...meta, fileSidebarOpen: true, activeAuxiliaryPanel: 'ai' } })
    await store.loadWorkspaceMeta('test')
    expect(store.sidebarLayout).toEqual(meta.sidebarLayout)
  })

  it.each([
    [{ activeSidebarPanel: 'files' }, true, null],
    [{ activeSidebarPanel: 'ai' }, true, 'ai'],
    [{ activeSidebarPanel: 'outline' }, true, 'outline'],
    [{ activeSidebarPanel: 'graph' }, true, 'graph'],
    [{ activeSidebarPanel: 'files', fileSidebarOpen: false, activeAuxiliaryPanel: 'graph' }, false, 'graph'],
    [{ activeSidebarPanel: null }, false, null],
    [{}, true, null],
    [{ activeSidebarPanel: 'ai', fileSidebarOpen: false, activeAuxiliaryPanel: null }, false, null],
  ])('restores legacy and explicit layout fields: %j', async (meta, files, auxiliary) => {
    const store = useWorkspaceStore()
    vi.spyOn(store, 'loadAiAssistantState').mockResolvedValue()
    window.electronAPI.workspaceMeta.get = vi.fn().mockResolvedValue({ success: true, data: meta })
    await store.loadWorkspaceMeta('test')
    expect(store.fileSidebarOpen).toBe(files)
    expect(store.activeAuxiliaryPanel).toBe(auxiliary)
  })

  it('persists both sides and keeps history navigation independent', async () => {
    const store = useWorkspaceStore()
    store.activeWorkspaceId = 'test'
    store.setActiveSidebarPanel('ai')
    expect(store.fileSidebarOpen).toBe(true)
    await store.saveWorkspaceMeta()
    expect(window.electronAPI.workspaceMeta.set).toHaveBeenLastCalledWith('test', expect.objectContaining({
      fileSidebarOpen: true, activeAuxiliaryPanel: 'ai',
    }))
    store.setFileSidebarOpen(false)
    store.setActiveAuxiliaryPanel('outline')
    await store.saveWorkspaceMeta()
    expect(window.electronAPI.workspaceMeta.set).toHaveBeenLastCalledWith('test', expect.objectContaining({
      fileSidebarOpen: false, activeAuxiliaryPanel: 'outline',
    }))
  })

  it('opens the relationship graph independently and persists its selected panel', async () => {
    const store = useWorkspaceStore()
    store.activeWorkspaceId = 'test'
    store.toggleSidebarPanel('graph')
    expect(store.fileSidebarOpen).toBe(true)
    expect(store.activeAuxiliaryPanel).toBe('graph')
    await store.saveWorkspaceMeta()
    expect(window.electronAPI.workspaceMeta.set).toHaveBeenLastCalledWith('test', expect.objectContaining({
      activeSidebarPanel: 'graph', activeAuxiliaryPanel: 'graph',
    }))
    store.toggleSidebarPanel('graph')
    expect(store.activeAuxiliaryPanel).toBe(null)
    expect(store.fileSidebarOpen).toBe(true)
  })

  it('selects a theme explicitly and follows system changes only in system mode', () => {
    const store = useWorkspaceStore()
    const media = { matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }
    window.matchMedia = vi.fn().mockReturnValue(media)
    const setItem = vi.fn()
    vi.stubGlobal('localStorage', { setItem })
    store.setTheme('system')
    expect(store.resolvedTheme).toBe('dark')
    expect(media.addEventListener).toHaveBeenCalledWith('change', expect.any(Function))
    store.setTheme('light')
    expect(store.resolvedTheme).toBe('light')
    expect(media.removeEventListener).toHaveBeenCalled()
    expect(setItem).toHaveBeenLastCalledWith('theme', 'light')
  })
})
