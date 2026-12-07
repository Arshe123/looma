import { describe, expect, it } from 'vitest'
import { getViewportMarkdownEdit } from '../viewportMarkdownEdits'

describe('getViewportMarkdownEdit', () => {
  it('reduces the change to a single replacement in file coordinates', () => {
    expect(getViewportMarkdownEdit('before old after', 'before new after', 100)).toEqual({
      from: 107,
      to: 110,
      insert: 'new',
    })
  })

  it.each([
    ['Chinese text', '标题旧文', '标题新文', { from: 106, to: 109, insert: '新' }],
    ['CRLF before the edit', '中\r\n旧\r\n尾', '中\r\n新\r\n尾', { from: 105, to: 108, insert: '新' }],
    ['adding CR before LF', '中\n尾', '中\r\n尾', { from: 103, to: 103, insert: '\r' }],
    ['deleting CR from CRLF', '中\r\n尾', '中\n尾', { from: 103, to: 105, insert: '\n' }],
    ['deleting LF from CRLF', '中\r\n尾', '中\r尾', { from: 103, to: 105, insert: '\r' }],
    ['inserting between CR and LF', '中\r\n尾', '中\r!\n尾', { from: 103, to: 105, insert: '\r!\n' }],
    ['an insertion', '中尾', '中🙂尾', { from: 103, to: 103, insert: '🙂' }],
    ['a deletion', '中🙂尾', '中尾', { from: 103, to: 107, insert: '' }],
    ['an insertion into an empty window', '', '中', { from: 100, to: 100, insert: '中' }],
    ['deleting the whole window', '中🙂', '', { from: 100, to: 107, insert: '' }],
  ])('uses UTF-8 byte offsets for %s', (_label, original, edited, patch) => {
    expect(getViewportMarkdownEdit(original, edited, 100)).toEqual(patch)
  })

  it.each([
    ['a shared high surrogate', '中😀尾', '中😁尾'],
    ['a shared low surrogate', '中😀尾', '中🨀尾'],
  ])('replaces the whole code point despite %s', (_label, original, edited) => {
    expect(getViewportMarkdownEdit(original, edited, 100)).toEqual({
      from: 103,
      to: 107,
      insert: edited.slice(1, -1),
    })
  })

  it('returns null for an unchanged window', () => {
    expect(getViewportMarkdownEdit('中🙂\r\n', '中🙂\r\n', 100)).toBeNull()
  })
})
