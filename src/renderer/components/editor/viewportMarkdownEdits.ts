export interface ViewportMarkdownEdit {
  from: number
  to: number
  insert: string
}

function splitsSurrogatePair(text: string, index: number): boolean {
  return (text.codePointAt(index - 1) ?? 0) > 0xffff
}

function splitsFileBoundary(text: string, index: number): boolean {
  return splitsSurrogatePair(text, index) || (text[index - 1] === '\r' && text[index] === '\n')
}

/**
 * Finds a minimal single replacement between two bounded, well-formed windows.
 * The original window must start and end on valid file patch boundaries.
 * `startByte` is its absolute UTF-8 byte offset. The half-open range cannot
 * split a surrogate pair or an original CRLF. Line endings are not normalized.
 */
export function getViewportMarkdownEdit(
  original: string,
  edited: string,
  startByte: number,
): ViewportMarkdownEdit | null {
  if (original === edited) return null

  let start = 0
  while (start < original.length && start < edited.length && original[start] === edited[start]) {
    start++
  }
  // Equal UTF-16 units can still be halves of different code points.
  if (splitsFileBoundary(original, start) || splitsSurrogatePair(edited, start)) start--

  let originalEnd = original.length
  let editedEnd = edited.length
  while (originalEnd > start && editedEnd > start && original[originalEnd - 1] === edited[editedEnd - 1]) {
    originalEnd--
    editedEnd--
  }
  if (splitsFileBoundary(original, originalEnd) || splitsSurrogatePair(edited, editedEnd)) {
    originalEnd++
    editedEnd++
  }

  // Encode disjoint spans of the bounded original window, never the unchanged suffix.
  const encoder = new TextEncoder()
  const from = startByte + encoder.encode(original.slice(0, start)).length
  const to = from + encoder.encode(original.slice(start, originalEnd)).length
  return { from, to, insert: edited.slice(start, editedEnd) }
}
