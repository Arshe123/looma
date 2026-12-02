import { beforeEach, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useWorkspaceStore } from '../workspace'
import { buildWorkspaceMetaPayload } from '../workspace-meta-utils'
import { createFileTab, getTabTitle } from '../workspace-tab-utils'

beforeEach(() => { setActivePinia(createPinia()) })

it('reuses one read-only tab for detached reference snapshots and clears it on close', async () => {
  const store = useWorkspaceStore()
  store.activeWorkspaceId = 'fixture'
  vi.spyOn(store, 'saveWorkspaceMeta').mockResolvedValue(undefined)
  const input = { kind: 'text' as const, text: '第一次引用' }
  store.openAgentReferencePreview(input, false)
  input.text = '不可替换已捕获的内容'
  expect(store.activeAgentReferencePreview?.reference.text).toBe('第一次引用')

  store.openAgentReferencePreview({ kind: 'file', path: 'folder/a.md', text: '发送时的快照', preview: true }, true)
  expect(store.tabs.map(getTabTitle)).toEqual(['引用预览'])
  expect(store.activeTabId).toBe('system:agent-reference-preview')
  expect(store.isTabDirty(store.activeTabId)).toBe(false)
  expect(store.activeAgentReferencePreview).toMatchObject({ workspaceId: 'fixture', sent: true, reference: { text: '发送时的快照' } })
  await store.closeTab(store.activeTabId)
  expect(store.activeAgentReferencePreview).toBeNull()
  expect(store.tabs).toEqual([])
})

it('does not persist the temporary tab or its active identity', () => {
  const store = useWorkspaceStore()
  store.activeWorkspaceId = 'fixture'
  vi.spyOn(store, 'saveWorkspaceMeta').mockResolvedValue(undefined)
  store.tabs = [createFileTab('ordinary.md')]
  store.openAgentReferencePreview({ kind: 'text', text: '仅存在内存' }, false)
  const { meta } = buildWorkspaceMetaPayload({
    expandedDirs: [], selectedPaths: [], noteOrder: {}, activeFileRelativePath: '',
    tabs: store.tabs, activeTabId: store.activeTabId, fileSessions: {}, outlineExpandedHeadingIds: {},
  })
  expect(meta.tabs).toEqual([createFileTab('ordinary.md')])
  expect(meta.activeTabId).toBeUndefined()
})
