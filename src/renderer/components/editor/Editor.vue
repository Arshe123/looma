<script setup lang="ts">
import { externalDocumentKey } from './documentSession'
import { inject, ref, onMounted, onUnmounted, onActivated, onDeactivated, watch } from 'vue';
import { EditorView, basicSetup } from 'codemirror';
import { markdown } from '@codemirror/lang-markdown';
import { codeFolding, HighlightStyle, indentUnit, syntaxHighlighting, syntaxTree } from '@codemirror/language';
import { tags } from '@lezer/highlight'
import { dispatchEditorFocus, getEditorFocusLabel, type EditorFocusKind } from '@/shared/utils/editor-focus'
import { EditorState, Compartment, Transaction } from '@codemirror/state';
import { keymap } from '@codemirror/view';
import { indentWithTab } from '@codemirror/commands';
import { EDITOR_INDENT } from '@/shared/utils/tiptap-indentation';
import { useWorkspaceStore } from '../../stores/workspace';
import {
  findBestTextAnchor,
  getScrollRatio,
  lineTextAtOffset,
  setScrollRatio,
} from '@/shared/utils/editor-scroll-sync';
import type { ScrollSyncState } from '@/shared/types/ScrollSyncState'
import { getWritingBottomMargin } from '@/shared/utils/editor-writing-scroll'
import { getExternalTextChange } from '@/shared/utils/editor-content-sync'
import { getDroppedFilePaths, isSupportedDroppedImagePath } from '@/shared/utils/external-file-drop'
import { formatMarkdownImage } from '@/shared/utils/tiptap-image-insertion'
import { importImageBatch } from '@/shared/utils/image-import-batch'
import EditorDropAlert from './EditorDropAlert.vue'
import SourceSelectionQuoteMenu from './SourceSelectionQuoteMenu.vue'
import { getSourceLanguage } from '../../stores/source-file-types'
import type { MarkdownEdit } from './markdownHistory'
import '../shared/code-block-presentation.css'

const props = withDefaults(defineProps<{
  initialContent: string;
  filePath: string;
  relativeFilePath?: string;
  workspaceId?: string | null;
  mode?: 'markdown' | 'plaintext';
  fontSize?: number;
  wordWrap?: boolean;
  sharedHistory?: boolean;
}>(), {
  mode: 'markdown',
  fontSize: 14,
  wordWrap: true,
});

const emit = defineEmits<{
  (e: 'change', value: string, edit?: MarkdownEdit): void
  (e: 'save', value: string): void
  (e: 'scroll-sync', value: ScrollSyncState): void
}>();

const editorContainer = ref<HTMLElement | null>(null);
const workspaceStore = useWorkspaceStore();
const isExternalDocument = inject(externalDocumentKey, false)
const dropErrorMessage = ref('');
const dropTechnicalDetail = ref('');
let editor: EditorView | null = null;
const quoteMenu = ref<InstanceType<typeof SourceSelectionQuoteMenu> | null>(null)
const getEditor = () => editor
let saveTimeout: any = null;
let applyingExternalUpdate = false;
let scrollSyncFrame: number | null = null;
let scrollApplyFrame: number | null = null;

let editorFocusActive = true
onActivated(() => { editorFocusActive = true })
onDeactivated(() => { editorFocusActive = false })

const publishEditorFocus = (view: EditorView, position = view.state.selection.main.head, clicked = false) => {
  if (!editorFocusActive || !view.dom.isConnected || !props.relativeFilePath) return
  if (!clicked && (!view.hasFocus || applyingExternalUpdate)) return
  const line = view.state.doc.lineAt(position)
  let text = view.state.doc.sliceString(line.from, Math.min(line.to, line.from + 512))
  let kind: EditorFocusKind = props.mode === 'markdown' ? 'markdown' : 'text'
  if (props.mode === 'markdown') {
    // 复用增量语法树，仅沿当前位置的祖先链向上读取；不强制解析大文档。
    for (let node = syntaxTree(view.state).resolveInner(position, 1); node; node = node.parent!) {
      if (node.name === 'FencedCode' || node.name === 'CodeBlock') { kind = 'code'; break }
      if (node.name === 'Table') { kind = 'table'; break }
      if (node.name === 'HorizontalRule') { kind = 'separator'; break }
      if (node.name === 'Image') {
        kind = 'image'
        text = view.state.doc.sliceString(node.from, Math.min(node.to, node.from + 512)).match(/^!\[([^\]]*)\]/)?.[1] || ''
        break
      }
    }
  }
  dispatchEditorFocus({ relativePath: props.relativeFilePath, label: getEditorFocusLabel(text, kind), sourceLine: line.number })
}

const handleEditorFocusClick = (event: MouseEvent) => {
  if (!editorFocusActive || !editor || !(event.target instanceof Node) || !editor.contentDOM.contains(event.target)) return
  const position = editor.posAtCoords({ x: event.clientX, y: event.clientY }) ?? editor.state.selection.main.head
  publishEditorFocus(editor, position, true)
}

// Compartments for dynamic reconfiguration without destroying editor
const themeCompartment = new Compartment()
const langCompartment = new Compartment()
const lineWrapCompartment = new Compartment()
const customStyleCompartment = new Compartment()

const getThemeExtension = () => [];
const sourceLanguage = () => props.mode === 'plaintext' ? getSourceLanguage(props.filePath) : undefined;
const sourceHighlight = syntaxHighlighting(HighlightStyle.define([
  { tag: [tags.keyword, tags.standard(tags.variableName), tags.operator, tags.tagName], color: 'var(--looma-code-keyword)' },
  { tag: [tags.string, tags.special(tags.string), tags.quote, tags.regexp], color: 'var(--looma-code-string)' },
  { tag: [tags.labelName, tags.variableName, tags.definition(tags.variableName), tags.function(tags.variableName), tags.attributeName, tags.propertyName, tags.typeName, tags.className], color: 'var(--looma-code-title)' },
  { tag: [tags.number, tags.atom, tags.bool, tags.null, tags.escape], color: 'var(--looma-code-number)' },
  { tag: [tags.comment, tags.meta], color: 'var(--looma-code-comment)' },
]))
const markdownSupport = markdown()
const getLangExtension = () => props.mode === 'markdown' ? markdownSupport : [];
let languageRequest = 0
const loadSourceLanguage = (view: EditorView) => {
  const request = ++languageRequest
  const language = sourceLanguage()
  if (!language) return
  const isCurrent = () => editor === view && request === languageRequest
  void language.load().then(support => {
    if (isCurrent()) view.dispatch({ effects: langCompartment.reconfigure([support, sourceHighlight]) })
  }).catch(error => {
    // Editing and saving remain available if a language chunk fails to load.
    if (isCurrent()) console.warn('无法加载语法高亮', language.name, error)
  })
}
const normalizeScriptContent = (content: string) => content.replace(/\r\n?/g, '\n')
const getSaveContent = (state: EditorState) => {
  const content = state.doc.toString()
  if (!sourceLanguage()) return content
  const original = props.initialContent
  if (content === normalizeScriptContent(original)) return original
  const separator = original.match(/\r\n|\r|\n/)?.[0] ?? '\n'
  return separator === '\n' ? content : content.replace(/\n/g, separator)
}
const getLineWrapExtension = () => props.wordWrap ? [EditorView.lineWrapping] : [];
const editorContentAttributes = EditorView.contentAttributes.of({
  spellcheck: 'false',
  autocorrect: 'off',
  autocapitalize: 'off',
})
const BASE_BOTTOM_SPACER = '22vh'
const SVG_NS = 'http://www.w3.org/2000/svg'
const createFoldPlaceholder = (_view: EditorView, onclick: (event: Event) => void) => {
  const element = document.createElement('span')
  element.className = 'cm-foldPlaceholder'
  element.title = 'unfold'
  element.setAttribute('aria-label', 'folded code')
  element.onclick = onclick

  const svg = document.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('xmlns', SVG_NS)
  svg.setAttribute('width', '16')
  svg.setAttribute('height', '16')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '2')
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round')
  svg.setAttribute('aria-hidden', 'true')

  for (const d of ['M12 12h.01', 'M16 12h.01', 'm17 7 5 5-5 5', 'm7 7-5 5 5 5', 'M8 12h.01']) {
    const path = document.createElementNS(SVG_NS, 'path')
    path.setAttribute('d', d)
    svg.appendChild(path)
  }

  element.appendChild(svg)
  return element
}
const getCustomStyleExtension = () => {
  return EditorView.theme({
    '&': { height: '100%', fontSize: `${props.fontSize}px`, backgroundColor: 'var(--surface)', color: 'var(--text-main)' },
    '.cm-scroller': {
      overflow: 'auto',
      fontFamily: 'var(--font-code)',
      fontVariantLigatures: 'none',
      scrollbarWidth: 'thin',
      scrollbarColor: 'transparent transparent',
      backgroundColor: 'var(--surface)',
    },
    '.cm-scroller::-webkit-scrollbar': { width: '8px', height: '8px' },
    '.cm-scroller::-webkit-scrollbar-track': { background: 'transparent' },
    '.cm-scroller::-webkit-scrollbar-thumb': {
      backgroundColor: 'transparent',
      borderRadius: '4px',
    },
    '&:hover .cm-scroller, &.cm-focused .cm-scroller': {
      scrollbarColor: 'var(--scrollbar-thumb) transparent',
    },
    '&:hover .cm-scroller::-webkit-scrollbar-thumb, &.cm-focused .cm-scroller::-webkit-scrollbar-thumb': {
      backgroundColor: 'var(--scrollbar-thumb)',
    },
    '.cm-scroller::-webkit-scrollbar-thumb:hover': {
      backgroundColor: 'var(--scrollbar-thumb-hover)',
    },
    '.cm-content': {
      padding: `10px 0 ${BASE_BOTTOM_SPACER} 0`,
      whiteSpace: props.wordWrap ? 'pre-wrap' : 'pre'
    },
    '.cm-activeLine': {
      backgroundColor: 'var(--editor-active-line-bg)',
    },
    '.cm-gutters': {
      backgroundColor: 'transparent',
      color: 'var(--text-subtle)',
      border: 'none',
      minWidth: '44px',
    },
    '.cm-lineNumbers .cm-gutterElement': {
      padding: '0 10px 0 8px',
      fontSize: `${props.fontSize - 1}px`,
      fontFamily: 'var(--font-code)',
    },
    '.cm-activeLineGutter': {
      color: 'var(--text-main)',
      fontWeight: '600',
      backgroundColor: 'transparent',
    },
    '&.cm-focused .cm-activeLineGutter, .cm-gutters .cm-lineNumbers .cm-gutterElement.cm-activeLineGutter, .cm-gutters .cm-gutterElement.cm-activeLineGutter': {
      backgroundColor: 'transparent',
    },
    '.cm-foldGutter': {
      width: '16px',
    },
    '.cm-foldGutter .cm-gutterElement': {
      opacity: 0,
      pointerEvents: 'none',
      transition: 'opacity .12s ease',
      color: 'var(--text-subtle)',
      fontSize: '12px',
      cursor: 'pointer',
    },
    '& .cm-gutters:hover .cm-foldGutter .cm-gutterElement, .cm-foldGutter .cm-gutterElement:has(span[title="Unfold line"])': {
      opacity: 1,
      pointerEvents: 'auto',
    },
    '.cm-foldPlaceholder': {
      display: 'inline-flex',
      alignItems: 'center',
      justifyContent: 'center',
      verticalAlign: 'middle',
      width: '18px',
      height: '18px',
      margin: '0 2px',
      padding: '0',
      backgroundColor: 'var(--panel-soft)',
      border: '1px solid var(--border-soft)',
      color: 'var(--text-muted)',
      borderRadius: '4px',
      cursor: 'pointer',
    },
    '.cm-foldPlaceholder svg': {
      display: 'block',
      flexShrink: 0,
    },
  })
}

const CURSOR_BOTTOM_THRESHOLD_PX = 120
const ensureCursorComfort = (view: EditorView) => {
  if (!view.hasFocus) return

  const cursorPos = view.state.selection.main.head
  const scrollerRect = view.scrollDOM.getBoundingClientRect()

  let cursorRect = view.coordsAtPos(cursorPos)
  if (!cursorRect && cursorPos > 0) {
    cursorRect = view.coordsAtPos(cursorPos - 1)
  }
  if (!cursorRect) return

  const distanceToBottom = scrollerRect.bottom - cursorRect.bottom
  if (distanceToBottom < CURSOR_BOTTOM_THRESHOLD_PX) {
    const delta = CURSOR_BOTTOM_THRESHOLD_PX - distanceToBottom
    view.scrollDOM.scrollTop += Math.ceil(delta)
  }
}

const importDroppedImages = async (event: DragEvent, insertAt: number) => {
  event.preventDefault()
  dropErrorMessage.value = ''
  dropTechnicalDetail.value = ''
  const workspaceId = isExternalDocument ? null : workspaceStore.activeWorkspaceId
  if (!editor || !workspaceId || !props.relativeFilePath) return

  const sourcePaths = getDroppedFilePaths(event.dataTransfer?.files)
  if (sourcePaths.length === 0) {
    dropErrorMessage.value = '无法读取拖入图片，请从系统文件资源管理器重新拖入。'
    dropTechnicalDetail.value = 'Electron did not expose native paths for the dropped File objects.'
    return
  }
  const unsupported = sourcePaths.filter(path => !isSupportedDroppedImagePath(path))
  if (unsupported.length > 0) {
    dropErrorMessage.value = '这里只能拖入 PNG、JPG、GIF、WebP 或 SVG 图片。'
    dropTechnicalDetail.value = `Unsupported paths: ${unsupported.join(', ')}`
    return
  }

  await importImageBatch({
    sourcePaths,
    importImage: sourcePath => window.electronAPI.fs.importImage(workspaceId, props.relativeFilePath, sourcePath),
    setBusy: (busy, message) => workspaceStore.setBusy(busy, message),
    insertImages: imported => {
      if (!editor) return
      const markdownImages = imported.map(image => formatMarkdownImage({
        alt: image.fileName,
        src: image.relativePath,
      })).join('\n\n')
      const safePosition = Math.min(Math.max(insertAt, 0), editor.state.doc.length)
      editor.dispatch({
        changes: { from: safePosition, insert: markdownImages },
        selection: { anchor: safePosition + markdownImages.length },
      })
      editor.focus()
    },
    reportError: (message, detail) => {
      dropErrorMessage.value = message
      dropTechnicalDetail.value = detail
    },
  })
}

const clearDropError = () => {
  dropErrorMessage.value = ''
  dropTechnicalDetail.value = ''
}

const createEditor = () => {
  if (!editorContainer.value) return;

  const updateListener = EditorView.updateListener.of((update) => {
    if ((update.docChanged || update.selectionSet) && update.view.hasFocus) {
      ensureCursorComfort(update.view);
      publishEditorFocus(update.view)
    }

    if (update.docChanged) {
      if (applyingExternalUpdate) return;
      const content = getSaveContent(update.state);
      const transaction = props.sharedHistory ? update.transactions.find(item => item.docChanged) : undefined;
      emit('change', content, transaction && {
        userEvent: transaction.annotation(Transaction.userEvent),
        time: transaction.annotation(Transaction.time),
      });
      
      // Auto-save logic: after 1s of stopping input
      if (saveTimeout) clearTimeout(saveTimeout);
      saveTimeout = setTimeout(() => {
        saveTimeout = null;
        emit('save', content);
      }, 1000);
    }
  });

  const domEventHandlers = EditorView.domEventHandlers({
    blur: () => {
      if (!editor) return;
      if (saveTimeout) {
        clearTimeout(saveTimeout);
        saveTimeout = null;
      }
      const content = getSaveContent(editor.state);
      emit('save', content);
    },
    dragover: (event) => {
      if (!event.dataTransfer?.types.includes('Files')) return false
      event.preventDefault()
      event.dataTransfer.dropEffect = sourceLanguage() ? 'none' : 'copy'
      return true
    },
    drop: (event, view) => {
      if (!event.dataTransfer?.types.includes('Files')) return false
      if (sourceLanguage()) {
        event.preventDefault()
        return true
      }
      const insertAt = view.posAtCoords({ x: event.clientX, y: event.clientY }) ?? view.state.selection.main.head
      void importDroppedImages(event, insertAt)
      return true
    },
  });

  const state = EditorState.create({
    doc: props.initialContent,
    extensions: [
      basicSetup,
      props.sharedHistory ? EditorState.transactionExtender.of(() => ({
        annotations: Transaction.addToHistory.of(false),
      })) : [],
      EditorView.scrollMargins.of((view) => ({
        bottom: getWritingBottomMargin(view.scrollDOM, view.contentDOM),
      })),
      codeFolding({ placeholderDOM: createFoldPlaceholder }),
      keymap.of([indentWithTab]),
      indentUnit.of(EDITOR_INDENT),
      langCompartment.of(getLangExtension()),
      themeCompartment.of(getThemeExtension()),
      lineWrapCompartment.of(getLineWrapExtension()),
      customStyleCompartment.of(getCustomStyleExtension()),
      editorContentAttributes,
      updateListener,
      domEventHandlers,
    ],
  });

  editor = new EditorView({
    state,
    parent: editorContainer.value,
  });
  editor.scrollDOM.addEventListener('scroll', handleEditorScroll, { passive: true })
  editor.dom.addEventListener('click', handleEditorFocusClick, true)
};

const getEditorScrollState = (): ScrollSyncState => {
  if (!editor) return { ratio: 0 }
  const rect = editor.scrollDOM.getBoundingClientRect()
  const sourceOffset = editor.posAtCoords({ x: rect.left + 52, y: rect.top + 4 }) ?? editor.state.selection.main.head
  const viewportHeight = rect.top + 4 - editor.documentTop
  const sourceLineBlock = editor.lineBlockAtHeight(viewportHeight)
  const sourceLineInfo = editor.state.doc.lineAt(sourceLineBlock.from)
  const sourceLineProgress = sourceLineBlock.height > 0
    ? Math.min(Math.max((viewportHeight - sourceLineBlock.top) / sourceLineBlock.height, 0), 1)
    : 0
  return {
    ratio: getScrollRatio(editor.scrollDOM),
    sourceLine: sourceLineInfo.number + sourceLineProgress,
    sourceOffset,
    sourceLineText: lineTextAtOffset(editor.state.doc.toString(), sourceOffset),
  }
}

const emitEditorScrollState = () => {
  scrollSyncFrame = null
  emit('scroll-sync', getEditorScrollState())
}

const handleEditorScroll = () => {
  if (scrollSyncFrame !== null) return
  scrollSyncFrame = requestAnimationFrame(emitEditorScrollState)
}

const scrollToSourceOffset = (sourceOffset: number) => {
  if (!editor) return false
  const docLength = editor.state.doc.length
  const safeOffset = Math.min(Math.max(Math.round(sourceOffset), 0), docLength)
  editor.dispatch({
    effects: EditorView.scrollIntoView(safeOffset, { y: 'start' }),
  })
  return true
}

const scrollToSourceLine = (sourceLine: number) => {
  if (!editor || !Number.isFinite(sourceLine)) return false
  const lineNumber = Math.min(Math.max(Math.floor(sourceLine), 1), editor.state.doc.lines)
  const fraction = Math.min(Math.max(sourceLine - Math.floor(sourceLine), 0), 1)
  const alignSourceLine = () => {
    if (!editor) return
    const line = editor.state.doc.line(lineNumber)
    const block = editor.lineBlockAt(line.from)
    const rect = editor.scrollDOM.getBoundingClientRect()
    const viewportHeight = rect.top + 4 - editor.documentTop
    const targetHeight = block.top + block.height * fraction
    editor.scrollDOM.scrollTop += targetHeight - viewportHeight
  }
  alignSourceLine()
  if (scrollApplyFrame !== null) cancelAnimationFrame(scrollApplyFrame)
  scrollApplyFrame = requestAnimationFrame(() => {
    scrollApplyFrame = null
    alignSourceLine()
  })
  return true
}

const scrollToSourceLineText = (sourceLineText: string) => {
  if (!editor) return false
  const content = editor.state.doc.toString()
  const lines = content.split('\n')
  const index = findBestTextAnchor(lines, sourceLineText)
  if (index < 0) return false
  const line = editor.state.doc.line(index + 1)
  return scrollToSourceOffset(line.from)
}

const applyEditorScrollState = (state: ScrollSyncState) => {
  if (!editor) return
  if (typeof state.sourceLine === 'number' && scrollToSourceLine(state.sourceLine)) return
  if (typeof state.sourceOffset === 'number' && scrollToSourceOffset(state.sourceOffset)) return
  if (state.sourceLineText && scrollToSourceLineText(state.sourceLineText)) return
  setScrollRatio(editor.scrollDOM, state.ratio)
}

onMounted(() => {
  createEditor();
  if (editor) loadSourceLanguage(editor)
});

onUnmounted(() => {
  editorFocusActive = false
  if (editor) {
    editor.dom.removeEventListener('click', handleEditorFocusClick, true)
    editor.scrollDOM.removeEventListener('scroll', handleEditorScroll)
    editor.destroy();
    editor = null
  }
  if (scrollSyncFrame !== null) cancelAnimationFrame(scrollSyncFrame)
  if (scrollApplyFrame !== null) cancelAnimationFrame(scrollApplyFrame)
  if (saveTimeout) clearTimeout(saveTimeout);
});

watch(
  () => [props.filePath, props.initialContent] as const,
  ([, nextContent]) => {
    if (!editor) return;
    const current = editor.state.doc.toString();
    const changes = getExternalTextChange(current, sourceLanguage() ? normalizeScriptContent(nextContent) : nextContent);
    if (!changes) return;
    if (saveTimeout) {
      clearTimeout(saveTimeout);
      saveTimeout = null;
    }
    applyingExternalUpdate = true;
    editor.dispatch({
      changes,
    });
    applyingExternalUpdate = false;
  },
);

watch(() => [props.mode, props.filePath], () => {
  if (!editor) return
  editor.dispatch({ effects: langCompartment.reconfigure(getLangExtension()) })
  loadSourceLanguage(editor)
})

// Reconfigure appearance without resetting the loaded language.
watch(
  () => [workspaceStore.resolvedTheme, props.fontSize, props.wordWrap],
  () => {
    if (editor) {
      editor.dispatch({
        effects: [
          themeCompartment.reconfigure(getThemeExtension()),
          lineWrapCompartment.reconfigure(getLineWrapExtension()),
          customStyleCompartment.reconfigure(getCustomStyleExtension())
        ]
      })
    }
  }
);

defineExpose({
  getSnapshot() {
    if (!editor) return null;
    return {
      anchor: editor.state.selection.main.anchor,
      head: editor.state.selection.main.head,
      scrollTop: editor.scrollDOM.scrollTop
    }
  },
  getScrollState() {
    return getEditorScrollState()
  },
  applyScrollState(state: ScrollSyncState) {
    applyEditorScrollState(state)
  },
  applySnapshot(
    snap: { anchor: number, head: number, scrollTop: number },
    options: { focus?: boolean } = {},
  ) {
    if (!editor || !snap) return;
    
    const docLength = editor.state.doc.length;
    const safeAnchor = Math.min(snap.anchor, docLength);
    const safeHead = Math.min(snap.head, docLength);

    editor.dispatch({
      selection: { anchor: safeAnchor, head: safeHead }
    });

    requestAnimationFrame(() => {
      if (editor) {
        if (options.focus) editor.focus();
        editor.scrollDOM.scrollTop = snap.scrollTop;
      }
    });
  },
  scrollToLine(line: number) {
    if (!editor) return;
    const safeLine = Math.min(Math.max(Math.round(line || 1), 1), editor.state.doc.lines);
    const lineInfo = editor.state.doc.line(safeLine);
    editor.dispatch({
      selection: { anchor: lineInfo.from },
      effects: EditorView.scrollIntoView(lineInfo.from, { y: 'start' }),
    });
    editor.focus();
  }
});
</script>

<template>
  <div class="relative h-full w-full bg-surface border-r border-border-soft flex flex-col">
    <div ref="editorContainer" class="flex-1 overflow-hidden h-full" @contextmenu="quoteMenu?.open($event)"></div>
    <SourceSelectionQuoteMenu v-if="workspaceId" ref="quoteMenu" :workspace-id="workspaceId" :relative-file-path="relativeFilePath" :get-view="getEditor" />
    <EditorDropAlert
      :open="Boolean(dropErrorMessage)"
      :message="dropErrorMessage"
      :detail="dropTechnicalDetail"
      @close="clearDropError"
    />
  </div>
</template>

<style>
.cm-editor {
  height: 100%;
}
.cm-scroller {
  line-height: 1.6;
}
</style>
