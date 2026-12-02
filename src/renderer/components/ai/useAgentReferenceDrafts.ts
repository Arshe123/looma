import { computed, shallowReactive, type Ref } from 'vue'
import { AGENT_REFERENCE_MAX_BYTES, AGENT_REFERENCE_MAX_COUNT, type AgentReference } from '@/shared/utils/agent-references'

type Entry = { id: number; reference: AgentReference }
type Draft = { scope: string; entries: readonly Entry[] }
const createSession = () => ({ drafts: shallowReactive(new Map<string, Entry[]>()), nextId: 0 })
const sessions = new WeakMap<object, ReturnType<typeof createSession>>()

export function useAgentReferenceDrafts(workspaceId: Readonly<Ref<string | null>>, conversationId: Readonly<Ref<string | null>>, owner?: object) {
  const session = (owner && sessions.get(owner)) || createSession()
  if (owner) sessions.set(owner, session)
  const { drafts } = session
  const key = (workspace: string | null, conversation: string | null) => JSON.stringify([workspace, conversation])
  const scope = computed(() => key(workspaceId.value, conversationId.value))
  const entries = computed<readonly Entry[]>(() => drafts.get(scope.value) ?? [])


  const set = (scope: string, items: Entry[]) => {
    if (items.length) drafts.set(scope, items)
    else drafts.delete(scope)
  }
  const add = (reference: AgentReference) => {
    if (!workspaceId.value) return '请先打开一个工作空间。'
    if ((reference.kind === 'selection' || reference.kind === 'text') && !reference.text.trim()) return '请输入要引用的文字。'
    if (reference.text.length > AGENT_REFERENCE_MAX_BYTES || new TextEncoder().encode(reference.text).length > AGENT_REFERENCE_MAX_BYTES) {
      return '引用内容过长，请缩短文字或缩小选区后再试。'
    }
    if (entries.value.length >= AGENT_REFERENCE_MAX_COUNT) return `一条消息最多添加 ${AGENT_REFERENCE_MAX_COUNT} 个引用。`
    set(scope.value, [...entries.value, { id: ++session.nextId, reference: { ...reference } }])
  }
  const capture = (): Draft => ({ scope: scope.value, entries: entries.value })
  const consume = ({ scope, entries }: Draft) => {
    const ids = new Set(entries.map(entry => entry.id))
    set(scope, (drafts.get(scope) ?? []).filter(entry => !ids.has(entry.id)))
  }
  const moveToActive = (draft: Draft): Draft => {
    if (draft.scope === scope.value || !draft.entries.length) return draft
    consume(draft)
    set(scope.value, [...entries.value, ...draft.entries])
    return { ...draft, scope: scope.value }
  }
  const remove = (id: number) => set(scope.value, entries.value.filter(entry => entry.id !== id))
  const resetTemporary = () => drafts.delete(key(workspaceId.value, null))

  return { scope, entries, add, capture, consume, moveToActive, remove, resetTemporary }
}
