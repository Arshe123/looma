<script setup lang="ts">
import { nextTick, onDeactivated, onMounted, onUnmounted, ref } from 'vue'
import type { EditorView } from '@codemirror/view'
import ContextMenuPresentation from '../preview/menus/ContextMenuPresentation.vue'
import { agentSelectionQuoteItem } from '../preview/menus/menuPresentation'
import { readSourceQuote, useAgentSelectionQuote } from './agentSelectionQuote'

const props = defineProps<{
  workspaceId?: string | null
  relativeFilePath?: string
  getView: () => EditorView | null
}>()
const { available, quote } = useAgentSelectionQuote(props)
const menu = ref<HTMLElement | null>(null)
const position = ref<{ x: number; y: number } | null>(null)
const close = () => { position.value = null }

const open = async (event: MouseEvent) => {
  close()
  const view = props.getView()
  if (event.defaultPrevented || !available() || !view || view.composing || view.state.selection.main.empty
    || !(event.target instanceof Node) || !view.contentDOM.contains(event.target)) return
  event.preventDefault()
  const point = { x: event.clientX, y: event.clientY }
  position.value = point
  await nextTick()
  if (!menu.value || position.value?.x !== point.x || position.value.y !== point.y) return
  const rect = menu.value.getBoundingClientRect()
  position.value = {
    x: Math.max(8, Math.min(point.x, window.innerWidth - rect.width - 8)),
    y: Math.max(8, Math.min(point.y, window.innerHeight - rect.height - 8)),
  }
}
const onAction = () => {
  const view = props.getView()
  close()
  if (view) void quote(() => readSourceQuote(view.state))
}
const closeOutside = (event: PointerEvent) => {
  if (menu.value && !menu.value.contains(event.target as Node)) close()
}
const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') close() }
onMounted(() => {
  window.addEventListener('pointerdown', closeOutside)
  window.addEventListener('keydown', escape)
  window.addEventListener('resize', close)
})
onDeactivated(close)
onUnmounted(() => {
  window.removeEventListener('pointerdown', closeOutside)
  window.removeEventListener('keydown', escape)
  window.removeEventListener('resize', close)
})
defineExpose({ open })
</script>

<template>
  <Teleport to="body">
    <div v-if="position" ref="menu" data-looma-editor-context-menu class="fixed z-50"
      :style="{ left: `${position.x}px`, top: `${position.y}px` }" @mousedown.prevent>
      <ContextMenuPresentation :compact="true" :clipboard-items="[agentSelectionQuoteItem]" @action="onAction" />
    </div>
  </Teleport>
</template>
