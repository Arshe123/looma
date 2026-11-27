<script setup lang="ts">
import { onMounted, onUnmounted, watch } from 'vue';
import { useExternalDocumentsStore } from '@/renderer/stores/externalDocuments';
import { useWorkspaceStore } from '@/renderer/stores/workspace';

import ThemeSwitcher from '@/renderer/components/ThemeSwitcher.vue';
import BreadcrumbNavigation from '@/renderer/components/BreadcrumbNavigation.vue';
import { useSettingsStore } from '@/renderer/stores/settings';
import { watchFontPreset } from '@/renderer/utils/font-preset';
import { useOllamaStore } from '@/renderer/stores/ollama';
import { useDownloadsStore } from '@/renderer/stores/downloads';
import TopBar from '@/renderer/components/TopBar.vue';
import InputDialog from '@/renderer/components/InputDialog.vue';
import ConfirmationDialog from '@/renderer/components/ConfirmationDialog.vue';
import WorkspaceSidebars from '@/renderer/components/WorkspaceSidebars.vue';
import MainContent from '@/renderer/components/MainContent.vue';
import CommandPalette from '@/renderer/components/CommandPalette.vue';
import AppMessages from '@/renderer/components/AppMessages.vue';
import { matchesAppShortcut } from '@/shared/utils/app-shortcuts';

const workspaceStore = useWorkspaceStore();
const externalDocuments = useExternalDocumentsStore();
const editorOnly = new URLSearchParams(window.location.search).get('editorOnly') === '1';
let initialized = false;
let cleanupExternalOpen: (() => void) | undefined;
let cleanupHandoff: (() => void) | undefined;
const reportOpenDocuments = () => {
  if (!initialized || workspaceStore.isWorkspaceTransitioning) return;
  void window.electronAPI.externalDocuments.ready(workspaceStore.activeWorkspaceId, workspaceStore.tabs.flatMap(tab => tab.kind === 'file' ? [tab.relativePath] : [])).catch(console.error);
};
watch(() => [workspaceStore.activeWorkspaceId, workspaceStore.tabs, workspaceStore.isWorkspaceTransitioning], reportOpenDocuments, { deep: true });
const settingsStore = useSettingsStore();
watchFontPreset(() => settingsStore.fontPreset)
const ollamaStore = useOllamaStore();
const downloadsStore = useDownloadsStore();
const platform = window.electronAPI.platform

let keyHandler: ((e: KeyboardEvent) => void) | null = null
let cleanupAppCommand: null | (() => void) = null

onMounted(async () => {
  cleanupHandoff = window.electronAPI.externalDocuments.onHandoff(async request => {
    const api = window.electronAPI.externalDocuments;
    if (externalDocuments.transferring || workspaceStore.isWorkspaceTransitioning || workspaceStore.activeWorkspaceId !== request.workspaceId) {
      await api.claim(request.token, '目标工作空间正在切换，请重试');
      return;
    }
    externalDocuments.transferring = true;
    try {
      if (request.relativePath) {
        const rel = request.relativePath;
        const existing = workspaceStore.openedTextFileContents[rel];
        if (existing?.isLoading || existing?.isLoadingMore || existing?.isSaving || workspaceStore.isFileDirty(rel)) throw new Error('目标标签正在编辑或加载，请完成后重试');
        const result = await window.electronAPI.file.readMarkdown(request.document.filePath);
        if (!result.success || typeof result.data !== 'string') throw new Error(result.error || '无法读取目标文件');
        const recovery = await window.electronAPI.draftRecovery.get(request.workspaceId, rel, result.data);
        if (!recovery.success || (recovery.data && recovery.data.status !== 'none')) throw new Error('目标文件有待恢复的草稿，请先处理后重试');
        await workspaceStore.adoptExternalDocument(rel, request.document, result.data, async () => {
          if (!await api.claim(request.token)) throw new Error('文件交接已取消');
        });
      } else {
        const doc = await api.claim(request.token);
        if (doc) workspaceStore.openExternalDocument(doc);
      }
    } catch (error) {
      await api.claim(request.token, String(error)).catch(() => {});
      workspaceStore.setError(String(error));
    } finally { externalDocuments.transferring = false; }
  });
  cleanupExternalOpen = window.electronAPI.externalDocuments.onOpen(request => {
    if (request.kind === 'external') workspaceStore.openExternalDocument(request.document);
    else workspaceStore.openFileTab(request.relativePath);
  });
  if (editorOnly) {
    workspaceStore.applyTheme();
    await workspaceStore.refreshWorkspaces();
  }
  else await workspaceStore.init();
  initialized = true;
  reportOpenDocuments();
  settingsStore.load();
  ollamaStore.attachDownloadProgress();
  ollamaStore.attachPullModelProgress();


  keyHandler = (e: KeyboardEvent) => {
    if (externalDocuments.transferring) return
    if (workspaceStore.inputDialogOpen || workspaceStore.confirmationDialogOpen) return
    if (matchesAppShortcut(e, settingsStore.appShortcuts.openWorkspace, platform)) {
      e.preventDefault()
      workspaceStore.openWorkspaceInNewWindowFlow()
      return
    }
    if (matchesAppShortcut(e, settingsStore.appShortcuts.newWorkspace, platform)) {
      e.preventDefault()
      workspaceStore.newWorkspaceInNewWindowFlow()
      return
    }
    if (matchesAppShortcut(e, settingsStore.appShortcuts.commandPalette, platform)) {
      e.preventDefault()
      if (workspaceStore.commandPaletteOpen) workspaceStore.closeCommandPalette()
      else workspaceStore.openCommandPalette()
      return
    }
  }

  window.addEventListener('keydown', keyHandler)

  cleanupAppCommand = (window as any).electronAPI?.app?.onCommand?.((cmd: { id: string }) => {
    if (cmd.id === 'workspace.switch') workspaceStore.openWorkspaceInNewWindowFlow()
    if (cmd.id === 'workspace.new') workspaceStore.newWorkspaceInNewWindowFlow()
  }) ?? null
});

onUnmounted(() => {
  settingsStore.stopSync();
  cleanupHandoff?.();
  cleanupExternalOpen?.();

  if (keyHandler) window.removeEventListener('keydown', keyHandler)
  keyHandler = null
  cleanupAppCommand?.()
  cleanupAppCommand = null
  ollamaStore.dispose()
  downloadsStore.dispose()
})
</script>

<template>
  <div spellcheck="false" autocorrect="off" autocapitalize="off">
    <div :inert="externalDocuments.transferring || undefined" class="h-screen w-screen flex flex-col overflow-hidden bg-bg text-text-main antialiased font-sans select-none">
      <TopBar />
      <WorkspaceSidebars :editor-only="editorOnly">
        <MainContent />
      </WorkspaceSidebars>
      <footer class="h-9 shrink-0 flex items-center gap-3 px-3">
        <template v-if="!externalDocuments.activeId && !editorOnly"><BreadcrumbNavigation /></template>
        <span v-else class="flex-1 text-xs text-text-muted truncate">{{ externalDocuments.documents.find(doc => doc.id === externalDocuments.activeId)?.filePath || '外部文件编辑器' }}</span>
        <div class="shrink-0"><ThemeSwitcher /></div>
      </footer>
    </div>
    <InputDialog />
    <ConfirmationDialog />
    <CommandPalette />
    <AppMessages />
    <div v-if="externalDocuments.transferring" role="status" class="fixed inset-0 z-[100] flex items-center justify-center bg-panel/70 text-text-main">正在交接当前文件…</div>
  </div>
</template>
