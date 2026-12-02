<script setup lang="ts">
import { FileText, Quote, TextSelect, X } from 'lucide-vue-next'
import type { AgentReference } from '@/shared/utils/agent-references'
import { isPartialReference, referenceCardDetail, referenceCardTitle } from './agentReferencePresentation'

const props = defineProps<{
  entries: readonly { id: number; reference: AgentReference }[]
  labelFor: (reference: AgentReference) => string
  removable?: boolean
}>()
const emit = defineEmits<{
  preview: [reference: AgentReference]
  remove: [id: number]
}>()

const referenceIcon = (reference: AgentReference) => reference.kind === 'text' ? Quote
  : reference.kind === 'selection' ? TextSelect : FileText

const scrollRow = (event: WheelEvent) => {
  if (event.ctrlKey || event.deltaX || !event.deltaY) return
  const row = event.currentTarget as HTMLElement
  const before = row.scrollLeft
  const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? row.clientWidth : 1
  row.scrollLeft += event.deltaY * unit
  if (row.scrollLeft !== before) event.preventDefault()
}
</script>

<template>
  <div v-if="props.entries.length" class="flex max-w-full flex-nowrap gap-1.5 overflow-x-auto overflow-y-hidden pb-1" role="group" :aria-label="removable ? '待发送的引用' : '已发送的引用'" tabindex="0" @wheel="scrollRow">
    <div v-for="entry in props.entries" :key="entry.id" data-agent-reference-card class="relative size-16 shrink-0 rounded-lg border border-border-soft bg-surface">
      <button type="button" class="flex h-full w-full flex-col gap-0.5 rounded-lg px-1.5 py-1 text-left hover:bg-accent-soft focus-visible:bg-accent-soft" :title="labelFor(entry.reference)" @click="emit('preview', entry.reference)">
        <component :is="referenceIcon(entry.reference)" :size="12" class="shrink-0 text-accent" aria-hidden="true" />
        <span class="line-clamp-2 w-full break-all text-[10px] font-medium leading-3 text-text-main">{{ referenceCardTitle(entry.reference) }}</span>
        <span class="mt-auto w-full truncate text-[9px] leading-3" :class="isPartialReference(entry.reference) ? 'text-accent' : 'text-text-muted'">{{ referenceCardDetail(entry.reference) }}</span>
      </button>
      <button v-if="removable" type="button" class="absolute right-0.5 top-0.5 rounded p-0.5 text-text-muted hover:bg-accent-soft" :aria-label="`移除引用：${labelFor(entry.reference)}`" @click="emit('remove', entry.id)"><X :size="10" /></button>
    </div>
  </div>
</template>
