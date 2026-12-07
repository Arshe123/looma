import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { fileService } from '../fileService'

const directories: string[] = []
afterEach(async () => {
  await Promise.all(directories.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true })))
})

async function fixture(content: string | Buffer) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'looma-viewport-file-'))
  directories.push(dir)
  const file = path.join(dir, 'note.md')
  await fs.writeFile(file, content)
  return { dir, file }
}

it('reads a bounded window directly at a distant byte offset, aligning Unicode and CRLF', async () => {
  const prefix = '\ufeff' + 'ignored\r\n'.repeat(110_000)
  const { file } = await fixture(prefix + '中🙂\r\n尾')
  const at = Buffer.byteLength(prefix)
  const result = await fileService.readTextWindow(file, at + 1, 7)
  expect(result).toMatchObject({ success: true, data: {
    content: '中🙂\r\n', offset: at, nextOffset: at + 9, totalBytes: at + 12,
    done: false, revision: expect.any(String),
  } })
})

it('saves only the edits and preserves all unvisited bytes', async () => {
  const prefix = '\ufeff' + '段落🙂\r\n'.repeat(310_000)
  const suffix = '\r\n' + '远处正文\n'.repeat(100_000)
  const { file, dir } = await fixture(prefix + '旧字' + suffix)
  await fs.chmod(file, 0o640)
  const from = Buffer.byteLength(prefix)
  const window = await fileService.readTextWindow(file, from, 6)
  const saved = await fileService.writeTextPatches(file, window.data!.revision, [{ from, to: from + 6, insert: '新🙂字' }])
  expect(saved).toMatchObject({ success: true, data: { revision: expect.any(String), totalBytes: Buffer.byteLength(prefix + '新🙂字' + suffix) } })
  expect(saved.data!.revision).not.toBe(window.data!.revision)
  const actual = await fs.readFile(file)
  expect(actual.equals(Buffer.from(prefix + '新🙂字' + suffix))).toBe(true)
  if (process.platform !== 'win32') expect((await fs.stat(file)).mode & 0o777).toBe(0o640)
  expect(await fs.readdir(dir)).toEqual(['note.md'])
})

it('rejects a stale baseline after a same-size external edit', async () => {
  const { file } = await fixture('abcdef')
  const window = await fileService.readTextWindow(file, 0, 2)
  await fs.writeFile(file, 'abCdef')
  expect(await fileService.readTextWindow(file, 2, 2, window.data!.revision)).toMatchObject({ success: false, errorCode: 'FILE_CHANGED_ON_DISK' })
  expect(await fileService.writeTextPatches(file, window.data!.revision, [{ from: 0, to: 1, insert: 'A' }])).toMatchObject({ success: false, errorCode: 'FILE_CHANGED_ON_DISK' })
  expect(await fs.readFile(file, 'utf8')).toBe('abCdef')
})

it.each([
  [{ from: 2, to: 3, insert: 'x' }], // within emoji
  [{ from: 6, to: 7, insert: '' }], // within CRLF
  [{ from: 0, to: 5, insert: 'x' }, { from: 0, to: 1, insert: 'y' }],
  [{ from: 0, to: 1, insert: '\ud800' }],
  [{ from: 0, to: 1, insert: '\0' }],
])('does not write invalid patches: %j', async (...args) => {
  const { file } = await fixture('a🙂\r\nz')
  const window = await fileService.readTextWindow(file, 0, 2)
  expect(await fileService.writeTextPatches(file, window.data!.revision, args)).toMatchObject({ success: false, errorCode: 'INVALID_TEXT_PATCH' })
  expect(await fs.readFile(file, 'utf8')).toBe('a🙂\r\nz')
})

it('rejects invalid UTF-8 beyond the visible window without leaving a temporary file', async () => {
  const original = Buffer.concat([Buffer.alloc(600_000, 0x61), Buffer.from([0xff])])
  const { file, dir } = await fixture(original)
  const window = await fileService.readTextWindow(file, 0, 16)
  expect(window.success).toBe(true)
  expect(await fileService.writeTextPatches(file, window.data!.revision, [{ from: 0, to: 1, insert: 'b' }])).toMatchObject({ success: false, errorCode: 'UNSUPPORTED_TEXT_ENCODING' })
  expect((await fs.readFile(file)).equals(original)).toBe(true)
  expect(await fs.readdir(dir)).toEqual(['note.md'])
})

it('does not replace the original with an empty file', async () => {
  const { file } = await fixture('a')
  const window = await fileService.readTextWindow(file, 0, 1)
  expect(await fileService.writeTextPatches(file, window.data!.revision, [{ from: 0, to: 1, insert: '' }])).toMatchObject({ success: false, errorCode: 'EMPTY_FILE_WRITE_BLOCKED' })
  expect(await fs.readFile(file, 'utf8')).toBe('a')
})

it('indexes headings across read blocks without treating fenced code as headings', async () => {
  const start = '\ufeff# 开头\r\n'
  const before = start + 'a'.repeat(256 * 1024 - Buffer.byteLength(start) - 3) + '\r\n'
  const fenced = '````md\r\n' + '🙂'.repeat(150_000) + '\r\n```\r\n# 不是标题\r\n````\r\n'
  const { file } = await fixture(before + fenced + '## 远端 ###\r\n结尾\r\n====\r\n')
  const revision = (await fileService.readTextWindow(file, 0, 16)).data!.revision
  expect(await fileService.readTextOutline(file, revision)).toMatchObject({ success: true, data: [
    { text: '开头', level: 1, line: 1, byteOffset: 3 },
    { text: '远端', level: 2, line: 8, byteOffset: Buffer.byteLength(before + fenced) },
    { text: '结尾', level: 1, line: 9, byteOffset: Buffer.byteLength(before + fenced + '## 远端 ###\r\n') },
  ] })
  await fs.appendFile(file, '# 新标题\n')
  expect(await fileService.readTextOutline(file, revision)).toMatchObject({ success: false, errorCode: 'FILE_CHANGED_ON_DISK' })
})
