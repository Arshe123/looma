import { AGENT_REFERENCE_MAX_BYTES, type AgentReference } from '@/shared/utils/agent-references'

type FileTransfer = { types: ArrayLike<string>; files: ArrayLike<unknown> }

export const isAgentFileTransfer = (transfer?: FileTransfer | null) => Boolean(
  transfer && (transfer.files.length || Array.from(transfer.types).includes('Files')),
)

export async function readAgentFileReference(file: Blob & { name: string }): Promise<Extract<AgentReference, { kind: 'attachment' }>> {
  if (!/\.(md|txt)$/i.test(file.name) || /[/\\\0]/.test(file.name)) throw new Error('仅支持 Markdown 和纯文本文件。')
  const bytes = await file.slice(0, AGENT_REFERENCE_MAX_BYTES).arrayBuffer()
  const preview = file.size > AGENT_REFERENCE_MAX_BYTES
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes, { stream: preview })
    return { kind: 'attachment', name: file.name, text, preview }
  } catch {
    throw new Error('仅支持 UTF-8 编码的文本文件。')
  }
}
