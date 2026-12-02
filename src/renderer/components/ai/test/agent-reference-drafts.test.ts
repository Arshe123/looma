import { describe, expect, it } from 'vitest'
import { ref } from 'vue'
import { useAgentReferenceDrafts } from '../useAgentReferenceDrafts'

const text = { kind: 'text', text: '<tag>原文😀</tag>' } as const

describe('Agent quote drafts', () => {
  it('keeps a draft when the same sidebar is reopened', () => {
    const workspace = ref('a')
    const conversation = ref('1')
    const owner = {}
    useAgentReferenceDrafts(workspace, conversation, owner).add(text)
    expect(useAgentReferenceDrafts(workspace, conversation, owner).entries.value[0].reference).toEqual(text)
    expect(useAgentReferenceDrafts(workspace, conversation, {}).entries.value).toEqual([])
  })

  it('retains an existing conversation’s draft without exposing it in other conversations or workspaces', () => {
    const workspace = ref<string | null>('a')
    const conversation = ref<string | null>('1')
    const drafts = useAgentReferenceDrafts(workspace, conversation)
    expect(drafts.add(text)).toBeUndefined()
    conversation.value = '2'
    expect(drafts.entries.value).toEqual([])
    conversation.value = '1'
    workspace.value = 'b'
    expect(drafts.entries.value).toEqual([])
    workspace.value = 'a'
    expect(drafts.entries.value.map(item => item.reference)).toEqual([text])
  })

  it('consumes only the entries in the submitted snapshot even after switching conversations', () => {
    const workspace = ref<string | null>('a')
    const conversation = ref<string | null>('1')
    const drafts = useAgentReferenceDrafts(workspace, conversation)
    drafts.add(text)
    const submitted = drafts.capture()
    drafts.add({ kind: 'text', text: '新引用' })
    conversation.value = '2'
    drafts.add(text)
    drafts.consume(submitted)
    expect(drafts.entries.value).toHaveLength(1)
    conversation.value = '1'
    expect(drafts.entries.value.map(item => item.reference.text)).toEqual(['新引用'])
  })

  it('rejects oversize Unicode rather than truncating it', () => {
    const drafts = useAgentReferenceDrafts(ref('a'), ref('1'))
    expect(drafts.add({ kind: 'text', text: '😀'.repeat(2049) })).toContain('过长')
    expect(drafts.entries.value).toEqual([])
  })
})
