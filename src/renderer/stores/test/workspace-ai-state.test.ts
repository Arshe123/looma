import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useWorkspaceStore } from '../workspace'
import { useAiAssistantStore } from '../ai-assistant'

const installElectronApiStub = () => {
  (globalThis as any).window = globalThis.window || globalThis
  ;(globalThis as any).window.electronAPI = {
    workspaceAi: {
      get: vi.fn(),
      set: vi.fn().mockResolvedValue({ success: true }),
    },
    rag: {
      askStream: {
        start: vi.fn().mockResolvedValue({ success: true }),
        cancel: vi.fn().mockResolvedValue({ success: true }),
        onEvent: vi.fn(() => vi.fn()),
      },
      indexStream: {
        start: vi.fn().mockResolvedValue({ success: true }),
        cancel: vi.fn().mockResolvedValue({ success: true }),
        onEvent: vi.fn(() => vi.fn()),
      },
      summarizeConversation: vi.fn().mockResolvedValue({ success: true, data: { answer: '摘要' } }),
    },
    agent: {
      runStream: {
        start: vi.fn().mockResolvedValue({ success: true }),
        cancel: vi.fn().mockResolvedValue({ success: true }),
        onEvent: vi.fn(() => vi.fn()),
      },
    },
  }
}

describe('workspace ai assistant temporary conversation state', () => {
  it('persists only the edited draft immediately without serializing messages', () => {
    setActivePinia(createPinia())
    installElectronApiStub()
    const store = useWorkspaceStore()
    store.activeWorkspaceId = 'ws'
    const setDraft = vi.fn().mockResolvedValue({ success: true })
    ;(window.electronAPI.workspaceAi as any).setDraft = setDraft
    const conversation = store.ensureActiveAiAssistantConversation()
    Object.defineProperty(conversation.messages, 'toJSON', { value: () => { throw new Error('history serialized') } })
    store.setAiAssistantDraft('typing')
    expect(setDraft).toHaveBeenCalledWith('ws', conversation.id, 'typing')
    expect(window.electronAPI.workspaceAi.set).not.toHaveBeenCalled()
  })
  beforeEach(() => {
    setActivePinia(createPinia())
    installElectronApiStub()
  })

  it('does not create persisted conversations when starting temporary chats repeatedly', () => {
    const store = useWorkspaceStore()
    const originalCount = store.aiAssistant.conversations.length

    store.startTemporaryAiAssistantConversation()
    store.startTemporaryAiAssistantConversation()
    store.startTemporaryAiAssistantConversation()

    expect(store.aiAssistant.isTemporaryConversation).toBe(true)
    expect(store.aiAssistant.activeConversationId).toBeNull()
    expect(store.aiAssistant.conversations).toHaveLength(originalCount)
  })

  it('stores drafts in temporary state without touching existing conversation drafts', () => {
    const store = useWorkspaceStore()
    const existingId = store.aiAssistant.conversations[0].id

    store.startTemporaryAiAssistantConversation()
    store.setAiAssistantDraft('临时问题')

    expect(store.aiAssistant.temporaryDraft).toBe('临时问题')
    expect(store.aiAssistant.activeConversationId).toBeNull()
    expect(store.aiAssistant.conversations[0].id).toBe(existingId)
    expect(store.aiAssistant.conversations[0].draft).toBe('')
  })

  it('does not refresh conversation history time when editing a draft', () => {
    const store = useWorkspaceStore()
    const conversation = store.aiAssistant.conversations[0]
    conversation.updatedAt = 1_234

    store.setAiAssistantDraft('尚未发送的问题')

    expect(conversation.draft).toBe('尚未发送的问题')
    expect(conversation.updatedAt).toBe(1_234)
  })

  it('applies conversation flags only to the requested conversation and persists each action once', () => {
    const store = useWorkspaceStore()
    store.activeWorkspaceId = 'workspace-1'
    const first = store.aiAssistant.conversations[0]
    store.startTemporaryAiAssistantConversation()
    const secondId = store.ensureAiAssistantConversationForRequest()
    const second = store.aiAssistant.conversations.find(item => item.id === secondId)!
    const persist = window.electronAPI.workspaceAi.set as any
    persist.mockClear()

    store.togglePinAiAssistantConversation(secondId)
    expect(second.pinned).toBe(true)
    expect(first.pinned).toBeFalsy()
    expect(persist).toHaveBeenCalledTimes(1)

    store.toggleFavoriteAiAssistantConversation(secondId, ' 项目 ')
    expect(second.favoriteCategory).toBe('项目')
    expect(first.favorite).toBeFalsy()
    expect(persist).toHaveBeenCalledTimes(2)

    store.toggleArchiveAiAssistantConversation(secondId)
    expect(second.archived).toBe(true)
    expect(first.archived).toBeFalsy()
    expect(persist).toHaveBeenCalledTimes(3)
  })

  it('persists the restore time as the new activity time when manually unarchiving', () => {
    const store = useWorkspaceStore()
    store.activeWorkspaceId = 'workspace-1'
    const conversation = store.aiAssistant.conversations[0]
    Object.assign(conversation, { archived: true, archivedAt: 2, updatedAt: 1 })
    const now = Date.UTC(2026, 10, 24, 12)
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    try {
      store.toggleArchiveAiAssistantConversation(conversation.id)
      expect(window.electronAPI.workspaceAi.set).toHaveBeenLastCalledWith('workspace-1', expect.objectContaining({
        conversations: [expect.objectContaining({ id: conversation.id, archived: false, updatedAt: now })],
      }))
      expect(conversation.archivedAt).toBeUndefined()
    } finally { clock.mockRestore() }
  })

  it('materializes a real conversation only when the first message is appended', () => {
    const store = useWorkspaceStore()
    const originalCount = store.aiAssistant.conversations.length

    store.startTemporaryAiAssistantConversation()
    store.setAiAssistantDraft('第一条问题')
    const messageId = store.appendAiAssistantMessage('user', '第一条问题')

    expect(messageId).toBeTypeOf('number')
    expect(store.aiAssistant.isTemporaryConversation).toBe(false)
    expect(store.aiAssistant.activeConversationId).toBe(store.aiAssistant.conversations[0].id)
    expect(store.aiAssistant.conversations).toHaveLength(originalCount + 1)
    expect(store.aiAssistant.conversations[0].title).toBe('第一条问题')
    expect(store.aiAssistant.conversations[0].messages[0]).toMatchObject({ role: 'user', text: '第一条问题' })
  })

  it('restores bounded snapshots and replays legacy plain turns', async () => {
    const store = useWorkspaceStore()
    const snapshot = { kind: 'text', text: ' 原文\n' }
    const messages = [
      { id: 2, role: 'user', text: '原问题', createdAt: 2, references: [null, ...Array(6).fill(snapshot)] },
      { id: 3, role: 'assistant', text: '原回答', createdAt: 3, references: [snapshot] },
      { id: 4, role: 'user', text: '以前的问题', createdAt: 4 },
    ]
    store.activeWorkspaceId = 'workspace-1'
    vi.mocked(window.electronAPI.workspaceAi.get).mockResolvedValue({ success: true, data: {
      activeConversationId: 'restored', conversations: [{ id: 'restored', title: '原问题', createdAt: 2, updatedAt: 4, draft: '', messages }],
    } } as any)
    await store.loadAiAssistantState('workspace-1')
    const restored = store.getAiAssistantConversationById('restored')!.messages
    expect(restored[0].references).toEqual(Array(5).fill(snapshot))
    expect(restored[1].references).toBeUndefined()
    const history = await useAiAssistantStore().buildConversationHistoryForRequest('restored', '继续')
    expect(history[0].content).toContain(JSON.stringify(snapshot))
    expect(history[2]).toEqual({ role: 'user', content: '以前的问题' })
  })

  it('updates the original Agent conversation when an event arrives after switching conversations', () => {
    const workspaceStore = useWorkspaceStore()
    const aiAssistStore = useAiAssistantStore()

    workspaceStore.startTemporaryAiAssistantConversation()
    const conversationAId = workspaceStore.ensureAiAssistantConversationForRequest()
    const assistantMessageId = workspaceStore.appendAiAssistantMessageToConversation(
      conversationAId,
      'assistant',
      '',
    )
    expect(assistantMessageId).toBeTypeOf('number')

    aiAssistStore.agentRunsByConversationId[conversationAId] = {
      requestId: 'req-a',
      runId: 'run-a',
      workspaceId: 'workspace-1',
      conversationId: conversationAId,
      assistantMessageId: assistantMessageId!,
      assistantText: '',
      status: 'streaming',
      startedAt: Date.now(),
      approvalResolutionInFlight: {},
    }
    aiAssistStore.agentRequestIdToConversationId['req-a'] = conversationAId

    workspaceStore.startTemporaryAiAssistantConversation()
    const conversationBId = workspaceStore.ensureAiAssistantConversationForRequest()

    aiAssistStore.handleAgentStreamEvent({
      requestId: 'req-a',
      type: 'delta',
      runId: 'run-a',
      text: 'A 会话回答',
      content: 'A 会话回答',
    })

    const aMessage = workspaceStore
      .getAiAssistantConversationById(conversationAId)!
      .messages.find((item) => item.id === assistantMessageId)
    const bConversation = workspaceStore.getAiAssistantConversationById(conversationBId)!

    expect(aMessage?.text).toBe('A 会话回答')
    expect(bConversation.messages.some((item) => item.text.includes('A 会话回答'))).toBe(false)
  })

  it('updates the original index conversation when an index stream finishes after switching conversations', () => {
    const workspaceStore = useWorkspaceStore()
    const aiAssistStore = useAiAssistantStore()

    workspaceStore.startTemporaryAiAssistantConversation()
    const conversationAId = workspaceStore.ensureAiAssistantConversationForRequest()
    const messageId = workspaceStore.appendAiAssistantMessageToConversation(
      conversationAId,
      'assistant',
      '正在建立当前工作空间索引...',
    )
    expect(messageId).toBeTypeOf('number')

    aiAssistStore.indexStreamsByWorkspaceId['workspace-1'] = {
      requestId: 'idx-a',
      workspaceId: 'workspace-1',
      conversationId: conversationAId,
      messageId: messageId!,
      timeline: [],
      status: 'streaming',
      startedAt: Date.now(),
    }
    aiAssistStore.indexRequestIdToWorkspaceId['idx-a'] = 'workspace-1'

    workspaceStore.startTemporaryAiAssistantConversation()
    const conversationBId = workspaceStore.ensureAiAssistantConversationForRequest()

    aiAssistStore.handleIndexStreamEvent({
      requestId: 'idx-a',
      type: 'done',
      result: { exists: true, document_count: 3 },
    })

    const aMessage = workspaceStore
      .getAiAssistantConversationById(conversationAId)!
      .messages.find((item) => item.id === messageId)
    const bConversation = workspaceStore.getAiAssistantConversationById(conversationBId)!

    expect(aMessage?.text).toBe('索引已建立，共处理 3 个文档。现在可以开始提问。')
    expect(bConversation.messages.some((item) => item.text.includes('索引已建立'))).toBe(false)
    expect(aiAssistStore.getWorkspaceIndexResult('workspace-1')?.exists).toBe(true)
  })

  it('normalizes and saves persisted agent message identity and compact summary without backfilling legacy messages', async () => {
    const store = useWorkspaceStore()
    const persistedState = {
      conversations: [{
        id: 'agent-chat',
        title: 'Agent 对话',
        createdAt: 10,
        updatedAt: 20,
        draft: '',
        messages: [
          { id: 1, role: 'assistant', text: '旧回答', createdAt: 1 },
          {
            id: 2,
            role: 'assistant',
            text: 'Agent 回答',
            createdAt: 20,
            runId: 'run-persisted',
            mode: 'agent',
            modelIdentity: { provider: 'openai', model: 'gpt-4o-mini', displayName: 'GPT 4o Mini' },
            agentSummary: { status: 'completed', toolCallCount: 2, sourceCount: 1 },
            timeline: [{
              id: 'sources', title: '来源', status: 'completed', startedAt: 20,
              outputs: [
                { id: 'safe', type: 'source', path: 'docs/guide.md', metadata: { source: 'docs/guide.md', score: 0.9, secret: 'drop-me' } },
                { id: 'absolute', type: 'source', path: 'C:\\Users\\admin\\secret.md', metadata: { source: 'C:\\Users\\admin\\secret.md', score: 0.1 } },
                { id: 'traversal', type: 'source', path: '../secret.md', metadata: { file_path: '../secret.md', path: '../secret.md' } },
                { id: 'internal', type: 'source', path: '.LOOMA/ai/state.json', metadata: { source: '.LOOMA/ai/state.json' } },
              ],
            }],
          },
        ],
      }],
      activeConversationId: 'agent-chat',
    }
    ;(window.electronAPI.workspaceAi.get as any).mockResolvedValue({ success: true, data: persistedState })

    store.activeWorkspaceId = 'workspace-1'
    await store.loadAiAssistantState('workspace-1')
    const [legacyMessage, agentMessage] = store.aiAssistant.conversations[0].messages

    expect(legacyMessage).not.toHaveProperty('modelIdentity')
    expect(agentMessage).toMatchObject({
      runId: 'run-persisted',
      mode: 'agent',
      modelIdentity: { provider: 'openai', model: 'gpt-4o-mini', displayName: 'GPT 4o Mini' },
      agentSummary: { status: 'completed', toolCallCount: 2, sourceCount: 1 },
    })
    expect(agentMessage.timeline?.[0].outputs.map(output => output.path)).toEqual(['docs/guide.md', undefined, undefined, undefined])
    expect(agentMessage.timeline?.[0].outputs.map(output => output.metadata)).toEqual([
      { source: 'docs/guide.md', score: 0.9 },
      { score: 0.1 },
      undefined,
      undefined,
    ])

    store.activeWorkspaceId = 'workspace-1'
    store.saveAiAssistantState()
    expect(window.electronAPI.workspaceAi.set).toHaveBeenLastCalledWith(
      'workspace-1',
      expect.objectContaining({
        conversations: [expect.objectContaining({
          messages: expect.arrayContaining([expect.objectContaining({
            runId: 'run-persisted',
            mode: 'agent',
            modelIdentity: { provider: 'openai', model: 'gpt-4o-mini', displayName: 'GPT 4o Mini' },
            agentSummary: { status: 'completed', toolCallCount: 2, sourceCount: 1 },
          })]),
        })],
      }),
    )
  })

  it('does not invent interruption facts when a legacy running message has not been hydrated from the ledger', async () => {
    const store = useWorkspaceStore()
    ;(window.electronAPI.workspaceAi.get as any).mockResolvedValue({
      success: true,
      data: {
        conversations: [{
          id: 'interrupted', title: 'Interrupted', createdAt: 1, updatedAt: 2, draft: '',
          messages: [{
            id: 1, role: 'assistant', text: '', createdAt: 1, mode: 'agent',
            agentSummary: { status: 'running', toolCallCount: 1 },
            timeline: [{ id: 'active', title: '读取文件', status: 'active', startedAt: 1, outputs: [] }],
          }],
        }],
        activeConversationId: 'interrupted',
      },
    })

    store.activeWorkspaceId = 'workspace-1'
    await store.loadAiAssistantState('workspace-1')

    const message = store.aiAssistant.conversations[0].messages[0]
    expect(message.agentSummary).toMatchObject({ status: 'running', toolCallCount: 1 })
    expect(message.text).toBe('')
    expect(message.timeline?.[0]).toMatchObject({ status: 'active' })
    expect(message.timeline?.[0].endedAt).toBeUndefined()
  })

  it('hydrates multiple Agent runs through one batched ledger request', async () => {
    const workspaceStore = useWorkspaceStore()
    const aiStore = useAiAssistantStore()
    workspaceStore.activeWorkspaceId = 'workspace-1'
    const getRun = vi.fn()
    const getRuns = vi.fn().mockResolvedValue({
      success: true,
      data: { runs: { 'run-1': null, 'run-2': null } },
    })
    ;(window.electronAPI.agent as any).getRun = getRun
    ;(window.electronAPI.agent as any).getRuns = getRuns

    await aiStore.hydrateAgentHistory('workspace-1', [{
      id: 'conversation-1',
      messages: [
        { id: 1, role: 'assistant', text: '', createdAt: 1, mode: 'agent', runId: 'run-1' },
        { id: 2, role: 'assistant', text: '', createdAt: 2, mode: 'agent', runId: 'run-2' },
      ],
    }])

    expect(getRuns).toHaveBeenCalledTimes(1)
    expect(getRuns).toHaveBeenCalledWith('workspace-1', ['run-1', 'run-2'])
    expect(getRun).not.toHaveBeenCalled()
  })

})
