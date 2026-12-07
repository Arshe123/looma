import type { MarkdownOutlineItem } from '../../../shared/types/MarkdownOutlineItem'

const MAX_LINE_PREFIX = 4096
const MAX_HEADINGS = 20_000
const fenceLine = /^ {0,3}(`{3,}|~{3,})(.*)$/
const headingLine = /^ {0,3}(#{1,6})(?:[\t ]+|$)(.*)$/
const setextLine = /^ {0,3}(=+|-+)[\t ]*$/
const paragraphLine = /^ {0,3}[^\t >#`~<|*+-]|^ {0,3}[+*-](?![\t ]|$)/

/** Byte-based scanning retains only a small line prefix, never an entire physical line. */
export class ViewportOutlineScanner {
  readonly items: MarkdownOutlineItem[] = []
  private readonly prefix = Buffer.allocUnsafe(MAX_LINE_PREFIX)
  private prefixLength = 0
  private lineLength = 0
  private offset = 0
  private line = 1
  private fence: string | undefined
  private previous: { text: string; line: number; offset: number } | undefined
  private paragraphContinues = false

  push(bytes: Buffer) {
    for (let start = 0; start < bytes.length;) {
      const newline = bytes.indexOf(10, start)
      const end = newline === -1 ? bytes.length : newline
      const kept = Math.min(end - start, this.prefix.length - this.prefixLength)
      bytes.copy(this.prefix, this.prefixLength, start, start + kept)
      this.prefixLength += kept
      this.lineLength += end - start
      if (newline < 0) break
      this.finishLine()
      start = newline + 1
    }
  }

  finish() {
    if (this.lineLength) this.finishLine()
    return this.items
  }

  private add(level: number, text: string, line: number, byteOffset: number) {
    if (this.items.length === MAX_HEADINGS) throw new RangeError('标题数量超过大文件大纲的显示上限。')
    const index = this.items.length
    this.items.push({ id: `heading-${index}`, index, level, text: text.slice(0, 512) || '未命名标题', line, byteOffset })
  }

  private finishLine() {
    const truncated = this.lineLength > this.prefixLength
    const raw = this.prefix.toString('utf8', 0, this.prefixLength).replace(/\r$/, '')
    const bom = this.offset === 0 && raw.startsWith('\ufeff')
    const text = bom ? raw.slice(1) : raw
    const byte = this.offset + (bom ? 3 : 0)
    const fence = fenceLine.exec(text)
    const atx = headingLine.exec(text)
    const underline = !truncated && setextLine.exec(text)
    if (this.fence) {
      if (!truncated && fence && fence[1][0] === this.fence[0] && fence[1].length >= this.fence.length && /^[\t ]*$/.test(fence[2])) this.fence = undefined
      this.previous = undefined
      this.paragraphContinues = false
    } else if (fence && (fence[1][0] === '~' || !fence[2].includes('`'))) {
      this.fence = fence[1]
      this.previous = undefined
      this.paragraphContinues = false
    } else if (atx) {
      this.add(atx[1].length, (truncated ? atx[2] : atx[2].replace(/[\t ]+#+[\t ]*$/, '')).trim(), this.line, byte)
      this.previous = undefined
      this.paragraphContinues = false
    } else if (underline && this.previous) {
      this.add(underline[1][0] === '=' ? 1 : 2, this.previous.text, this.previous.line, this.previous.offset)
      this.previous = undefined
      this.paragraphContinues = false
    } else if (paragraphLine.test(text) && !/^ {0,3}(?:\d{1,9}[.)][\t ]|(?:-{3,}|={2,})\s*$)/.test(text)) {
      if (!this.paragraphContinues) this.previous = { text: text.trim().slice(0, 512), line: this.line, offset: byte }
      this.paragraphContinues = true
    } else {
      this.previous = undefined
      this.paragraphContinues = false
    }
    this.offset += this.lineLength + 1
    this.line++
    this.lineLength = this.prefixLength = 0
  }
}
