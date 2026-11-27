<script setup lang="ts">
import { computed, defineAsyncComponent, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { SIDEBAR_PANEL_IDS, SIDEBAR_SIDES, type SidebarPanelId, type SidebarSide } from '@/shared/types/sidebar-layout'
import { useExternalDocumentsStore } from '@/renderer/stores/externalDocuments'
import { useWorkspaceStore } from '@/renderer/stores/workspace'
import { AUXILIARY_WIDTH_STORAGE_KEY, parseAuxiliaryWidth } from '@/renderer/utils/auxiliary-layout'
import { MIN_MAIN_CONTENT_WIDTH, MIN_SIDEBAR_PANEL_WIDTH, parseStoredSidebarWidth, SIDEBAR_TOOLBAR_WIDTH, SIDEBAR_WIDTH_STORAGE_KEY } from '@/renderer/utils/sidebar-layout'
import AiAssistant from './ai/AiAssistant.vue'
import FileTree from './FileTree.vue'
import OutlinePanel from './OutlinePanel.vue'
import Sidebar from './Sidebar.vue'
import SidebarToolbar from './SidebarToolbar.vue'

const props = defineProps<{ editorOnly: boolean }>()
const store = useWorkspaceStore()
const externalDocuments = useExternalDocumentsStore()
const components = {
  files: FileTree,
  outline: OutlinePanel,
  ai: AiAssistant,
  graph: defineAsyncComponent(() => import('./knowledge/KnowledgeGraphPanel.vue')),
}
const dragged = ref<SidebarPanelId | null>(null)
const layoutRoot = ref<HTMLElement | null>(null)
const viewport = ref(window.innerWidth)
const RESIZER_WIDTH = 8
const narrowBreakpoint = 1100
const rightWidthKey = props.editorOnly ? AUXILIARY_WIDTH_STORAGE_KEY : 'looma.rightSidebarWidth'
const preferred = ref({
  left: parseStoredSidebarWidth(localStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY)) - SIDEBAR_TOOLBAR_WIDTH,
  right: parseAuxiliaryWidth(localStorage.getItem(rightWidthKey) ?? localStorage.getItem(AUXILIARY_WIDTH_STORAGE_KEY)),
})
const outlineAvailable = computed(() => {
  if (externalDocuments.activeId) return true
  const tab = store.activeTab
  return (tab?.kind === 'file' && tab.relativePath.toLowerCase().endsWith('.md'))
    || (tab?.kind === 'system' && tab.page === 'help')
})
function visible(side: SidebarSide): SidebarPanelId | null {
  if (props.editorOnly) return side === 'right' ? 'outline' : null
  const id = store.sidebarLayout[side].active
  return externalDocuments.activeId && (id === 'ai' || id === 'graph') ? null : id
}
const floating = computed<SidebarSide | null>(() => {
  if (props.editorOnly || viewport.value > narrowBreakpoint) return null
  const left = visible('left')
  const right = visible('right')
  if (right && right !== 'files') return 'right'
  if (left && left !== 'files') return 'left'
  return null
})
function railWidth(side: SidebarSide) {
  return !props.editorOnly && (side === 'left' || store.sidebarLayout[side].items.length) ? SIDEBAR_TOOLBAR_WIDTH : 0
}
function minWidth(panel: SidebarPanelId | null) {
  return panel === 'files' ? MIN_SIDEBAR_PANEL_WIDTH : panel ? 280 : 0
}
function widthBudget() {
  // Outer padding plus both inner dividers; preserve the editor’s resident width.
  return Math.max(0, viewport.value - railWidth('left') - railWidth('right') - 28 - MIN_MAIN_CONTENT_WIDTH)
}
const widths = computed(() => {
  const result = { left: 0, right: 0 }
  const resident = SIDEBAR_SIDES.filter(side => visible(side) && floating.value !== side)
  const minimum = resident.reduce((sum, side) => sum + minWidth(visible(side)), 0)
  const desired = (side: SidebarSide) => Math.max(minWidth(visible(side)), preferred.value[side])
  const extra = resident.reduce((sum, side) => sum + desired(side) - minWidth(visible(side)), 0)
  const budget = widthBudget()
  for (const side of resident) {
    const min = minWidth(visible(side))
    result[side] = budget < minimum ? budget * min / minimum
      : min + (desired(side) - min) * (extra ? Math.min(1, (budget - minimum) / extra) : 0)
  }
  const side = floating.value
  if (side) {
    const opposite = side === 'left' ? 'right' : 'left'
    const remaining = viewport.value - 28 - railWidth('left') - railWidth('right') - result[opposite]
    result[side] = Math.max(0, Math.min(desired(side), remaining))
  }
  return result
})

function move(id: SidebarPanelId, side: SidebarSide, before: SidebarPanelId | null, focus?: boolean) {
  store.moveSidebarPanel(id, side, before)
  if (focus) void nextTick(() => layoutRoot.value?.querySelector<HTMLElement>(`[data-sidebar-item="${id}"]`)?.focus())
}
function clearDrag() { dragged.value = null }
function panelSide(id: SidebarPanelId) { return props.editorOnly ? 'right' : store.sidebarSideFor(id) }
function showToolbar(side: SidebarSide) { return !props.editorOnly && (railWidth(side) > 0 || dragged.value !== null) }
function canResize(side: SidebarSide) {
  const active = visible(side)
  return active !== null || (!props.editorOnly && !store.sidebarLayout[side].active && store.sidebarLayout[side].items.includes('files'))
}

let resize: { side: SidebarSide; panel: SidebarPanelId; x: number; width: number; cursor: string; userSelect: string } | null = null
let changedWidth = false
function stopResize() {
  if (!resize) return
  const { side, cursor, userSelect } = resize
  resize = null
  document.body.style.cursor = cursor
  document.body.style.userSelect = userSelect
  window.removeEventListener('pointermove', moveResize)
  window.removeEventListener('pointerup', stopResize)
  window.removeEventListener('pointercancel', stopResize)
  if (changedWidth) {
    localStorage.setItem(side === 'left' ? SIDEBAR_WIDTH_STORAGE_KEY : rightWidthKey,
      String(Math.round(preferred.value[side] + (side === 'left' ? SIDEBAR_TOOLBAR_WIDTH : 0))))
  }
}
function moveResize(event: PointerEvent) {
  if (!resize) return
  const { side, panel, x, width } = resize
  if (panelSide(panel) !== side || (visible(side) !== panel && !(panel === 'files' && canResize(side) && !visible(side)))) {
    stopResize()
    return
  }
  const delta = (event.clientX - x) * (side === 'left' ? 1 : -1)
  const next = width + delta
  const minimum = minWidth(panel)
  const other = side === 'left' ? 'right' : 'left'
  const max = floating.value === side
    ? viewport.value - 28 - railWidth('left') - railWidth('right') - widths.value[other]
    : widthBudget() - (floating.value === other ? 0 : minWidth(visible(other)))
  if (panel === 'files') {
    if (visible(side) === 'files') {
      // The viewport can already constrain the tree below its nominal minimum.
      if (delta < 0 && next < Math.min(width, minimum)) {
        store.closeSidebarPanel('files')
        stopResize()
        return
      }
      if (next >= width && max <= width) return
    } else if (max <= 0 || next < Math.min(minimum, max)) return
  }
  preferred.value[side] = Math.max(0, Math.min(Math.max(minimum, next), max))
  changedWidth = true
  if (panel === 'files') store.openSidebarPanel('files')
}
function startResize(event: PointerEvent, side: SidebarSide) {
  if (event.button !== 0) return
  event.preventDefault()
  stopResize()
  resize = {
    side, panel: visible(side) ?? 'files', x: event.clientX, width: widths.value[side],
    cursor: document.body.style.cursor, userSelect: document.body.style.userSelect,
  }
  changedWidth = false
  document.body.style.cursor = 'col-resize'
  document.body.style.userSelect = 'none'
  window.addEventListener('pointermove', moveResize)
  window.addEventListener('pointerup', stopResize)
  window.addEventListener('pointercancel', stopResize)
}
function windowResize() { viewport.value = window.innerWidth }
function cancelInteraction() { clearDrag(); stopResize() }
watch(() => store.activeWorkspaceId, cancelInteraction)
onMounted(() => {
  window.addEventListener('resize', windowResize)
  window.addEventListener('blur', cancelInteraction)
})
onUnmounted(() => {
  cancelInteraction()
  window.removeEventListener('resize', windowResize)
  window.removeEventListener('blur', cancelInteraction)
})
</script>

<template>
  <div ref="layoutRoot" class="workspace-layout relative flex flex-1 min-h-0 overflow-hidden pr-3">
    <div v-for="side in SIDEBAR_SIDES" :key="side" class="relative flex min-h-0 shrink-0"
      :class="side === 'right' ? 'order-2 flex-row-reverse' : 'order-0'">
      <SidebarToolbar v-if="showToolbar(side)" :side="side" :items="store.sidebarLayout[side].items"
        :active="visible(side)" :dragged="dragged" :outline-available="outlineAvailable"
        @toggle="store.toggleSidebarPanel" @drag="dragged = $event" @move="move">
        <template v-if="side === 'left'" #default><Sidebar /></template>
      </SidebarToolbar>
      <div v-if="!visible(side) && canResize(side)" class="sidebar-resizer w-2 shrink-0" @pointerdown="startResize($event, side)" />
      <aside v-show="visible(side)" :data-sidebar-pane="visible(side) || undefined"
        :class="[
          visible(side) && visible(side) !== 'files' ? 'auxiliary-panel' : '',
          floating === side ? 'sidebar-floating absolute inset-y-0 z-30' : 'relative',
          props.editorOnly ? 'editor-only-outline' : '',
        ]" class="min-h-0 shrink-0"
        :style="{
          width: `${widths[side]}px`,
          [side === 'left' ? 'marginRight' : 'marginLeft']: floating === side ? '0' : `${RESIZER_WIDTH}px`,
          [side]: floating === side ? `${railWidth(side)}px` : undefined,
        }" :aria-label="side === 'left' ? '左侧面板' : '右侧面板'">
        <div class="sidebar-resizer absolute inset-y-0 z-10 w-2"
          :class="side === 'right' ? '-left-2' : '-right-2'"
          :title="visible(side) === 'files' ? '拖动调整文件树宽度' : '拖动调整辅助面板宽度'"
          @pointerdown="startResize($event, side)" />
        <div :id="`workspace-sidebar-${side}`" class="h-full min-h-0 overflow-hidden rounded-[15px] bg-panel" />
      </aside>
    </div>
    <div class="order-1 flex flex-1 min-w-0"><slot /></div>
    <!-- The targets are in this same subtree and are only connected after mount. -->
    <Teleport v-for="id in SIDEBAR_PANEL_IDS" :key="id" defer :to="`#workspace-sidebar-${panelSide(id)}`">
      <component :is="components[id]" v-if="visible(panelSide(id)) === id" />
    </Teleport>
  </div>
</template>

<style scoped>
.sidebar-resizer { cursor: col-resize; touch-action: none; -webkit-app-region: no-drag; }
.sidebar-resizer:hover { background: var(--accent-soft); }
.sidebar-resizer:active { background: var(--accent); }
.sidebar-floating { box-shadow: 0 8px 32px var(--overlay); }

</style>
