export interface MarkdownOutlineItem {
  id: string
  index: number
  level: number
  text: string
  line: number
  byteOffset?: number
}