// Start Vite: npx vite --mode test --host 127.0.0.1 --port 5189
// Run: npx electron scripts/verify-markdown-history.cjs
const { app, BrowserWindow } = require('electron')
const assert = require('node:assert/strict')
const { mkdtempSync, rmSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')

const profile = mkdtempSync(join(tmpdir(), 'looma-markdown-history-'))
app.setPath('userData', profile)
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
const original = '# 标题\n\n正文'
const richEdited = `${original}甲`
const bothEdited = `${richEdited}乙`

app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, webPreferences: { backgroundThrottling: false } })
  const run = code => win.webContents.executeJavaScript(code)
  win.webContents.debugger.attach('1.3')
  const send = (method, params) => win.webContents.debugger.sendCommand(method, params)
  const snapshot = () => run('window.fixture?.snapshot()')
  const waitFor = async (check, message) => {
    for (let i = 0; i < 100; i++) {
      if (await check()) return
      await delay(20)
    }
    assert.fail(`${message}: ${JSON.stringify(await snapshot())}`)
  }
  const focus = side => run(`fixture.focus(${JSON.stringify(side)})`)
  const mode = title => run(`fixture.mode(${JSON.stringify(title)})`)
  const type = text => send('Input.insertText', { text })
  const key = async (letter, shift = false, ctrl = process.platform !== 'darwin') => {
    const modifiers = (ctrl ? 2 : 4) | (shift ? 8 : 0)
    const params = { key: shift ? letter.toUpperCase() : letter, code: `Key${letter.toUpperCase()}`, modifiers, windowsVirtualKeyCode: letter.toUpperCase().charCodeAt(0) }
    await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...params })
    await send('Input.dispatchKeyEvent', { type: 'keyUp', ...params })
  }
  let failed = false
  try {
    await win.loadURL('http://127.0.0.1:5189/scripts/test/markdown-history.html')
    await send('Emulation.setFocusEmulationEnabled', { enabled: true })
    await waitFor(async () => (await snapshot())?.rich === original, '富文本未就绪')
    await focus('rich')
    await type('甲')
    // Switch inside the rich-text serialization debounce.
    await mode('编辑模式')
    await waitFor(async () => (await snapshot()).source === richEdited, '切换必须带上最后一次富文本修改')
    await key('z')
    await waitFor(async () => (await snapshot()).source === original, '切到源码后无需再点击正文即可撤销富文本修改')
    await key('z', true)
    await waitFor(async () => (await snapshot()).source === richEdited, '源码应能重做富文本修改')

    await focus('source')
    await type('乙')
    await mode('分割视图')
    await waitFor(async () => (await snapshot()).rich === bothEdited, '分栏没有同步源码修改')
    await focus('rich')
    await key('z')
    await waitFor(async () => (await snapshot()).source === richEdited && (await snapshot()).rich === richEdited, '富文本应撤销最近的源码修改，两侧同步')
    await key('z')
    await waitFor(async () => (await snapshot()).source === original && (await snapshot()).rich === original, '继续撤销先前的富文本修改')
    await focus('source')
    await run("window.electronAPI.platform = 'win32'")
    await key('y', false, true)
    await waitFor(async () => (await snapshot()).source === richEdited, 'Windows/Linux Ctrl+Y 应能重做')
    await run(`window.electronAPI.platform = ${JSON.stringify(process.platform)}`)
    await focus('rich')
    await key('z', true)
    await waitFor(async () => (await snapshot()).source === bothEdited && (await snapshot()).rich === bothEdited, '在两侧分别重做，应回到最新内容')
    await waitFor(async () => (await snapshot()).saves.at(-1) === bothEdited, '重做后的内容应进入保存流程')

    await key('z')
    await waitFor(async () => (await snapshot()).rich === richEdited, '再次撤销源码修改')
    await type('丙')
    await key('z', true)
    await waitFor(async () => (await snapshot()).source?.includes('丙'), '新编辑应清除重做分支')
    assert.ok(!(await snapshot()).content.includes('乙'))

    await run(`fixture.replace(${JSON.stringify(original)})`)
    await waitFor(async () => (await snapshot()).rich === original && (await snapshot()).source === original, '外部内容未同步')
    await focus('rich')
    await key('z')
    assert.equal((await snapshot()).rich, original, '外部内容替换不能撤回为旧笔记内容')

    await run('fixture.selectBody()')
    await key('b')
    await mode('编辑模式')
    await waitFor(async () => (await snapshot()).source === '# 标题\n\n**正文**', '富文本加粗未进入源码')
    await focus('source')
    await key('z')
    await waitFor(async () => (await snapshot()).source === original, '源码应能撤销富文本格式修改')

    await mode('预览模式')
    await waitFor(async () => (await snapshot()).rich === original, '预览未恢复')
    await focus('rich')
    await type('丁')
    await type('戊')
    await mode('编辑模式')
    await waitFor(async () => (await snapshot()).source === `${original}丁戊`, '连续输入未进入历史')
    await key('z')
    await waitFor(async () => (await snapshot()).source === original, '同一段连续输入应一次撤销')
    console.log('普通 Markdown 跨模式与分栏撤销／重做、连续输入、重做分支、外部载入、格式与保存通过')
  } catch (error) {
    failed = true
    console.error(error)
  } finally {
    win.destroy()
    rmSync(profile, { recursive: true, force: true })
    app.exit(failed ? 1 : 0)
  }
})
