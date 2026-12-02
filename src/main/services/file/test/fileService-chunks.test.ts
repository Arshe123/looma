import fs from 'fs/promises'
import os from 'os'
import path from 'path'
import { afterEach, describe, expect, it } from 'vitest'
import { fileService } from '../fileService'

const tempDirectories: string[] = []

afterEach(async () => {
  await Promise.all(tempDirectories.splice(0).map(directory => fs.rm(directory, { recursive: true, force: true })))
})

it.each([
  ['script.ps1', Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('Write-Output "你好"\r\n', 'utf16le')])],
  ['README', Buffer.from([0x61, 0, 0x62])],
])('refuses to decode or overwrite unsupported text in %s', async (name, bytes) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'looma-text-encoding-'))
  tempDirectories.push(directory)
  const filePath = path.join(directory, name)
  await fs.writeFile(filePath, bytes)

  expect(await fileService.readMarkdown(filePath)).toMatchObject({ success: false, errorCode: 'UNSUPPORTED_TEXT_ENCODING' })
  expect(await fileService.readTextChunk(filePath)).toMatchObject({ success: false, errorCode: 'UNSUPPORTED_TEXT_ENCODING' })
  expect(await fileService.writeMarkdown(filePath, 'changed', bytes.toString('utf8'))).toMatchObject({ success: false, errorCode: 'UNSUPPORTED_TEXT_ENCODING' })
  expect(await fs.readFile(filePath)).toEqual(bytes)
})

it('retains a UTF-8 BOM and valid replacement characters', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'looma-text-encoding-'))
  tempDirectories.push(directory)
  const filePath = path.join(directory, 'script.ps1')
  const text = '\ufeff示例\ufffd\r\n'
  await fs.writeFile(filePath, text)
  expect(await fileService.readMarkdown(filePath)).toEqual({ success: true, data: text })
  expect(await fileService.readTextChunk(filePath)).toMatchObject({ success: true, data: { content: text } })
  expect(await fileService.writeMarkdown(filePath, `${text}hello`, text)).toEqual({ success: true })
  expect(await fs.readFile(filePath, 'utf8')).toBe(`${text}hello`)
})

describe('fileService.readTextChunk', () => {
  it('returns UTF-8-safe byte offsets that reconstruct the complete file', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'looma-note-chunks-'))
    tempDirectories.push(directory)
    const filePath = path.join(directory, 'large.md')
    const expected = '# 标题\n🙂 emoji\n结尾'
    await fs.writeFile(filePath, expected, 'utf8')

    const contents: string[] = []
    let offset = 0
    let done = false
    while (!done) {
      const result = await fileService.readTextChunk(filePath, offset, 4)
      expect(result.success).toBe(true)
      expect(result.data).toBeDefined()
      expect(result.data!.offset).toBe(offset)
      expect(result.data!.nextOffset).toBeGreaterThan(offset)
      contents.push(result.data!.content)
      offset = result.data!.nextOffset
      done = result.data!.done
    }

    expect(contents.join('')).toBe(expected)
    expect(offset).toBe(Buffer.byteLength(expected, 'utf8'))
  })

  it('clamps offsets beyond the end of the file', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'looma-note-chunks-'))
    tempDirectories.push(directory)
    const filePath = path.join(directory, 'note.md')
    await fs.writeFile(filePath, 'note', 'utf8')

    const result = await fileService.readTextChunk(filePath, 99, 8)

    expect(result).toEqual({
      success: true,
      data: { content: '', offset: 4, nextOffset: 4, totalBytes: 4, done: true },
    })
  })

  it('makes progress even when the requested length is shorter than one UTF-8 character', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'looma-note-chunks-'))
    tempDirectories.push(directory)
    const filePath = path.join(directory, 'unicode.md')
    await fs.writeFile(filePath, '你a', 'utf8')

    const first = await fileService.readTextChunk(filePath, 0, 1)
    const second = await fileService.readTextChunk(filePath, first.data!.nextOffset, 1)

    expect(first.data).toMatchObject({ content: '你', offset: 0, nextOffset: 3, done: false })
    expect(second.data).toMatchObject({ content: 'a', offset: 3, nextOffset: 4, done: true })
  })
})
