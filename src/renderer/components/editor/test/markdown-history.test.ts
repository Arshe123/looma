import { describe, expect, it } from 'vitest'
import { MarkdownHistory } from '../markdownHistory'

const rawLink = '[笔记](另一 篇.md)'
const savedLink = '[笔记](另一%20篇.md)'

describe('Markdown history', () => {
  it('undoes a source edit cleanly after save normalizes a link inside that edit', () => {
    const history = new MarkdownHistory('正文')
    history.record(`正文\n\n${rawLink}`, 'source')
    history.replaceExternal(`正文\n\n${savedLink}`, true)
    expect(history.replay('undo')).toBe('正文')
    expect(history.replay('redo')).toBe(`正文\n\n${savedLink}`)
  })
})
