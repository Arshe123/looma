// Run against Vite --mode test on port 5189; workspace and file IPC are isolated in memory.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { app, BrowserWindow } = require('electron')

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'looma-script-editor-'))
app.setPath('userData', profile)
app.setPath('sessionData', profile)

app.whenReady().then(async () => {
  const win = new BrowserWindow({ width: 1000, height: 740, show: false, webPreferences: { backgroundThrottling: false } })
  const run = code => win.webContents.executeJavaScript(code)
  const cdp = (method, args) => win.webContents.debugger.sendCommand(method, args)
  const until = async (expression, label) => {
    for (let i = 0; i < 100; i++) {
      if (await run(`Boolean(${expression})`)) return
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    assert.fail(label)
  }
  try {
    await win.loadURL('http://127.0.0.1:5189/scripts/test/note-ref-navigation.html')
    win.webContents.debugger.attach('1.3')
    await cdp('Emulation.setFocusEmulationEnabled', { enabled: true })
    await until('window.ready?.()', 'fixture ready')
    const batch = '@REM # comment\r\n:start\r\nIF "%NAME%"=="hello" GOTO start\r\necho !NEXT! %~dp0 %%i\r\n'
    const shell = '#!/bin/sh\n# comment\nif [ "$NAME" = "hello" ]; then\n  echo ok\nfi\n'
    for (const [name, content, tokens] of [
      ['build.BAT', batch, ['@REM # comment', ':start', 'IF', '%NAME%', '"hello"', 'GOTO', '!NEXT!', '%~dp0', '%%i']],
      ['build.sh', shell, ['#!/bin/sh', '# comment', 'if', '$NAME', '"hello"', 'then']],
      ['example.PY', '# example\ndef hello():\n    return "hello"\n', ['# example', 'def', 'return', '"hello"']],
      ['example.ts', '// example\nconst name: string = "hello";\n', ['// example', 'const', '"hello"']],
      ['Dockerfile', '# image recipe\nFROM scratch\nCMD ["hello"]\n', ['# image recipe', 'FROM', '"hello"']],
      ['note.txt', shell, []],
    ]) {
      await run(`files[${JSON.stringify(name)}] = ${JSON.stringify(content)}; store.openFileTab(${JSON.stringify(name)})`)
      await until(`document.querySelector('.cm-content')?.textContent.startsWith(${JSON.stringify(content.split(/\r?\n/)[0])})`, `source editor mounted for ${name}`)
      const entries = () => run(`Array.from(document.querySelectorAll('.cm-line span[class]'), el => [el.textContent, getComputedStyle(el).color])`)
      if (tokens.length) {
        await until(`${JSON.stringify(tokens)}.every(token => [...document.querySelectorAll('.cm-line span[class]')].some(el => el.textContent === token))`, `${name} syntax tokens rendered`)
      }
      const styled = new Map(await entries())
      for (const token of tokens) assert.ok(styled.has(token), `${name} colors ${token}: ${JSON.stringify([...styled])}`)
      if (!tokens.length) assert.equal(styled.size, 0, 'plain text has no syntax highlighting')
      else {
        assert.ok(new Set(styled.values()).size >= 3, `${name} has distinct token colors`)
        const key = tokens[0]
        await run(`store.setTheme('dark')`)
        assert.notEqual(new Map(await entries()).get(key), styled.get(key), `${name} updates token colors in dark mode`)
        await run(`store.setTheme('light')`)
      }
      if (!tokens.length) continue
      await run(`document.querySelector('.cm-content').focus()`)
      const newline = name.endsWith('.BAT') ? '\r\n' : '\n'
      await cdp('Input.insertText', { text: `echo first\necho second\n` })
      const saved = `echo first${newline}echo second${newline}${content}`
      await until(`files[${JSON.stringify(name)}] === ${JSON.stringify(saved)}`, `${name} autosaves with its original line endings`)
    }
    await run(`(async () => {
      files['notes.v1/README'] = ${JSON.stringify('# 无后缀标题\n')}
      files['草稿.sh'] = ${JSON.stringify('# 改名后标题\n')}
      const vueUrl = performance.getEntriesByType('resource').find(e => new URL(e.name).pathname.endsWith('/vue.js')).name
      const { h, render } = await import(vueUrl)
      const { default: FileTree } = await import('/src/renderer/components/FileTree.vue')
      Object.assign(electronAPI.fs, {
        listDir: async () => ({ success: true, data: Object.keys(files).filter(name => !name.includes('/')).map(name => ({ name, relativePath: name, isDirectory: false, size: 0, mtimeMs: 0, birthtimeMs: 0 })) }),
        watchAdd: async () => ({ success: true }),
        rename: async (_workspace, from, name) => {
          files[name] = files[from]
          delete files[from]
          return { success: true, data: name }
        },
      })
      const host = document.createElement('div')
      host.id = 'test-file-tree'
      document.body.append(host)
      const tree = h(FileTree)
      tree.appContext = document.querySelector('#app').__vue_app__._context
      render(tree, host)
      await store.loadDir('isolated', '')
      store.openFileTab('草稿.sh')
    })()`)
    await until(`document.querySelector('.cm-content')?.textContent.includes('# 改名后标题')`, 'script open before rename')
    await run(`document.querySelector('#test-file-tree [title="草稿.sh"]').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))`)
    await until(`document.querySelector('button[title="重命名"]')`, 'rename menu open')
    await run(`document.querySelector('button[title="重命名"]').click()`)
    const input = `document.querySelector('#test-file-tree [data-file-tree-row] input')`
    await until(`${input}?.value === '草稿.sh'`, 'script suffix is visible in rename')
    await run(`{
      const field = ${input}
      field.value = '草稿'
      field.dispatchEvent(new Event('input', { bubbles: true }))
      field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    }`)
    await until(`store.activeFileRelativePath === '草稿.md' && document.querySelector('.tiptap h1')?.textContent.includes('改名后标题')`, 'renamed script opens as Markdown')
    assert.equal(await run(`Object.hasOwn(files, '草稿') || Object.hasOwn(files, '草稿.sh')`), false)

    await run(`store.openFileTab('notes.v1/README')`)
    await until(`document.querySelector('.tiptap h1')?.textContent.includes('无后缀标题')`, 'existing extensionless file renders Markdown')
    await run(`document.querySelector('button[title="编辑模式"]').click()`)
    await until(`document.querySelector('.cm-content')?.textContent.includes('# 无后缀标题')`, 'existing extensionless file opens in Markdown source mode')
    await run(`document.querySelector('.cm-content').focus()`)
    await cdp('Input.insertText', { text: '更新\n\n' })
    await until(`files['notes.v1/README'] === ${JSON.stringify('更新\n\n# 无后缀标题\n')}`, 'extensionless file saves to original path')
    assert.equal(await run(`Object.hasOwn(files, 'notes.v1/README.md')`), false)
    console.log('Shell/Batch highlighting and autosave, script-to-Markdown rename, and extensionless Markdown editing passed.')
  } finally {
    win.destroy()
  }
}).then(() => app.exit(0), error => {
  console.error(error)
  app.exit(1)
})
app.on('quit', () => fs.rmSync(profile, { recursive: true, force: true }))
