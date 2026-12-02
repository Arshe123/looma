import { inject, nextTick, onActivated, onBeforeUnmount, onDeactivated } from 'vue'
import type { EditorState as CodeMirrorState } from '@codemirror/state'
import { AllSelection, TextSelection, type EditorState as ProseMirrorState } from '@tiptap/pm/state'
import { useWorkspaceStore } from '@/renderer/stores/workspace'
import { useExternalDocumentsStore } from '@/renderer/stores/externalDocuments'
import { showMessageDialog } from '@/renderer/stores/message-dialog'
import { AGENT_REFERENCE_MAX_BYTES as MAX_BYTES, type AgentReference } from '@/shared/utils/agent-references'
import { externalDocumentKey } from './documentSession'

const TOO_LARGE = Symbol('selection-too-large')
const encoder = new TextEncoder()

type SelectionText = { text: string; startLine?: number; endLine?: number }
type QuoteResult = SelectionText | typeof TOO_LARGE | null
export type AgentSelectionQuoteDetail = {
  workspaceId: string
  reference: Extract<AgentReference, { kind: 'selection' }>
}

export function readSourceQuote(state: CodeMirrorState): QuoteResult {
  const { from, to, empty } = state.selection.main
  if (empty) return null
  // UTF-8 is never shorter than the UTF-16 length. Don't slice a huge rope.
  if (to - from > MAX_BYTES) return TOO_LARGE
  return {
    text: state.doc.sliceString(from, to),
    startLine: state.doc.lineAt(from).number,
    endLine: state.doc.lineAt(to - 1).number,
  }
}

export function hasTiptapQuote(state: ProseMirrorState) {
  const { selection } = state
  return !selection.empty && (selection instanceof TextSelection || selection instanceof AllSelection)
}

export function readTiptapQuote(state: ProseMirrorState): QuoteResult {
  if (!hasTiptapQuote(state)) return null
  const { from, to } = state.selection
  let text = ''
  let firstBlock = true
  const append = (value: string, start = 0, end = value.length) => {
    if (text.length + end - start > MAX_BYTES) throw TOO_LARGE
    text += value.slice(start, end)
  }
  // Traverse only the live selection. Positions include structural tokens,
  // so using to - from as a byte preflight would reject valid rich selections.
  try {
    state.doc.nodesBetween(from, to, (node, pos) => {
      if (node.isTextblock) {
        if (!firstBlock) append('\n')
        firstBlock = false
      }
      if (node.text) append(node.text, Math.max(0, from - pos), Math.min(node.text.length, to - pos))
      else if (node.type.name === 'hardBreak') append('\n')
    })
  } catch (error) {
    if (error === TOO_LARGE) return TOO_LARGE
    throw error
  }
  // The rich document has no reliable mapping to the original source lines.
  return text ? { text } : null
}

export function useAgentSelectionQuote(scope: { workspaceId?: string | null; relativeFilePath?: string }) {
  const workspace = useWorkspaceStore()
  const externalDocuments = useExternalDocumentsStore()
  const external = inject(externalDocumentKey, false)
  let active = true
  onActivated(() => { active = true })
  onDeactivated(() => { active = false })
  onBeforeUnmount(() => { active = false })

  const available = () => !!(active && !external && !externalDocuments.activeId && scope.relativeFilePath && scope.workspaceId
    && workspace.activeWorkspaceId === scope.workspaceId && !workspace.isWorkspaceTransitioning)

  const quote = async (read: () => QuoteResult) => {
    if (!available()) return
    const workspaceId = scope.workspaceId!
    const path = scope.relativeFilePath!
    const selection = read()
    if (!selection) return
    if (selection === TOO_LARGE || encoder.encode(selection.text).byteLength > MAX_BYTES) {
      void showMessageDialog({ type: 'warning', title: '无法引用到 Agent', message: `所选文本超过 ${MAX_BYTES} 字节（UTF-8）。请缩小选区后重试。` })
      return
    }
    if (!selection.text.trim()) return
    workspace.openSidebarPanel('ai')
    // WorkspaceSidebars mounts its synchronous AiAssistant via a deferred
    // Teleport. Wait until Vue has flushed mounted hooks before dispatching.
    await nextTick()
    if (!available() || scope.workspaceId !== workspaceId || scope.relativeFilePath !== path
      || workspace.sidebarLayout[workspace.sidebarSideFor('ai')].active !== 'ai') return
    window.dispatchEvent(new CustomEvent<AgentSelectionQuoteDetail>('looma:quote-agent-selection', {
      detail: { workspaceId, reference: { kind: 'selection', path, ...selection } },
    }))
  }
  return { available, quote }
}
