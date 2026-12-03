import { history, isolateHistory, redo, undo } from '@codemirror/commands'
import { EditorState, Text, Transaction } from '@codemirror/state'
import { getExternalTextChange } from '@/shared/utils/editor-content-sync'
import { normalizeMarkdownNoteLinks } from '@/shared/utils/markdown-note-links'

export type MarkdownEdit = { userEvent?: string; startsGroup?: boolean; time?: number }
type Pane = 'source' | 'rich'
const asText = (content: string) => Text.of(content.split('\n'))
const createState = (content: string) => EditorState.create({ doc: asText(content), extensions: history() })

/** A document's Markdown history outlives either of its editor views. */
export class MarkdownHistory {
  private state: EditorState
  private pane: Pane | undefined
  private normalizeReplays = false

  constructor(content: string) {
    this.state = createState(content)
  }

  record(content: string, pane: Pane, edit?: MarkdownEdit) {
    const change = getExternalTextChange(this.state.doc.toString(), content)
    if (!change) return
    const userEvent = edit?.userEvent
    const startsGroup = pane !== this.pane || edit?.startsGroup
      || !(userEvent?.startsWith('input.type') || userEvent?.startsWith('delete'))
    this.state = this.state.update({
      changes: { ...change, insert: asText(change.insert) },
      userEvent,
      annotations: [
        ...(startsGroup ? [isolateHistory.of('before')] : []),
        ...(edit?.time === undefined ? [] : [Transaction.time.of(edit.time)]),
      ],
    }).state
    this.pane = pane
  }

  replaceExternal(content: string, isSaveNormalization: boolean) {
    // Apply save canonicalization to replay results, not to the change sets:
    // rebasing a non-history insertion inside an undo range leaves it behind.
    this.normalizeReplays = isSaveNormalization
    if (!isSaveNormalization) this.state = createState(content)
    this.pane = undefined
  }

  replay(direction: 'undo' | 'redo') {
    const applied = (direction === 'undo' ? undo : redo)({
      state: this.state,
      dispatch: transaction => { this.state = transaction.state },
    })
    if (!applied) return undefined
    this.pane = undefined
    const content = this.state.doc.toString()
    return this.normalizeReplays ? normalizeMarkdownNoteLinks(content) : content
  }
}
