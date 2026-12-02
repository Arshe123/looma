<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { Copy, FileText, FolderOpen, Quote, TextSelect } from 'lucide-vue-next'
import type { AgentReference } from '@/shared/utils/agent-references'
import { renderMarkdown } from '@/shared/utils/markdown-renderer'
import { getCodeHighlightSegments } from '@/shared/utils/markdown-code-highlight'
import { isPartialReference, referenceFileName, referenceLineLabel } from './agentReferencePresentation'

const props = defineProps<{ reference: AgentReference; sent: boolean }>()
const emit = defineEmits<{ openSource: [reference: AgentReference] }>()
const title = computed(() => props.reference.kind === 'text' ? '聊天摘录' : referenceFileName(props.reference))
const icon = computed(() => props.reference.kind === 'text' ? Quote : props.reference.kind === 'selection' ? TextSelect : FileText)
const canOpenSource = computed(() => props.reference.kind === 'file' || props.reference.kind === 'selection')
const location = computed(() => {
  const reference = props.reference
  if (reference.kind === 'text') return '来自对话'
  if (reference.kind === 'attachment') return '本地文件'
  const lines = referenceLineLabel(reference)
  return [reference.path, reference.kind === 'selection' ? lines || '笔记选区' : ''].filter(Boolean).join(' · ')
})
const html = computed(() => props.reference.kind !== 'text' && /\.md$/i.test(title.value) && props.reference.text.trim()
  ? renderMarkdown(props.reference.text, { passive: true, codeBlockCopy: false, highlightCode: getCodeHighlightSegments }) : '')
const copyStatus = ref<'idle' | 'pending' | 'copied' | 'failed'>('idle')
let copyRequest = 0
const content = ref<HTMLElement | null>(null)
watch(() => props.reference, () => {
  copyRequest++
  copyStatus.value = 'idle'
  if (content.value) content.value.scrollTop = 0
}, { flush: 'sync' })

const copySnapshot = async () => {
  const request = ++copyRequest
  copyStatus.value = 'pending'
  try {
    await navigator.clipboard.writeText(props.reference.text)
    if (request === copyRequest) copyStatus.value = 'copied'
  } catch {
    if (request === copyRequest) copyStatus.value = 'failed'
  }
}
</script>

<template>
  <section aria-label="引用预览" class="flex min-h-0 min-w-0 flex-1 flex-col bg-surface">
    <header class="flex shrink-0 items-start gap-2 border-b border-border-soft bg-panel px-4 py-3">
      <div class="grid size-7 shrink-0 place-items-center rounded-lg bg-accent-soft text-accent">
        <component :is="icon" :size="15" aria-hidden="true" />
      </div>
      <div class="min-w-0 flex-1">
        <div class="break-words text-sm font-semibold leading-5 text-text-main">{{ title }}</div>
        <div class="break-all text-[11px] leading-4 text-text-muted" :title="location">{{ location }}</div>
      </div>
    </header>
    <p v-if="isPartialReference(reference)" class="shrink-0 border-b border-border-soft bg-panel-soft px-3 py-1.5 text-[11px] leading-4 text-text-muted">
      {{ sent ? '仅发送了文件开头，以下不是全文。' : '发送时只会附上文件开头。' }}
    </p>
    <div ref="content" class="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-5 text-sm leading-6 text-text-main select-text" tabindex="0" aria-label="引用内容">
      <div class="mx-auto max-w-3xl">
        <div v-if="html" class="ai-markdown reference-reading-body" v-html="html" />
        <p v-else-if="reference.text === ''" class="text-text-muted">此文件没有内容。</p>
        <div v-else class="whitespace-pre-wrap break-words font-body">{{ reference.text }}</div>
      </div>
    </div>
    <footer class="flex shrink-0 flex-wrap items-center justify-between gap-1 border-t border-border-soft bg-panel px-2 py-1.5 text-xs">
      <button type="button" class="inline-flex items-center gap-1.5 rounded-md px-2 py-1.5 text-text-muted hover:bg-accent-soft disabled:opacity-60" :disabled="reference.text === '' || copyStatus === 'pending'" @click="copySnapshot">
        <Copy :size="13" /> <span aria-live="polite">{{ copyStatus === 'copied' ? '已复制' : copyStatus === 'failed' ? '复制失败，点击重试' : '复制引用内容' }}</span>
      </button>
      <button v-if="canOpenSource" type="button" class="inline-flex items-center gap-1.5 rounded-md px-2 py-1.5 text-accent hover:bg-accent-soft" @click="emit('openSource', reference)">
        <FolderOpen :size="14" /> 打开原文
      </button>
    </footer>
  </section>
</template>

<style scoped>
.reference-reading-body { overflow-wrap: anywhere; }
.reference-reading-body :deep(.looma-passive-link) { text-decoration: underline; text-underline-offset: 0.15em; }
.reference-reading-body :deep(.looma-passive-image) { color: var(--text-muted); }
</style>
