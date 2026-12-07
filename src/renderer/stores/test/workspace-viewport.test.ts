import { createPinia, setActivePinia } from 'pinia'
import { expect, it, vi } from 'vitest'
import { useWorkspaceStore } from '../workspace'

const size = 26_000_000
function setup() {
  setActivePinia(createPinia())
  const readTextChunk = vi.fn().mockResolvedValue({ success: true, data: { content: '首页\r\n', totalBytes: size, nextOffset: 8, done: false } })
  const readTextWindow = vi.fn(async (_path: string, offset: number) => ({ success: true, data: { content: offset ? '远处\r\n' : '首页\r\n', totalBytes: size, revision: 'disk1', offset, nextOffset: offset + 8, done: false } }))
  const writeTextPatches = vi.fn().mockResolvedValue({ success: true, data: { revision: 'disk2', totalBytes: size + 4 } })
  const readMarkdown = vi.fn()
  vi.stubGlobal('window', { electronAPI: { file: { readTextChunk, readTextWindow, writeTextPatches, readMarkdown }, draftRecovery: {
    get: vi.fn().mockResolvedValue({ success: true, data: { status: 'none' } }),
    save: vi.fn().mockResolvedValue({ success: true }), remove: vi.fn().mockResolvedValue({ success: true }),
  } } })
  const store = useWorkspaceStore()
  store.workspaces = [{ id: 'ws', name: 'notes', path: '/tmp/notes', createdAt: 0, lastOpenedAt: 0 }]
  store.activeWorkspaceId = 'ws'
  return { store, readTextChunk, readTextWindow, writeTextPatches, readMarkdown }
}

it('opens an editable window and jumps to a distant offset without completing the note', async () => {
  const { store, readTextChunk, readTextWindow, readMarkdown } = setup()
  try {
    await store.loadTextFileContent('large.md')
    expect(store.openedTextFileContents['large.md']).toMatchObject({ isPartial: false, content: '首页\r\n', viewport: { offset: 0, revision: 'disk1' } })
    expect((await store.ensureTextFileFullyLoaded('large.md')).success).toBe(false)
    expect((await store.moveTextViewport('large.md', 12_000_000)).success).toBe(true)
    expect(store.openedTextFileContents['large.md']).toMatchObject({ content: '远处\r\n', viewport: { offset: 12_000_000 } })
    expect(readTextChunk).toHaveBeenCalledTimes(1)
    expect(readTextWindow.mock.calls.map(call => call[1])).toEqual([0, 12_000_000])
    expect(readMarkdown).not.toHaveBeenCalled()
  } finally { vi.unstubAllGlobals() }
})

it('saves a distant edit by absolute byte range, not as a whole file', async () => {
  const { store, writeTextPatches } = setup()
  try {
    await store.loadTextFileContent('large.md')
    await store.moveTextViewport('large.md', 12_000_000)
    store.setActiveFileContent('远🙂处\r\n', 'large.md')
    expect(store.isFileDirty('large.md')).toBe(true)
    expect((await store.saveActiveFileContent(undefined, 'large.md')).success).toBe(true)
    expect(writeTextPatches).toHaveBeenCalledWith('/tmp/notes/large.md', 'disk1', [{ from: 12_000_003, to: 12_000_003, insert: '🙂' }])
    expect(store.isFileDirty('large.md')).toBe(false)
    expect(store.openedTextFileContents['large.md'].viewport?.revision).toBe('disk2')
  } finally { vi.unstubAllGlobals() }
})

it.each(['disk1', 'stale'])('recovers an edited window from revision %s without saving on open', async (revision) => {
  const { store, writeTextPatches } = setup()
  try {
    vi.mocked(window.electronAPI.draftRecovery.get).mockResolvedValue({ success: true, data: {
      status: revision === 'disk1' ? 'restorable' : 'conflict', draft: {
        schemaVersion: 1, workspaceId: 'ws', relativePath: 'large.md', baseContentHash: 'fixture',
        revision: 'draft1', updatedAt: 1, draftContent: JSON.stringify({ viewport: 1, offset: 12_000_000, end: 12_000_008, revision, original: '远处\r\n', edited: '远🙂处\r\n' }),
      },
    } })
    await store.loadTextFileContent('large.md')
    expect(store.openedTextFileContents['large.md']).toMatchObject({ content: '远🙂处\r\n', viewport: { offset: 12_000_000, recoveryBlocked: revision === 'stale' } })
    expect(writeTextPatches).not.toHaveBeenCalled()
    if (revision === 'stale') {
      expect((await store.saveActiveFileContent(undefined, 'large.md')).success).toBe(false)
      expect(writeTextPatches).not.toHaveBeenCalled()
    }
  } finally { vi.unstubAllGlobals() }
})
