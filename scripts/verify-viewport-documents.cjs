// npm run build first. Real workspace, preload, IPC and filesystem, isolated profile.
const { app, BrowserWindow, ipcMain } = require('electron')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const assert = require('node:assert/strict')
const { pathToFileURL } = require('node:url')
const root = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'looma-viewport-documents-'))
for (const name of ['appData', 'userData', 'sessionData']) {
  const dir = path.join(root, name)
  fs.mkdirSync(dir)
  app.setPath(name, dir)
}
delete process.env.VITE_DEV_SERVER_URL
process.env.RAG_SERVICE_URL = 'http://127.0.0.1:1'
const workspace = path.join(root, 'workspace')
fs.mkdirSync(workspace)
const metadata = path.join(root, 'appData/workspace-meta/looma')
fs.mkdirSync(metadata, { recursive: true })
fs.writeFileSync(path.join(metadata, 'workspaces.json'), JSON.stringify({
  workspaces: [{ id: 'fixture', name: 'Fixture', path: workspace, createdAt: 1, lastOpenedAt: 1 }],
  order: ['fixture'], activeId: 'fixture',
}))
const file = path.join(workspace, 'viewport.md')
const early = '# 首屏\r\n\r\n' + '这是一段首部说明。'.repeat(6) + '\r\n'
const middle = '# 远端\r\n\r\n' + '这是远端窗口说明。'.repeat(6) + '\r\n'
const source = early.repeat(90_000) + middle.repeat(90_000)
fs.writeFileSync(file, source)
const size = fs.statSync(file).size
assert.ok(size > 25 * 1024 * 1024)
const events = []
const handle = ipcMain.handle.bind(ipcMain)
ipcMain.handle = (channel, listener) => handle(channel, (event, ...args) => {
  if (channel.startsWith('file:') && args[0] === file) events.push([channel, ...args.slice(1, 3)])
  return listener(event, ...args)
})
const until = async (check, label) => {
  for (let i = 0; i < 180; i++) {
    if (await check()) return
    await new Promise(resolve => setTimeout(resolve, 70))
  }
  throw new Error(`Timeout: ${label}`)
}
let phase = 'startup'
const watchdog = setTimeout(() => { console.error('Viewport verification stalled:', phase, events.map(([channel, offset]) => [channel, offset])); finish(1) }, 35_000)
function finish(code) {
  clearTimeout(watchdog)
  for (const win of BrowserWindow.getAllWindows()) win.destroy()
  fs.rmSync(root, { recursive: true, force: true })
  app.exit(code)
}
;(async () => {
  const mainPath = path.resolve('dist-electron/index.js')
  const bundle = fs.readFileSync(mainPath, 'utf8')
  const constructor = /new ([A-Za-z_$][\w$]*)\(\{\s*width:/g
  assert.equal([...bundle.matchAll(constructor)].length, 1)
  const hidden = path.join(root, 'main.mjs')
  fs.writeFileSync(hidden, bundle.replace(constructor, 'new $1({ show: false, width:').replace('import.meta.url', JSON.stringify(pathToFileURL(mainPath).href)))
  BrowserWindow.prototype.show = () => {}
  BrowserWindow.prototype.focus = () => {}
  app.focus = () => {}
  const main = await import(pathToFileURL(hidden).href)
  await app.whenReady()
  const win = BrowserWindow.getAllWindows()[0] || main.createWindow('fixture')

  const run = code => win.webContents.executeJavaScript(code)
  const input = 'document.querySelector("[aria-label=\\"跳转到大文件位置\\"]")'
  const surface = 'document.querySelector(".chunked-markdown-editor .cm-content")'
  await until(async () => !win.webContents.isLoading() && await run('!!document.querySelector("header")'), 'workspace ready')
  app.emit('open-file', { preventDefault() {} }, file)
  phase = 'first window'
  await until(async () => await run(`!!${surface}?.isContentEditable`), 'editable first window')
  assert.equal(await run(`!!${input}`), false, 'no separate position slider')
  assert.ok(events.filter(([c]) => c === 'file:readTextWindow').length === 1)
  win.webContents.debugger.attach('1.3')
  await win.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true })
  const insert = async text => {
    await run(`${surface}.focus()`)
    await win.webContents.debugger.sendCommand('Input.insertText', { text })
  }
  await insert('首窗修改🙂')
  await until(() => fs.readFileSync(file, 'utf8').includes('首窗修改🙂'), 'first window saves')
  phase = 'scroll'
  await new Promise(resolve => setTimeout(resolve, 600)) // Let the real file watcher settle the save acknowledgment.
  await win.webContents.debugger.sendCommand('Page.bringToFront')
  const scroll = await run(`(() => { const content=${surface}, scroller=content.closest('.cm-scroller'); window.firstViewport = content; scroller.scrollTop=(scroller.scrollHeight-scroller.clientHeight)*0.94; scroller.dispatchEvent(new Event('scroll')); return [scroller.scrollTop, scroller.scrollHeight, scroller.clientHeight, content.getBoundingClientRect().height]; })()`)
  assert.ok(scroll[0] > 0, `CodeMirror must actually scroll: ${scroll}`)
  await until(() => events.some(([channel, offset]) => channel === 'file:readTextWindow' && offset > 0 && offset < 128 * 1024), `scroll requests a nearby overlapping window (${scroll})`)
  await until(async () => await run(`${surface} !== window.firstViewport && ${surface}?.isContentEditable`), 'nearby window settled')
  await insert('次窗修改🙂')
  await until(() => fs.readFileSync(file, 'utf8').includes('次窗修改🙂'), 'nearby window saves')
  const after = fs.readFileSync(file, 'utf8')
  assert.equal(after.replace('首窗修改🙂', '').replace('次窗修改🙂', ''), source)
  assert.ok(after.indexOf('次窗修改🙂') > 32 * 1024, 'the second edit must land beyond the initial view')
  assert.equal(events.filter(([channel]) => channel === 'file:readMarkdown' || channel === 'file:writeMarkdown').length, 0)
  assert.ok(events.filter(([channel]) => channel === 'file:readTextWindow').every(([, , length]) => length <= 128 * 1024))
  console.log('PASS: no position slider; production workspace loads the next window on scroll, saves both patches and preserves every other byte')
  finish(0)
})().catch(error => { console.error(error, events.map(([channel, offset]) => [channel, offset])); finish(1) })
