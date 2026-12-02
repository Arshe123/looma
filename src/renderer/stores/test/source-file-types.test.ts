import { describe, expect, it } from 'vitest'
import { getSourceLanguage } from '../source-file-types'
import { isEditableTextPath, isSupportedPath, isWorkspaceMarkdownPath } from '../workspace-utils'

const samples = [
  ['main.c', 'C'], ['main.cpp', 'C++'], ['Program.cs', 'C#'], ['script.fsx', 'F#'],
  ['app.m', 'Objective-C'], ['app.mm', 'Objective-C++'], ['Main.java', 'Java'], ['main.kt', 'Kotlin'],
  ['Main.scala', 'Scala'], ['main.go', 'Go'], ['main.rs', 'Rust'], ['main.swift', 'Swift'],
  ['main.dart', 'Dart'], ['src.v1\\main.PY', 'Python'], ['main.rb', 'Ruby'], ['main.php', 'PHP'],
  ['main.lua', 'Lua'], ['main.jl', 'Julia'], ['main.R', 'R'], ['main.hrl', 'Erlang'],
  ['app.mjs', 'JavaScript'], ['app.jsx', 'JSX'], ['app.cts', 'TypeScript'], ['app.tsx', 'TSX'],
  ['index.html', 'HTML'], ['main.css', 'CSS'], ['main.scss', 'SCSS'], ['App.vue', 'Vue'],
  ['App.svelte', 'Svelte'], ['query.sql', 'SQL'], ['config.json', 'JSON'], ['config.yml', 'YAML'],
  ['config.toml', 'TOML'], ['config.xml', 'XML'], ['build.ps1', 'PowerShell'], ['build.cmd', 'Windows Batch'],
  ['.bashrc', 'Shell'], ['Dockerfile', 'Dockerfile'], ['Gemfile', 'Ruby'], ['CMakeLists.txt', 'CMake'],
]

describe('workspace source formats', () => {
  it.each(samples)('loads %s with the %s language', async (path, language) => {
    const description = getSourceLanguage(path)
    expect(description?.name).toBe(language)
    expect((await description?.load())?.language.parser.parse('test').length).toBe(4)
    expect(isEditableTextPath(path)).toBe(true)
    expect(isWorkspaceMarkdownPath(path)).toBe(false)
  })

  it('preserves Markdown, plain text, media and unsupported file routing', () => {
    expect(isWorkspaceMarkdownPath('docs.v1/README')).toBe(true)
    expect(isWorkspaceMarkdownPath('notes.MD')).toBe(true)
    expect(isEditableTextPath('notes.txt')).toBe(true)
    expect(getSourceLanguage('notes.txt')).toBeUndefined()
    expect(isSupportedPath('image.svg')).toBe(true)
    expect(isEditableTextPath('image.svg')).toBe(false)
    expect(getSourceLanguage('image.svg')).toBeUndefined()
    expect(isSupportedPath('archive.zip')).toBe(false)
    expect(isSupportedPath('notebook.nb')).toBe(false)
  })
})
