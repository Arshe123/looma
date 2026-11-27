export const SIDEBAR_PANEL_IDS = ['files', 'outline', 'ai', 'graph'] as const
export type SidebarPanelId = typeof SIDEBAR_PANEL_IDS[number]
export const SIDEBAR_SIDES = ['left', 'right'] as const
export type SidebarSide = typeof SIDEBAR_SIDES[number]
export type SidebarLayout = Record<SidebarSide, { items: SidebarPanelId[]; active: SidebarPanelId | null }>

export const isSidebarPanelId = (value: unknown): value is SidebarPanelId =>
  SIDEBAR_PANEL_IDS.some(id => id === value)

export const createSidebarLayout = (
  filesOpen = true,
  auxiliary: Exclude<SidebarPanelId, 'files'> | null = null,
): SidebarLayout => ({
  left: { items: ['files'], active: filesOpen ? 'files' : null },
  right: { items: ['outline', 'ai', 'graph'], active: auxiliary },
})

// A valid layout assigns each known panel exactly once. Recover missing/new IDs
// on their default side and reject stale active IDs that belong elsewhere.
export const normalizeSidebarLayout = (value: unknown): SidebarLayout | undefined => {
  if (!value || typeof value !== 'object') return
  const raw = value as Partial<Record<SidebarSide, { items?: unknown; active?: unknown }>>
  if (!Array.isArray(raw.left?.items) || !Array.isArray(raw.right?.items)) return
  const seen = new Set<SidebarPanelId>()
  const layout = createSidebarLayout(false)
  for (const side of SIDEBAR_SIDES) {
    const group = raw[side]!
    layout[side].items = (group.items as unknown[]).filter((id): id is SidebarPanelId => {
      if (!isSidebarPanelId(id) || seen.has(id)) return false
      seen.add(id)
      return true
    })
    if (isSidebarPanelId(group.active) && layout[side].items.includes(group.active)) layout[side].active = group.active
  }
  for (const id of SIDEBAR_PANEL_IDS) {
    if (!seen.has(id)) layout[id === 'files' ? 'left' : 'right'].items.push(id)
  }
  return layout
}
