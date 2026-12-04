import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, rm, symlink, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { WebContents } from 'electron'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { registerWindowWorkspace, setWindowWorkspace } from '../../services/workspace/windowWorkspaceContext'
import type {} from '../../../preload/types'

const state = vi.hoisted(() => ({
  handlers: new Map<string, (event: { sender: WebContents }, ...args: unknown[]) => unknown>(),
  workspacePath: vi.fn(),
  expose: vi.fn(),
  invoke: vi.fn(),
  clipboardFiles: vi.fn(),
  writeClipboard: vi.fn(),
  readHtml: vi.fn(),
}))
vi.mock('electron', () => ({
  ipcMain: { handle: (channel: string, handler: never) => state.handlers.set(channel, handler) },
  contextBridge: { exposeInMainWorld: state.expose },
  ipcRenderer: { invoke: state.invoke },
  clipboard: { write: state.writeClipboard, readHTML: state.readHtml },
}))
vi.mock('../workspaceIpc', () => ({ getWorkspacePathById: state.workspacePath }))
vi.mock('../../services/file/fileSystemService', () => ({ fileSystemService: { readClipboardFilePaths: state.clipboardFiles }, fileWatchService: {} }))
await import('../fsIpc')
await import('../../../preload/index')

function sender(workspaceId?: string) {
  const contents = Object.assign(new EventEmitter(), { isDestroyed: () => false }) as unknown as WebContents
  if (workspaceId !== undefined) registerWindowWorkspace(contents, workspaceId)
  return contents
}

let fixture: string
let workspace: string
let contents: WebContents
beforeEach(async () => {
  fixture = await mkdtemp(path.join(tmpdir(), 'looma-agent-ref-'))
  workspace = path.join(fixture, 'workspace')
  await mkdir(workspace)
  contents = sender('workspace-a')
  state.workspacePath.mockReset().mockResolvedValue(workspace)
  state.clipboardFiles.mockReset().mockResolvedValue({ success: false })
  state.writeClipboard.mockReset()
  state.readHtml.mockReset().mockReturnValue('')
  state.invoke.mockReset().mockImplementation((channel: string, ...args: unknown[]) => {
    const handler = state.handlers.get(channel)
    expect(handler, `main handler for ${channel}`).toBeDefined()
    return handler!({ sender: contents }, ...args)
  })
})
afterEach(async () => { await rm(fixture, { recursive: true, force: true }) })

const api = state.expose.mock.calls.find(([name]) => name === 'electronAPI')?.[1] as Window['electronAPI']

it('reads copied workspace notes through the clipboard only in the owning workspace', async () => {
  await writeFile(path.join(workspace, '复件.md'), 'copied note')
  expect(await api.fs.copyWorkspaceFileReferences('workspace-a', ['复件.md'])).toMatchObject({ success: true })
  const { html } = state.writeClipboard.mock.calls[0][0]
  state.readHtml.mockReturnValue(`<html><body><!--StartFragment-->${html}<!--EndFragment--></body></html>`)
  expect(await api.fs.readAgentClipboardReferences('workspace-a', 5)).toEqual({
    success: true, data: { references: [{ kind: 'file', path: '复件.md', text: 'copied note', preview: false }], rejected: false },
  })
  contents = sender('workspace-b')
  expect(await api.fs.copyWorkspaceFileReferences('workspace-a', ['复件.md'])).toMatchObject({ success: false })
  expect(await api.fs.readAgentClipboardReferences('workspace-b', 5)).toMatchObject({ data: { references: [], rejected: true } })
  expect(state.clipboardFiles).not.toHaveBeenCalled()
  state.readHtml.mockReturnValue('')
  expect(await api.fs.readAgentClipboardReferences('workspace-b', 5)).toMatchObject({ data: { references: [], rejected: false } })
})

it('snapshots files from the native clipboard without accepting or returning absolute paths', async () => {
  const note = path.join(fixture, 'Copied.txt')
  const unsupported = path.join(fixture, 'image.png')
  await writeFile(note, '剪贴板内容')
  await writeFile(unsupported, 'not a note')
  state.clipboardFiles.mockResolvedValue({ success: true, data: [note, unsupported] })
  expect(await api.fs.readAgentClipboardReferences('workspace-a', 5)).toEqual({
    success: true, data: { references: [{ kind: 'attachment', name: 'Copied.txt', text: '剪贴板内容', preview: false }], rejected: true },
  })
  contents = sender('workspace-b')
  expect(await api.fs.readAgentClipboardReferences('workspace-a', 5)).toMatchObject({ success: false })
  expect(state.clipboardFiles).toHaveBeenCalledOnce()
})

it('reads a nested UTF-8 note through the preload and main handler', async () => {
  await mkdir(path.join(workspace, 'notes'))
  await writeFile(path.join(workspace, 'notes', 'example.md'), '# Fixture 😺\n')
  expect(api.fs.readAgentReference).toBeTypeOf('function')
  expect(await api.fs.readAgentReference('workspace-a', 'notes/example.md')).toEqual({
    success: true, data: { text: '# Fixture 😺\n', preview: false },
  })
})

it.each(['different workspace', 'unregistered window', 'destroyed window'])('rejects a %s before looking up the workspace', async kind => {
  await writeFile(path.join(workspace, 'example.md'), '# Fixture')
  if (kind === 'different workspace') contents = sender('workspace-b')
  if (kind === 'unregistered window') contents = sender()
  if (kind === 'destroyed window') (contents as unknown as EventEmitter).emit('destroyed')
  expect(await api.fs.readAgentReference('workspace-a', 'example.md')).toMatchObject({ success: false })
  expect(state.workspacePath).not.toHaveBeenCalled()
})

it('rejects a read if the window switches during workspace lookup', async () => {
  await writeFile(path.join(workspace, 'example.md'), '# Fixture')
  state.workspacePath.mockImplementationOnce(async () => {
    setWindowWorkspace(contents, 'workspace-b')
    return workspace
  })
  expect(await api.fs.readAgentReference('workspace-a', 'example.md')).toMatchObject({ success: false })
})

it('does not mark exactly 8192 UTF-8 bytes as a preview', async () => {
  const text = '😺'.repeat(2048)
  await writeFile(path.join(workspace, 'example.txt'), text)
  expect(await api.fs.readAgentReference('workspace-a', 'example.txt')).toEqual({
    success: true, data: { text, preview: false },
  })
})

it('reads a bounded 256 KiB prefix for link hover without changing the attachment limit', async () => {
  const prefix = 'a'.repeat(256 * 1024 - 1)
  await writeFile(path.join(workspace, 'example.md'), prefix + '😺')
  const linkPreview = await api.fs.readAgentReference('workspace-a', 'example.md', 'link-preview')
  expect(linkPreview.data?.text.length).toBe(prefix.length)
  expect(linkPreview.data?.preview).toBe(true)
  expect((await api.fs.readAgentReference('workspace-a', 'example.md')).data?.text.length).toBe(8192)
  contents = sender('workspace-b')
  expect(await api.fs.readAgentReference('workspace-a', 'example.md', 'link-preview')).toMatchObject({ success: false })
})

it.each([false, ...(process.platform === 'win32' ? [] : [true])])('clips at a UTF-8 boundary (sparse file: %s)', async sparse => {
  const prefix = 'a'.repeat(8187) + 'é'
  const note = path.join(workspace, 'huge.md')
  await writeFile(note, prefix + '😺')
  // This exceeds Node's whole-file read limit without allocating gigabytes.
  if (sparse) await truncate(note, 3 * 1024 ** 3)
  const result = await api.fs.readAgentReference('workspace-a', 'huge.md')
  expect(result.success).toBe(true)
  expect(result.data?.preview).toBe(true)
  expect(result.data?.text === prefix).toBe(true)
})

it.each(['../outside.md', 'C:\\outside.md', '.looma/private.md', '.hidden.md', 'image.json', 'folder.md', 'missing.txt', ''])('rejects an ineligible path: %s', async relativePath => {
  await mkdir(path.join(workspace, '.looma'))
  await mkdir(path.join(workspace, 'folder.md'))
  await writeFile(path.join(fixture, 'outside.md'), 'fixture only')
  for (const note of ['.looma/private.md', '.hidden.md', 'image.json']) {
    await writeFile(path.join(workspace, note), 'fixture only')
  }
  expect(await api.fs.readAgentReference('workspace-a', relativePath)).toMatchObject({ success: false })
})

it('rejects an absolute path even when it points within the workspace', async () => {
  const note = path.join(workspace, 'example.md')
  await writeFile(note, 'fixture only')
  expect(await api.fs.readAgentReference('workspace-a', note)).toMatchObject({ success: false })
})

it.skipIf(process.platform === 'win32')('rejects links to outside, hidden, or unsupported files', async () => {
  const sibling = path.join(fixture, 'workspace-other')
  await mkdir(sibling)
  await mkdir(path.join(workspace, '.looma'))
  await writeFile(path.join(sibling, 'outside.md'), 'fixture only')
  await writeFile(path.join(workspace, '.looma', 'private.md'), 'fixture only')
  await writeFile(path.join(workspace, 'not-a-note.json'), 'fixture only')
  await symlink(sibling, path.join(workspace, 'linked-dir'), 'dir')
  await symlink(path.join(sibling, 'outside.md'), path.join(workspace, 'outside-link.md'))
  await symlink('.looma/private.md', path.join(workspace, 'hidden-link.md'))
  await symlink('not-a-note.json', path.join(workspace, 'unsupported-link.md'))
  for (const note of ['linked-dir/outside.md', 'outside-link.md', 'hidden-link.md', 'unsupported-link.md']) {
    expect(await api.fs.readAgentReference('workspace-a', note), note).toMatchObject({ success: false })
  }
})
