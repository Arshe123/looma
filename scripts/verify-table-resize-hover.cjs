// Start Vite in test mode on port 5189, then run:
// npx electron scripts/verify-table-resize-hover.cjs
const { app, BrowserWindow } = require('electron')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const profile = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'looma-table-resize-'))
app.setPath('userData', profile)
function finish(code) {
  fs.rmSync(profile, { recursive: true, force: true })
  app.exit(code)
}

app.whenReady().then(async () => {
  const win = new BrowserWindow({ width: 1400, height: 850, show: false, webPreferences: { backgroundThrottling: false } })
  const run = code => win.webContents.executeJavaScript(code)
  const mouse = (type, x, y, button = 'none', buttons = 0) => win.webContents.debugger.sendCommand('Input.dispatchMouseEvent', {
    type, x, y, button, buttons, clickCount: button === 'none' ? 0 : 1,
  })
  const frame = () => run('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
  const inspect = () => run(`(() => {
    const root = document.querySelector('#ordinary .tiptap')
    const rows = [...root.querySelectorAll('tr')]
    return {
      heights: rows.map(row => row.getBoundingClientRect().height),
      widths: [...rows[0].cells].map(cell => cell.getBoundingClientRect().width),
      handles: root.querySelectorAll('.column-resize-handle').length,
      cursor: getComputedStyle(root).cursor,
      source: pm().getMarkdown(),
    }
  })()`)

  try {
    await win.loadURL('http://127.0.0.1:5189/src/renderer/components/editor/test/rich-text-parity.browser.html')
    for (let i = 0; i < 100 && !await run('window.ready?.()'); i++) await new Promise(resolve => setTimeout(resolve, 100))
    assert.ok(await run('window.ready?.()'), 'real editor fixture is ready')
    win.webContents.debugger.attach('1.3')
    await win.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true })
    for (const [name, header, body] of [
      ['text', '| 一 | 二 | 三 |', '| 甲 | 乙 | 丙 |'],
      ['empty', '|  |  |  |', '|  |  |  |'],
    ]) {
      const source = [header, '| --- | --- | --- |', body, body].join('\n')
      await mouse('mouseMoved', 1390, 790)
      await run(`(async () => { state.width = 680; await setFixture(${JSON.stringify(source)}); await document.fonts.ready })()`)
      await frame()
      const { x, y } = await run(`(() => {
        const cell = document.querySelector('#ordinary tbody td')
        cell.scrollIntoView({ block: 'nearest' })
        const rect = cell.getBoundingClientRect()
        return { x: rect.right - 2, y: rect.top + rect.height / 2 }
      })()`)
      const before = await inspect()
      assert.equal(before.heights.length, 3)
      assert.equal(before.handles, 0)
      await mouse('mouseMoved', x, y)
      await frame()
      const hover = await inspect()
      assert.equal(hover.handles, before.heights.length)
      assert.equal(hover.cursor, 'col-resize')
      assert.deepEqual(hover.heights, before.heights, `${name}: hover must preserve every row height`)
      assert.deepEqual(hover.widths, before.widths)
      assert.equal(hover.source, before.source)
      await mouse('mouseMoved', 1390, 790)
      await frame()
      assert.deepEqual(await inspect(), before, `${name}: mouse leave restores the idle state`)

      await mouse('mouseMoved', x, y)
      await mouse('mousePressed', x, y, 'left', 1)
      await mouse('mouseMoved', x + 40, y, 'none', 1)
      await mouse('mouseReleased', x + 40, y, 'left')
      await mouse('mouseMoved', 1390, 790)
      await frame()
      const resized = await inspect()
      assert.ok(resized.widths[0] > before.widths[0], `${name}: the handle still resizes the column`)
      assert.equal(resized.source, before.source)
      console.log(`${name}: row heights stable on hover; column drag still works`)
    }
  } finally {
    win.destroy()
  }
  finish(0)
}).catch(error => {
  console.error(error)
  finish(1)
})
