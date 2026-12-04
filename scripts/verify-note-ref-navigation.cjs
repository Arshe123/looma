// Isolated MainContent + real KeepAlive editors and hover previews.
const { app, BrowserWindow } = require('electron')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const profile = fs.mkdtempSync(path.join(process.env.TMPDIR, 'looma-note-ref-'))
app.setPath('userData', profile)
app.setPath('sessionData', profile)
const wait = (ms = 250) => new Promise(resolve => setTimeout(resolve, ms))
app.whenReady().then(async () => {
 const win = new BrowserWindow({width:1100,height:850,show:false,webPreferences:{backgroundThrottling:false}})
 const run = code => win.webContents.executeJavaScript(code)
 // Target the isolated renderer rather than an OS pointer left by an earlier window.
 const mouse = async event => {
  const type = {mouseMove:'mouseMoved',mouseDown:'mousePressed',mouseUp:'mouseReleased'}[event.type]
  const modifiers = (event.modifiers || []).reduce((mask,key)=>mask|({meta:4,control:2,shift:8,alt:1}[key]||0),0)
  await win.webContents.debugger.sendCommand('Input.dispatchMouseEvent',{type,x:event.x,y:event.y,button:event.button||'none',clickCount:event.clickCount||0,modifiers})
 }
 const focusWindow = async () => {
  for(let attempt=0;attempt<20;attempt++) {
   app.focus({steal:true}); win.focus()
   await wait(100)
   if(await run('document.hasFocus()')) return
  }
  assert.fail('isolated Electron window did not gain native focus')
 }
 win.webContents.on('console-message', (_e, level, message) => { if(level >= 2) console.log('renderer:',message) })
 try {
  if (process.argv.includes('--chat')) {
   const opened = []
   win.webContents.setWindowOpenHandler(({url}) => { opened.push(url); return {action:'deny'} })
   await win.loadURL('http://127.0.0.1:5189/scripts/test/note-ref-navigation.html?chat')
   win.webContents.debugger.attach('1.3')
   await win.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled',{enabled:true})
   await run('document.fonts.ready')
   const chatReady = 'document.querySelectorAll(".ai-markdown a").length === 5 && document.querySelector(".ai-markdown .looma-mermaid-preview img")?.naturalWidth > 0'
   for(let i=0;i<100 && !await run(chatReady);i++) await wait(100)
   assert.ok(await run(chatReady),'chat renders the Mermaid diagram and note links')
   const linkPoint = index => run(`(()=>{const a=document.querySelectorAll('.ai-markdown a')[${index}];a.scrollIntoView({block:'nearest'});const r=a.getBoundingClientRect();return {x:Math.round(r.left+r.width/2),y:Math.round(r.top+r.height/2)}})()`)
   const click = async index => {
    const point = await linkPoint(index)
    await mouse({type:'mouseDown',button:'left',clickCount:1,...point})
    await mouse({type:'mouseUp',button:'left',clickCount:1,...point})
   }
   const hover = async index => {
    await mouse({type:'mouseMove',x:2,y:2})
    await wait(400)
    const point = await linkPoint(index)
    assert.equal(await run(`document.elementFromPoint(${point.x},${point.y})?.closest('.ai-markdown a') === document.querySelectorAll('.ai-markdown a')[${index}]`),true,'the chat link is under the pointer')
    await mouse({type:'mouseMove',...point})
    await wait(650)
    return run(`([...document.querySelectorAll('.looma-note-preview')].map(el=>el.textContent))`)
   }
   for(let i=0;i<100 && !await run('!!document.querySelector(".tiptap")');i++) await wait(100)
   assert.ok(await run('!!document.querySelector(".tiptap")'),'nested editor is mounted')
   await run('reads.length=0')
   let cards = await hover(0)
   assert.equal(cards.length,1,'the nested editor and chat must not render overlapping cards')
   assert.match(cards[0],/定位内容唯一标记/,'chat preview uses the workspace root even with a nested editor open')
   assert.deepEqual(await run('reads'),[],'the editor chunk reader must not handle chat links')
   assert.deepEqual(await run('previewReads'),[{workspaceId:'isolated',path:'targets/目标 笔记.md',purpose:'link-preview'}])
   for(const index of [1,2,3]) assert.deepEqual(await hover(index),[],'invalid and web links never show a note preview')
   assert.equal(await run('previewReads.length'),1)
   await run(`store.closeTab(store.activeTabId)`)
   for(let i=0;i<60 && await run('!!document.querySelector(".tiptap")');i++) await wait(100)
   assert.ok(await run('!document.querySelector(".tiptap")'),'the editor is closed before hovering the plain-text reference')
   cards = await hover(4)
   assert.equal(cards.length,1,'chat hover works without an open editor')
   assert.match(cards[0],/纯文本第 80 行/,'plain-text line range appears in the preview')
   assert.deepEqual(await run('previewReads.at(-1)'),{workspaceId:'isolated',path:'targets/纯文本.txt',purpose:'link-preview'})
   await mouse({type:'mouseMove',x:2,y:2});await wait(400)
   await click(1); await click(2); await click(3)
   assert.deepEqual(opened,['https://example.invalid/wiki?id=1#target'])
   assert.deepEqual(await run('checks'),[])
   await click(0)
   const headingGeometry = `(()=>{const h=document.querySelector('.tiptap h2'), pane=h?.closest('.overflow-y-auto');return {trace, top:pane?.scrollTop, height:pane?.clientHeight, delta:h&&pane?h.getBoundingClientRect().top-pane.getBoundingClientRect().top:null}})()`
   const isAligned = ({top,delta}) => top>400 && delta!==null && Math.abs(delta)<100
   let geometry = await run(headingGeometry)
   for(let i=0;i<60 && !isAligned(geometry);i++) { await wait(100); geometry = await run(headingGeometry) }
   assert.deepEqual(await run('checks'),[{workspaceId:'isolated',path:'targets/目标 笔记.md',strict:true}])
   assert.equal(await run('store.activeFileRelativePath'),'targets/目标 笔记.md')
   assert.ok(await run('reads.some(r => r.path === "/isolated/targets/目标 笔记.md")'))
   assert.ok(isAligned(geometry),`target heading must be visible, not just the correct tab: ${JSON.stringify(geometry)}`)
   await run(`window.dispatchEvent(new CustomEvent('looma:open-note-ref',{detail:{workspaceId:'other',relativePath:'targets/未打开.md'}}))`)
   assert.equal(await run('checks.length'),1,'a different workspace must not resolve in the current window')
   await click(4)
   const atTextLine = `(()=>{const pane=document.querySelector('.cm-scroller');const line=[...(pane?.querySelectorAll('.cm-line')||[])].find(el=>el.textContent==='纯文本第 80 行');return pane?.scrollTop>500 && !!line && Math.abs(line.getBoundingClientRect().top-pane.getBoundingClientRect().top)<70})()`
   for(let i=0;i<60 && !await run(atTextLine);i++) await wait(100)
   assert.equal(await run('store.activeFileRelativePath'),'targets/纯文本.txt')
   assert.ok(await run(atTextLine),'the first line of a .txt range must be visible near the top')
   assert.match((await hover(0))[0] || '',/定位内容唯一标记/)
   await run(`(() => {
    const links = document.querySelectorAll('.ai-markdown a'); const first = links[0]; const next = links[4];
    first.dispatchEvent(new MouseEvent('mouseout',{bubbles:true,relatedTarget:next}));
    next.dispatchEvent(new MouseEvent('mouseover',{bubbles:true,relatedTarget:first}));
    first.remove();
   })()`)
   await wait(500)
   assert.match(await run('document.querySelector(".looma-note-preview")?.textContent || ""'),/纯文本第 80 行/,'removing the old link must not cancel a newer hover')
   // Reset the synthetic hover by replacing its anchor before resuming CDP pointer input.
   await run(`window.originalReply = store.aiAssistant.conversations[0].messages[0].text; store.aiAssistant.conversations[0].messages[0].text = '更新后的回复没有链接'; void 0`)
   assert.equal(await run('document.querySelectorAll(".looma-note-preview").length'),0)
   for (const pending of [false,true]) {
    await run(`store.aiAssistant.conversations[0].messages[0].text = originalReply; void 0`)
    if (pending) await run(`const read = electronAPI.fs.readAgentReference; electronAPI.fs.readAgentReference = async (...args) => { const result = await read(...args); await new Promise(resolve => { window.finishPreviewRead = resolve }); return result }; void 0`)
    const replyCards = await hover(0)
    assert.match(replyCards[0] || '',pending ? /加载中/ : /定位内容唯一标记/)
    await run(`store.aiAssistant.conversations[0].messages[0].text = '更新后的回复没有链接'; void 0`)
    assert.equal(await run('document.querySelectorAll(".ai-markdown a").length'),0)
    await mouse({type:'mouseMove',x:2,y:2})
    await wait(400)
    assert.equal(await run('document.querySelectorAll(".looma-note-preview").length'),0,'replacing the hovered link closes its preview')
    if (pending) {
     await run('window.finishPreviewRead()')
     await wait(300)
     assert.equal(await run('document.querySelectorAll(".looma-note-preview").length'),0,'a late read cannot restore the removed preview')
    }
   }
   console.log('PASS chat workspace-root hover with and without an editor, scoped reads, heading/line navigation, invalid links, external URL and Mermaid diagram')
   win.webContents.debugger.detach();win.destroy();fs.rmSync(profile,{recursive:true,force:true});app.exit(0)
   return
  }
  await win.loadURL('http://127.0.0.1:5189/scripts/test/note-ref-navigation.html')
  win.webContents.debugger.attach('1.3')
  for(let i=0;i<100 && !await run('window.ready?.()');i++) await wait(100)
  assert.ok(await run('ready()'))
  win.show(); app.focus({steal:true}); win.focus(); await wait(500)
  await run('document.fonts.ready')
  await run("store.openFileTab('source/start.md')")
  await wait(800)
  await focusWindow()
  await run('editor().commands.setTextSelection(1);editor().view.focus()')
  await wait(300)
  const point = await run(`(()=>{const a=document.querySelector('.tiptap a');const r=a.getBoundingClientRect();return {x:Math.round(r.left+r.width/2),y:Math.round(r.top+r.height/2)}})()`)
  // A previous run may leave the native pointer at this exact link position.
  await mouse({type:'mouseMove',x:2,y:2})
  await wait(100)
  await mouse({type:'mouseMove',...point})
  await wait(600)
  const hover = await run(`({cards:[...document.querySelectorAll('.looma-note-preview')].map(el=>el.textContent),reads,href:document.querySelector('.tiptap a').getAttribute('href')})`)
  console.log('HOVER',JSON.stringify(hover))
  // Run navigation even if hover is broken to capture both user symptoms.
  await mouse({type:'mouseDown',button:'left',clickCount:1,...point,modifiers:['meta']})
  await mouse({type:'mouseUp',button:'left',clickCount:1,...point,modifiers:['meta']})
  await wait(1200)
  const navigation = await run(`(()=>{const e=document.querySelector('.tiptap'),h=e.querySelector('h2'),pane=e.closest('.overflow-y-auto');return {trace,navigations,active:store.activeFileRelativePath,top:pane?.scrollTop,headingTop:h?.getBoundingClientRect().top,paneTop:pane?.getBoundingClientRect().top}})()`)
  console.log('NAVIGATION',JSON.stringify(navigation))
  assert.equal(hover.cards.length,1,'only the active editor may show a hover preview')
  assert.match(hover.cards[0],/定位内容唯一标记/,'hover reads and locates the referenced content')
  assert.ok(!hover.cards[0].includes('无法读取该笔记内容'))
  assert.deepEqual(navigation.navigations,[{relativePath:'targets/目标 笔记.md',anchor:{kind:'heading',text:'中文 标题'}}])
  assert.ok(navigation.top>1000,'first-open navigation scrolls to the target heading')
  assert.ok(Math.abs(navigation.headingTop-navigation.paneTop)<100,'target heading is visible near the viewport top')
  console.log('PASS cached-editor hover isolation, Chinese encoded destination/anchor and first-open heading navigation')
  // Re-activate a cached target whose saved reading position is the top.
  await run(`document.querySelector('.tiptap').closest('.overflow-y-auto').scrollTop=0`)
  await wait(400)
  await run("store.openFileTab('source/start.md')")
  await wait(600)
  await focusWindow()
  await run('editor().commands.setTextSelection(1);editor().view.focus()')
  await wait(300)
  const linkPoint = async index => run(`(()=>{const r=document.querySelectorAll('.tiptap a')[${index}].getBoundingClientRect();return {x:Math.round(r.left+r.width/2),y:Math.round(r.top+r.height/2)}})()`)
  const linePoint = await linkPoint(1)
  await mouse({type:'mouseMove',x:2,y:2})
  await wait(100)
  await mouse({type:'mouseMove',...linePoint})
  await wait(500)
  assert.equal(await run('document.querySelectorAll(".looma-note-preview").length'),1,'reactivated source owns exactly one preview')
  await mouse({type:'mouseDown',button:'left',clickCount:1,...linePoint,modifiers:['meta']})
  await mouse({type:'mouseUp',button:'left',clickCount:1,...linePoint,modifiers:['meta']})
  await wait(1000)
  assert.deepEqual(await run('navigations.at(-1).anchor'),{kind:'line-range',start:123,end:125})
  const lineTop = await run(`document.querySelector('.tiptap').closest('.overflow-y-auto').scrollTop`)
  console.log('REACTIVATED LINE',lineTop)
  assert.ok(lineTop>1000,'line-range navigation overrides the cached top-of-file snapshot')
  await run("store.openFileTab('source/start.md');delete store.openedTextFileContents['targets/未打开.md'];reads=[]")
  await wait(700)
  await focusWindow()
  await run('editor().commands.setTextSelection(1);editor().view.focus()')
  await wait(300)
  await mouse({type:'mouseMove',...await linkPoint(2)})
  await wait(600)
  assert.deepEqual(await run('reads'),[{path:'/isolated/targets/未打开.md',offset:0,maxBytes:262144}],'uncached hover reads the exact resolved target once')
  assert.equal(await run('document.querySelectorAll(".looma-note-preview").length'),1)
  assert.match(await run('document.querySelector(".looma-note-preview").textContent'),/定位内容唯一标记/)
  console.log('PASS cached-target line range, reactivated hover, real preview chunk-read path and fully encoded Chinese anchor')
  for(const [mode,chunked] of [['editor',false],['split',false],['preview',true]]) {
   await run(`(()=>{const path='targets/'+${JSON.stringify(mode)}+'-'+${chunked}+'.md';store.openedTextFileContents[path]={content:targetContent,loadedContent:targetContent,isLoading:false,isPartial:false,isLoadingMore:false,loadRequestId:1,useChunkedPreview:${chunked}};store.fileSessions[path]={markdown:{viewMode:${JSON.stringify(mode)},splitRatio:0.5}};window.dispatchEvent(new CustomEvent('looma:open-note-ref',{detail:{relativePath:path,anchor:{kind:'line',line:123}}}))})()`)
   const readPositions = () => run(`({source:document.querySelector('.cm-scroller')?.scrollTop,rich:document.querySelector('.tiptap')?.closest('.overflow-y-auto')?.scrollTop,chunked:document.querySelector('.chunked-markdown-editor .cm-scroller')?.scrollTop})`)
   const ready = ({source,rich,chunked:continuous}) => (mode==='preview' || source>1000) && (mode!=='split' || rich>1000) && (!chunked || continuous>1000)
   let positions = await readPositions()
   for(let i=0;i<50 && !ready(positions);i++) { await wait(100); positions = await readPositions() }
   console.log('MODE',mode,chunked,positions)
   if(mode!=='preview') assert.ok(positions.source>1000,'source view receives line navigation after mounting')
   if(mode==='split') assert.ok(positions.rich>1000,'split preview also receives line navigation')
   if(chunked) assert.ok(positions.chunked>1000,'chunked preview receives line navigation after mounting')
  }
  console.log('PASS first-open source/split/chunked navigation readiness')
  win.webContents.debugger.detach();win.destroy();fs.rmSync(profile,{recursive:true,force:true});app.exit(0)
 } catch(error) {console.error(error);win.destroy();fs.rmSync(profile,{recursive:true,force:true});app.exit(1)}
})
