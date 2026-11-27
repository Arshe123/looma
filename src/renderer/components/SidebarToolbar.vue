<script setup lang="ts">
import { Bot, Compass, Folders, TableOfContents } from 'lucide-vue-next'
import { ref } from 'vue'
import type { SidebarPanelId, SidebarSide } from '@/shared/types/sidebar-layout'

const props = defineProps<{
  side: SidebarSide
  items: SidebarPanelId[]
  active: SidebarPanelId | null
  dragged: SidebarPanelId | null
  outlineAvailable: boolean
}>()
const emit = defineEmits<{
  toggle: [id: SidebarPanelId]
  drag: [id: SidebarPanelId | null]
  move: [id: SidebarPanelId, side: SidebarSide, before: SidebarPanelId | null, focus?: boolean]
}>()
const panels = {
  files: { icon: Folders, name: '文件树' },
  outline: { icon: TableOfContents, name: '大纲' },
  ai: { icon: Bot, name: 'AI 助手' },
  graph: { icon: Compass, name: '关系图谱' },
}
const MIME = 'application/x-looma-sidebar-panel'
const over = ref(false)
const before = ref<SidebarPanelId | null>(null)
const unavailable = (id: SidebarPanelId) => id === 'outline' && !props.outlineAvailable && props.active !== id
const title = (id: SidebarPanelId) => unavailable(id) ? '大纲仅支持 Markdown 文件'
  : `${props.active === id ? '关闭' : '打开'}${id === 'ai' ? ' ' : ''}${panels[id].name}`

function start(event: DragEvent, id: SidebarPanelId) {
  if (!event.dataTransfer) return
  event.dataTransfer.setData(MIME, id)
  event.dataTransfer.effectAllowed = 'move'
  emit('drag', id)
}
function locate(event: DragEvent) {
  const rail = event.currentTarget as HTMLElement
  const next = Array.from(rail.querySelectorAll<HTMLElement>('[data-sidebar-item]')).find(button => {
    if (button.dataset.sidebarItem === props.dragged) return false
    const rect = button.getBoundingClientRect()
    return event.clientY < rect.top + rect.height / 2
  })
  return (next?.dataset.sidebarItem as SidebarPanelId | undefined) ?? null
}
function accepts(event: DragEvent) {
  return props.dragged !== null && event.dataTransfer?.types.includes(MIME)
}
function dragOver(event: DragEvent) {
  if (!accepts(event) || !event.dataTransfer) return
  event.preventDefault()
  event.dataTransfer.dropEffect = 'move'
  over.value = true
  before.value = locate(event)
}
function leave(event: DragEvent) {
  if (!(event.relatedTarget instanceof Node && (event.currentTarget as HTMLElement).contains(event.relatedTarget))) over.value = false
}
function drop(event: DragEvent) {
  const id = props.dragged
  if (!id || !accepts(event) || event.dataTransfer?.getData(MIME) !== id) return
  event.preventDefault()
  over.value = false
  emit('move', id, props.side, locate(event))
  emit('drag', null)
}
function moveWithKeys(event: KeyboardEvent, id: SidebarPanelId) {
  if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
  const keys = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown']
  if (!keys.includes(event.key)) return
  event.preventDefault()
  if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
    const side = event.key === 'ArrowLeft' ? 'left' : 'right'
    if (side !== props.side) emit('move', id, side, null, true)
  } else {
    const index = props.items.indexOf(id)
    if (event.key === 'ArrowUp' && index > 0) emit('move', id, props.side, props.items[index - 1], true)
    if (event.key === 'ArrowDown' && index < props.items.length - 1) emit('move', id, props.side, props.items[index + 2] ?? null, true)
  }
}
</script>

<template>
  <nav
    :aria-label="side === 'left' ? '左侧工具栏' : '右侧工具栏'"
    :data-sidebar-toolbar="side"
    class="sidebar-toolbar flex w-14 flex-col justify-between py-2 shrink-0 z-40"
    :class="{ 'sidebar-toolbar-empty': !items.length && !$slots.default, 'sidebar-toolbar-hover': dragged && over }"
    @dragover="dragOver" @dragleave="leave" @drop="drop"
  >
    <div class="flex flex-col items-center gap-2">
      <button
        v-for="id in items" :key="id" type="button" draggable="true"
        :data-sidebar-item="id" :title="title(id)" :aria-label="panels[id].name"
        :aria-pressed="active === id" :aria-disabled="unavailable(id) || undefined"
        aria-keyshortcuts="Alt+ArrowLeft Alt+ArrowRight Alt+ArrowUp Alt+ArrowDown"
        class="relative rounded-md p-2"
        :class="[
          active === id ? 'bg-accent-soft text-text-main cursor-pointer'
            : unavailable(id) ? 'text-text-subtle cursor-not-allowed' : 'text-text-muted hover:bg-accent-soft hover:text-text-main cursor-pointer',
          { 'opacity-40': dragged === id, 'sidebar-insert-before': dragged && over && before === id },
        ]"
        @click="!unavailable(id) && emit('toggle', id)"
        @dragstart="start($event, id)" @dragend="over = false; emit('drag', null)"
        @keydown="moveWithKeys($event, id)"
      ><component :is="panels[id].icon" :size="20" class="pointer-events-none" /></button>
      <span v-if="dragged && over && before === null" class="h-0 w-9 border-t-2 border-accent pointer-events-none" />
      <span v-if="!items.length && !$slots.default" class="px-1 pt-2 text-center text-xs text-text-muted pointer-events-none">拖到这里</span>
    </div>
    <slot />
  </nav>
</template>

<style scoped>
.sidebar-toolbar { position: relative; -webkit-app-region: no-drag; }
.sidebar-toolbar-empty {
  position: absolute; inset-block: 0; inset-inline-end: 0;
  border: 1px dashed var(--border-soft); border-radius: 10px; background: var(--panel);
}
.sidebar-toolbar-hover { background: var(--accent-soft); border-radius: 10px; }
.sidebar-toolbar-empty.sidebar-toolbar-hover { border-color: var(--accent); }
.sidebar-insert-before::before {
  content: ''; position: absolute; inset-inline: 0; top: -5px; border-top: 2px solid var(--accent);
}
</style>
