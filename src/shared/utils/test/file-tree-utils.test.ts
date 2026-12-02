import { describe, expect, it } from 'vitest'
import { buildCreateMarkdownName, buildRenameName, getRenameInputName } from '../file-tree-utils'

const file = (name: string) => ({ name, isDirectory: false })

describe('file tree create names', () => {
  it.each([
    [' 笔记 ', '笔记.md'],
    ['笔记.md', '笔记.md'],
    ['deploy.sh', 'deploy.sh'],
    ['build.BAT', 'build.BAT'],
    ['config.local.json', 'config.local.json'],
  ])('creates %s as %s', (input, expected) => {
    expect(buildCreateMarkdownName(input)).toBe(expected)
  })
})

describe('file tree rename names', () => {
  it.each([
    ['draft.md', 'draft'],
    ['draft.MD', 'draft'],
    ['draft.v1.md', 'draft.v1'],
    ['build.BAT', 'build.BAT'],
    ['config.local.json', 'config.local.json'],
    ['README', 'README'],
  ])('prefills %s as %s', (original, expected) => {
    expect(getRenameInputName(file(original))).toBe(expected)
  })

  it.each([
    ['draft.md', ' 改名 ', '改名.md'],
    ['draft.MD', 'renamed', 'renamed.MD'],
    ['draft.md', 'draft.sh', 'draft.sh'],
    ['draft.md', 'new.md', 'new.md'],
    ['draft.v1.md', 'draft.v1', 'draft.v1.md'],
    ['build.bat', 'build.sh', 'build.sh'],
    ['build.bat', 'build', 'build.md'],
    ['草稿.sh', '草稿', '草稿.md'],
    ['README', 'GUIDE', 'GUIDE.md'],
    ['README', 'README', 'README'],
    ['README', 'README.txt', 'README.txt'],
  ])('renames %s with %s to %s', (original, input, expected) => {
    expect(buildRenameName(file(original), input)).toBe(expected)
  })

  it('treats directory names literally', () => {
    const directory = { name: 'folder.md', isDirectory: true }
    expect(getRenameInputName(directory)).toBe('folder.md')
    expect(buildRenameName(directory, ' folder ')).toBe('folder')
  })
})
