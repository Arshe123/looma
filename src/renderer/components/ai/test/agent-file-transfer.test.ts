import { describe, expect, it, vi } from 'vitest'
import { isAgentFileTransfer, readAgentFileReference } from '../agentFileTransfer'
import { snapshotAgentReferences } from '@/shared/utils/agent-references'

const file = (name: string, text: string) => Object.assign(new Blob([text]), { name })

describe('Agent file transfers', () => {
  it('does not turn plain-text clipboard or drag data into file references', () => {
    expect(isAgentFileTransfer({ types: ['text/plain'], files: [] })).toBe(false)
    expect(isAgentFileTransfer({ types: ['Files'], files: [] })).toBe(true)
    expect(isAgentFileTransfer({ types: [], files: [file('note.txt', '')] })).toBe(true)
  })

  it('persists the filename and exact snapshot without exposing a device path', async () => {
    const uploaded = Object.assign(file('项目.MD', ' 原稿\n'), { path: '/private/项目.MD' })
    const reference = await readAgentFileReference(uploaded)
    expect(snapshotAgentReferences([reference])).toEqual([{ kind: 'attachment', name: '项目.MD', text: ' 原稿\n', preview: false }])
  })

  it('reads only the permitted prefix and does not split UTF-8', async () => {
    const uploaded = file('preview.txt', 'a'.repeat(8191) + '🙂')
    const slice = vi.spyOn(uploaded, 'slice')
    await expect(readAgentFileReference(uploaded)).resolves.toMatchObject({ text: 'a'.repeat(8191), preview: true })
    expect(slice).toHaveBeenCalledWith(0, 8192)
  })

  it('rejects unsupported or non-UTF-8 files', async () => {
    await expect(readAgentFileReference(file('image.png', 'test'))).rejects.toThrow('仅支持')
    const invalid = Object.assign(new Blob([new Uint8Array([0xff])]), { name: 'broken.txt' })
    await expect(readAgentFileReference(invalid)).rejects.toThrow('UTF-8')
  })
})
