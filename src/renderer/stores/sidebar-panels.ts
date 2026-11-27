import type { SidebarPanelId, SidebarPanelState, WorkspaceMeta } from './workspace-types'
import { createSidebarLayout, isSidebarPanelId, normalizeSidebarLayout, type SidebarLayout } from '@/shared/types/sidebar-layout'

export const DEFAULT_ACTIVE_SIDEBAR_PANEL: SidebarPanelId = 'files'


export const resolveActiveSidebarPanel = (
  activeSidebarPanel?: SidebarPanelId | null,
  legacyPanels?: SidebarPanelState[] | null,
): SidebarPanelId | null => {
  if (activeSidebarPanel === null) return null
  if (isSidebarPanelId(activeSidebarPanel)) return activeSidebarPanel

  const migratedPanel = (legacyPanels || []).find((panel) => isSidebarPanelId(panel?.id))
  return migratedPanel?.id || DEFAULT_ACTIVE_SIDEBAR_PANEL
}

export const toggleActiveSidebarPanel = (
  current: SidebarPanelId | null,
  next: SidebarPanelId,
): SidebarPanelId | null => (current === next ? null : next)

export const restoreSidebarLayout = (meta: WorkspaceMeta): SidebarLayout => {
  const layout = normalizeSidebarLayout(meta.sidebarLayout)
  if (layout) return layout
  const active = resolveActiveSidebarPanel(meta.activeSidebarPanel, meta.sidebarPanels)
  const auxiliary = meta.activeAuxiliaryPanel === undefined ? (active === 'files' ? null : active) : meta.activeAuxiliaryPanel
  return createSidebarLayout(meta.fileSidebarOpen ?? (active !== null), auxiliary)
}
