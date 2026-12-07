export interface TextWindowVersion {
  revision: string
  totalBytes: number
}

export interface TextWindow extends TextWindowVersion {
  content: string
  offset: number
  nextOffset: number
  done: boolean
}

export interface TextBytePatch {
  from: number
  to: number
  insert: string
}