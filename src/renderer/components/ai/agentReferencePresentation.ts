import type { AgentReference } from '@/shared/utils/agent-references'

export const referenceFileName = (reference: Exclude<AgentReference, { kind: 'text' }>) => {
  if (reference.kind === 'attachment') return reference.name
  return reference.path.split('/').at(-1) || reference.path
}

export const referenceLineLabel = (reference: AgentReference) => {
  if (reference.kind !== 'selection' || !reference.startLine) return ''
  return reference.endLine && reference.endLine > reference.startLine
    ? `第 ${reference.startLine}–${reference.endLine} 行` : `第 ${reference.startLine} 行`
}

export const isPartialReference = (reference: AgentReference) =>
  (reference.kind === 'file' || reference.kind === 'attachment') && reference.preview

export const referenceCardTitle = (reference: AgentReference) => reference.kind === 'text'
  ? reference.text.trim().replace(/\s+/gu, ' ') || '聊天摘录'
  : referenceFileName(reference)

export const referenceCardDetail = (reference: AgentReference) => {
  if (reference.kind === 'text') return '聊天摘录'
  if (reference.kind === 'selection') return referenceLineLabel(reference) || '笔记选区'
  if (isPartialReference(reference)) return '仅预览'
  return reference.kind === 'file' ? '工作空间笔记' : '本地文件'
}
