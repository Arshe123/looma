// Build first. Runs the real renderer/preload/main against a temporary workspace.
const { app, BrowserWindow } = require('electron')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'looma-sidebars-'))
for (const name of ['appData', 'userData', 'sessionData']) {
  const dir = path.join(root, name)
  fs.mkdirSync(dir)
  app.setPath(name, dir)
}
const devRenderer = process.argv.includes('--dev-renderer')
if (devRenderer) process.env.VITE_DEV_SERVER_URL = 'http://127.0.0.1:5189'
else delete process.env.VITE_DEV_SERVER_URL
process.env.RAG_SERVICE_URL = 'http://127.0.0.1:1'
const workspace = fs.realpathSync(root) + '/workspace'
fs.mkdirSync(workspace)
fs.writeFileSync(path.join(workspace, 'blank.md'), '')
const appMeta = path.join(root, 'appData', 'workspace-meta', 'looma')
fs.mkdirSync(appMeta, { recursive: true })
fs.writeFileSync(path.join(appMeta, 'workspaces.json'), JSON.stringify({
  workspaces: [{ id: 'fixture', name: 'Fixture', path: workspace, createdAt: 1, lastOpenedAt: 1 }], order: ['fixture'], activeId: 'fixture',
}))
const metaPath = path.join(workspace, '.looma', 'workspace.json')
fs.mkdirSync(path.dirname(metaPath))
fs.writeFileSync(metaPath, JSON.stringify({ fileSidebarOpen: true, activeAuxiliaryPanel: 'ai' }))

async function until(check, label) {
  for (let i = 0; i < 120; i++) {
    if (await check()) return
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error(`Timed out: ${label}`)
}

async function main() {
  await import(pathToFileURL(path.resolve('dist-electron/index.js')).href)
  await app.whenReady()
  await until(() => BrowserWindow.getAllWindows().length, 'initial window')
  const win = BrowserWindow.getAllWindows()[0]
  win.setContentSize(1280, 770)
  win.webContents.on('console-message', (_event, level, message, line, source) => { if (level === 3) console.error('[renderer]', message, `${source}:${line}`) })
  await until(() => !win.webContents.isLoading(), 'renderer navigation')
  await win.webContents.executeJavaScript(`window.addEventListener('unhandledrejection', event => console.error(event.reason?.stack || event.reason))`)
  const run = async code => {
    const result = await win.webContents.executeJavaScript(`(async () => {
      try { return { value: await (${code}) } }
      catch (error) { return { error: String(error.stack || error) } }
    })()`)
    if (result.error) throw new Error(result.error)
    return result.value
  }
  const selector = id => `[data-sidebar-item="${id}"]`
  const side = id => run(`document.querySelector(${JSON.stringify(selector(id))})?.closest('nav').dataset.sidebarToolbar`)
  const pane = id => run(`document.querySelector('[data-sidebar-pane="${id}"] > [id]')?.id`)
  const order = name => run(`Array.from(document.querySelectorAll('[data-sidebar-toolbar="${name}"] [data-sidebar-item]'), el => el.dataset.sidebarItem)`)
  await until(async () => !win.webContents.isLoading() && await pane('ai') === 'workspace-sidebar-right', 'legacy sidebar restored')
  await until(() => run(`Boolean(document.querySelector('[data-sidebar-pane="ai"] textarea:not(:disabled)'))`), 'AI composer ready')
  assert.deepEqual(await order('right'), ['outline', 'ai', 'graph'])
  assert.equal(await pane('files'), 'workspace-sidebar-left')
  await run(`(() => {
    window.sidebarComposer = document.querySelector('[data-sidebar-pane="ai"] textarea');
    window.sidebarComposer.focus();
  })()`)
  const debug = win.webContents.debugger
  debug.attach('1.3')
  await debug.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true })
  await debug.sendCommand('Input.insertText', { text: '保留这条草稿' })
  assert.equal(await run('window.sidebarComposer.value'), '保留这条草稿')

  async function drag(id, target, before) {
    const button = JSON.stringify(selector(id))
    await run(`(() => {
      window.railDrag = new DataTransfer();
      document.querySelector(${button}).dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: window.railDrag }));
    })()`)
    await run(`(() => {
      const rail = document.querySelector('[data-sidebar-toolbar="${target}"]');
      const r = rail.getBoundingClientRect();
      const anchor = ${before ? `document.querySelector(${JSON.stringify(selector(before))})?.getBoundingClientRect()` : 'null'};
      const x = r.left + r.width / 2, y = anchor ? anchor.top + 2 : r.bottom - 20;
      const node = document.elementFromPoint(x, y);
      if (!(r.width > 0 && rail.contains(node))) throw new Error('Drop rail is not hit-testable');
      for (const type of ['dragover', 'drop']) {
        const event = new DragEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, dataTransfer: window.railDrag });
        node.dispatchEvent(event);
        if (!event.defaultPrevented) throw new Error(type + ' was not handled');
      }
      delete window.railDrag;
    })()`)
  }

  await drag('ai', 'left', 'files')
  assert.equal(await pane('ai'), 'workspace-sidebar-left')
  assert.equal(await pane('files'), undefined)
  assert.equal(await run('document.querySelector(\'[data-sidebar-pane="ai"] textarea\') === window.sidebarComposer && window.sidebarComposer.value'), '保留这条草稿')
  await drag('files', 'right', 'outline')
  await run(`document.querySelector(${JSON.stringify(selector('files'))}).click()`)
  assert.equal(await pane('files'), 'workspace-sidebar-right')
  assert.deepEqual(await order('right'), ['files', 'outline', 'graph'])
  await drag('graph', 'right', 'files')
  assert.deepEqual(await order('right'), ['graph', 'files', 'outline'])
  assert.equal(await pane('files'), 'workspace-sidebar-right')

  const layout = () => run(`(() => {
    const root = document.querySelector('.workspace-layout');
    const width = selector => root.querySelector(selector)?.getBoundingClientRect().width ?? 0;
    return {
      center: width('.workspace-document'), files: width('[data-sidebar-pane="files"]'), ai: width('[data-sidebar-pane="ai"]'),
      usable: root.clientWidth - parseFloat(getComputedStyle(root).paddingRight)
        - width('[data-sidebar-toolbar="left"]') - width('[data-sidebar-toolbar="right"]'),
    };
  })()`)
  async function assertExpanded(equal = true) {
    const { center, files, ai, usable } = await layout()
    assert.equal(center, 0, 'empty editor must not take up space')
    assert.ok(files > 0 && ai > 0 && files + ai >= usable - 16, 'both panels must share the available space')
    if (equal) assert.ok(Math.abs(files - ai) <= 1, 'panels should start at equal widths')
  }
  async function dragExpandedDivider(delta) {
    const { x, y, cursor } = await run(`(() => {
      const left = document.querySelector('[data-sidebar-pane="ai"]').getBoundingClientRect();
      const right = document.querySelector('[data-sidebar-pane="files"]').getBoundingClientRect();
      const x = Math.round((left.right + right.left) / 2), y = Math.round(left.top + 60);
      return { x, y, cursor: getComputedStyle(document.elementFromPoint(x, y)).cursor };
    })()`)
    assert.equal(cursor, 'col-resize', 'the actual gap between the panels must be draggable')
    const before = await layout()
    await debug.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', buttons: 1, clickCount: 1, x, y })
    await debug.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', button: 'left', buttons: 1, x: x + delta, y })
    const during = await layout()
    await debug.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', buttons: 0, clickCount: 1, x: x + delta, y })
    assert.ok(Math.abs(during.ai - before.ai - delta) <= 1, 'left panel follows the pointer while dragging')
    assert.ok(Math.abs(during.files - before.files + delta) <= 1, 'right panel takes the remaining space')
    assert.deepEqual(await layout(), during, 'the divider stays in place after release')
    await assertExpanded(false)
  }
  await assertExpanded()
  await run(`document.querySelector(${JSON.stringify(selector('ai'))}).click()`)
  const single = await layout()
  assert.equal(single.ai, 0)
  assert.ok(single.files >= single.usable - 1, 'a single open panel must fill the available space')
  await run(`document.querySelector(${JSON.stringify(selector('files'))}).click()`)
  assert.deepEqual(await layout().then(({ center, ai, files }) => [center, ai, files]), [0, 0, 0])
  await run(`document.querySelector(${JSON.stringify(selector('ai'))}).click()`)
  await run(`document.querySelector(${JSON.stringify(selector('files'))}).click()`)

  const blankTab = '[data-document-tab="file:blank.md"]'
  const openBlankNote = async () => {
    await until(() => run(`Boolean(document.querySelector('[data-sidebar-pane="files"] [title="blank.md"]'))`), 'blank note in file tree')
    await run(`document.querySelector('[data-sidebar-pane="files"] [title="blank.md"]').click()`)
    await until(() => run(`Boolean(document.querySelector('${blankTab}')?.getBoundingClientRect().width)`), 'blank note tab visible')
  }
  await openBlankNote()
  const editing = await layout()
  assert.ok(editing.center >= 360, 'an open blank note is still editor content')
  await run(`document.querySelector('${blankTab} button').click()`)
  await until(() => run(`!document.querySelector('${blankTab}')`), 'last tab closed')
  await assertExpanded()
  await dragExpandedDivider(80)
  const resized = await layout()
  const settingsTab = '[data-document-tab="system:settings"]'
  await run(`document.querySelector('button[title="系统设置"]').click()`)
  await until(() => run(`Boolean(document.querySelector('${settingsTab}')?.getBoundingClientRect().width)`), 'settings opens from expanded layout')
  assert.deepEqual(await layout(), editing)
  await run(`document.querySelector('${settingsTab} button').click()`)
  await until(() => run(`!document.querySelector('${settingsTab}')`), 'settings closed')
  assert.deepEqual(await layout(), resized, 'closing settings restores the adjusted split')
  win.setContentSize(950, 650)
  await until(() => run('window.innerWidth === 950'), 'narrow window')
  await dragExpandedDivider(-60)
  win.setContentSize(1280, 770)
  await until(() => run('window.innerWidth === 1280'), 'wide window')
  await openBlankNote()
  assert.deepEqual(await layout(), editing, 'opening content must restore the normal panel widths')

  win.setContentSize(950, 650)
  await until(() => run(`getComputedStyle(document.querySelector('[data-sidebar-pane="ai"]')).position === 'absolute'`), 'narrow left floating panel')
  assert.equal(await run(`getComputedStyle(document.querySelector('[data-sidebar-pane="files"]')).position`), 'relative')
  assert.ok(await run(`document.querySelector('.workspace-document').getBoundingClientRect().width >= 360`))
  assert.equal(await run(`(() => {
    const panel = document.querySelector('[data-sidebar-pane="ai"]');
    const handle = panel.querySelector('[title="拖动调整辅助面板宽度"]');
    const rect = handle.getBoundingClientRect(), x = rect.x + 4;
    if (!handle.contains(document.elementFromPoint(x, rect.y + 20))) return false;
    const width = panel.clientWidth;
    handle.dispatchEvent(new PointerEvent('pointerdown', { clientX: x, button: 0, bubbles: true }));
    window.dispatchEvent(new PointerEvent('pointermove', { clientX: x + 40 }));
    window.dispatchEvent(new PointerEvent('pointerup'));
    return true;
  })()`), true)
  await until(() => run(`document.querySelector('[data-sidebar-pane="ai"]').clientWidth >= 320`), 'mirrored resizer')

  async function resizeConstrainedFiles(direction) {
    const width = () => run(`document.querySelector('[data-sidebar-pane="files"]')?.clientWidth`)
    await until(async () => { const size = await width(); return size > 0 && size < 180 }, 'file tree constrained below nominal minimum')
    await run(`(() => {
      const handle = document.querySelector('[data-sidebar-pane="files"] [title="拖动调整文件树宽度"]');
      const x = handle.getBoundingClientRect().x + 4;
      handle.dispatchEvent(new PointerEvent('pointerdown', { clientX: x, button: 0, bubbles: true }));
      window.dispatchEvent(new PointerEvent('pointermove', { clientX: x + ${direction * 5} }));
      window.dispatchEvent(new PointerEvent('pointerup'));
    })()`)
    assert.ok(await width(), 'widening a constrained file tree must not close it')
  }
  win.setContentSize(650, 650)
  await resizeConstrainedFiles(-1)
  await drag('files', 'left', null)
  await resizeConstrainedFiles(1)
  win.setContentSize(950, 650)
  await drag('files', 'right', null)
  await drag('graph', 'left', null)
  await drag('outline', 'left', null)
  await drag('files', 'left', null)
  assert.equal(await run(`!!document.querySelector('[data-sidebar-toolbar="right"]')`), false)
  await drag('files', 'right', null)
  assert.equal(await side('files'), 'right')
  assert.equal(await pane('files'), 'workspace-sidebar-right')
  await run(`(() => {
    const files = document.querySelector(${JSON.stringify(selector('files'))});
    files.focus(); files.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', altKey: true, bubbles: true, cancelable: true }));
  })()`)
  assert.equal(await side('files'), 'left')
  assert.equal(await run('document.activeElement.dataset.sidebarItem'), 'files')
  assert.equal(await pane('files'), 'workspace-sidebar-left')
  const finalOrder = await order('left')
  await until(() => {
    const { sidebarLayout } = JSON.parse(fs.readFileSync(metaPath, 'utf8'))
    return sidebarLayout?.left.active === 'files' && sidebarLayout?.right.items.length === 0 && JSON.stringify(sidebarLayout.left.items) === JSON.stringify(finalOrder)
  }, 'real workspace metadata write')
  win.reload()
  try {
    await until(async () => !win.webContents.isLoading() && (await order('left')).join() === finalOrder.join(), 'reload restores toolbar order')
  } catch (error) {
    console.error({ expected: finalOrder, actual: await order('left'), url: win.webContents.getURL(), saved: JSON.parse(fs.readFileSync(metaPath, 'utf8')).sidebarLayout, ipc: await run(`window.electronAPI?.workspaceMeta.get('fixture')`) })
    throw error
  }
  assert.equal(await pane('files'), 'workspace-sidebar-left')
  assert.equal(await run(`!!document.querySelector('[data-sidebar-toolbar="right"]')`), false)
  console.log('PASS empty editor reflow and width restoration, legacy layout, DOM drag/drop and empty rail, AI composer identity/draft, same-side reorder, narrow resize, keyboard focus, metadata IPC and reload')
}

main().then(() => finish(0)).catch(error => { console.error(error); finish(1) })
function finish(code) {
  for (const window of BrowserWindow.getAllWindows()) window.destroy()
  fs.rmSync(root, { recursive: true, force: true })
  app.exit(code)
}
