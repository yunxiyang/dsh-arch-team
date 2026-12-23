import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import { createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { ArchitectMemoryStore, type SnapshotRow } from '../src/compaction/store.ts'
import {
  MEMORY_RECALL_MAX_TOKENS, MemoryRecall, createMemoryRecallTool, recallToolDefinition, type MemoryRecallLlm,
} from '../src/memory-recall.ts'
import { parseMemoryExtraction } from '../src/compaction/prompts.ts'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
function event(label: string, seq: number, raw: Record<string, unknown>): SessionEvent {
  return { seq: SessionSeq(seq), time: seq + 1, type: label, data: raw, surfaceOp: 'append' } as SessionEvent
}
function addFact(store: ArchitectMemoryStore, snapshot: SnapshotRow, attemptKey: string, index: number, statement: string): void {
  const segment = { index, entries: [], startSeq: SessionSeq(attemptKey === 'attempt-1' ? 1 : attemptKey === 'attempt-2' ? 3 : index + 1), endSeq: SessionSeq(attemptKey === 'attempt-1' ? 2 : attemptKey === 'attempt-2' ? 4 : index + 1), startTurn: index + 1, endTurn: index + 1, startStep: 1, endStep: 1, tokens: 10 }
  const run = store.beginRun({ attemptKey, segment, stage: 'summary' })
  const sourceSeq = attemptKey === 'attempt-2' ? 3 : index + 1
  const facts = store.recordSummaryEvents(snapshot, run, [{ statement, sources: ['E0001'] }], new Map([['E0001', {
    seq: SessionSeq(sourceSeq), time: sourceSeq + 1, turn: index + 1, step: 1, role: 'user', sourceKind: 'user', text: statement, tokens: 10,
  }]]))
  store.completeRun(run, { rawOutput: '{"facts":[]}' })
  const merge = store.beginRun({ attemptKey, segment, stage: 'merge' })
  store.applyMergeResults(snapshot, merge, [{ newRef: 'N0001', action: 'add', history: [], text: statement }],
    facts.map(fact => ({ ...fact, ref: 'N0001' })), [])
  store.completeRun(merge, { rawOutput: '{"results":[]}' })
}
function chunks(raw: string) {
  return (async function* () {
    yield { type: 'text-delta' as const, index: 0, text: raw }
    yield { type: 'finish' as const, reason: { kind: 'stop' as const } }
  })()
}
const observe = (events: SessionEvent[], projections?: unknown) => async () => ({ events, projections, [Symbol.dispose]: () => undefined })
const promptOf = (options: { messages: unknown[] }) => (options.messages[0] as { content: Array<{ text: string }> })
  .content.map(block => block.text).join('')

describe('architect memory recall', () => {
  it('validates complete ref coverage and allows all-irrelevant extraction', () => {
    const input = ['S1M1', 'S1M2', 'S1M3'] as const
    expect(parseMemoryExtraction(JSON.stringify({ segments: [{ fromSeq: 1, throughSeq: 2, refs: ['S1M1', 'S1M2'] }], irrelevantRefs: ['S1M3'] }), 1, input)).toMatchObject({ segments: [{ refs: ['S1M1', 'S1M2'] }], irrelevantRefs: ['S1M3'] })
    expect(parseMemoryExtraction(JSON.stringify({ segments: [], irrelevantRefs: input }), 1, input)).toMatchObject({ segments: [], irrelevantRefs: input })
    expect(() => parseMemoryExtraction(JSON.stringify({ segments: [{ fromSeq: 1, throughSeq: 2, refs: ['S1M1'] }], irrelevantRefs: [] }), 1, input)).toThrow('memory extraction did not handle refs')
  })

  it('resolves merged memories to their original slice without renumbering a later snapshot', () => {
    const root = mkdtempSync(join(tmpdir(), 'arch-team-recall-refs-'))
    roots.push(root)
    const store = new ArchitectMemoryStore('session-recall', join(root, 'memory.sqlite'))
    const first = store.openAttempt({ attemptKey: 'attempt-1', sourceStartSeq: 1, sourceThroughSeq: 2, surfaceStartSeq: 1, surfaceEndSeq: 2 })
    addFact(store, first, 'attempt-1', 0, '旧片记忆')
    store.activate({ snapshotId: first.snapshotId, compactionId: 'c1', checkpointSeq: SessionSeq(2), sourceThroughSeq: 2, sourceThroughTurn: 1, sourceThroughStep: 1 })
    const second = store.openAttempt({ attemptKey: 'attempt-2', sourceStartSeq: 3, sourceThroughSeq: 4, surfaceStartSeq: 3, surfaceEndSeq: 4 })
    addFact(store, second, 'attempt-2', 1, '新片记忆')
    const ref = store.memorySlice(1).members[0]!.ref
    const secondRef = store.memorySlice(2).members[0]!.ref
    expect(ref).toBe('S1M1')
    expect(secondRef).toBe('S2M1')
    expect(store.resolveMemoryRef(ref).memory.sourceSeq).toBe(1)
    expect(store.snapshotHistory(second.snapshotId)).toHaveLength(2)
    store.close()
  })

  it('derives member numbers from snapshot member order without storing them', () => {
    const root = mkdtempSync(join(tmpdir(), 'arch-team-recall-dynamic-'))
    roots.push(root)
    const database = join(root, 'memory.sqlite')
    const store = new ArchitectMemoryStore('session-recall', database)
    const snapshot = store.openAttempt({
      attemptKey: 'attempt-dynamic',
      sourceStartSeq: 1,
      sourceThroughSeq: 2,
      surfaceStartSeq: 1,
      surfaceEndSeq: 2,
    })
    addFact(store, snapshot, 'attempt-dynamic', 0, '动态编号的记忆')

    const slice = store.memorySlice(1)
    expect(slice.members.map(member => member.ref)).toEqual(['S1M1'])
    expect(store.resolveMemoryRef(slice.members[0]!.ref).memory.statement).toBe('动态编号的记忆')
    store.close()
  })

  it('uses the bound commander route and stops after the 12K window before another slice call', async () => {
    const root = mkdtempSync(join(tmpdir(), 'arch-team-recall-loop-'))
    roots.push(root)
    const database = join(root, 'memory.sqlite')
    const store = new ArchitectMemoryStore('session-recall', database)
    const first = store.openAttempt({ attemptKey: 'attempt-1', sourceStartSeq: 1, sourceThroughSeq: 2, surfaceStartSeq: 1, surfaceEndSeq: 2 })
    addFact(store, first, 'attempt-1', 0, '旧片记忆')
    const second = store.openAttempt({ attemptKey: 'attempt-2', sourceStartSeq: 3, sourceThroughSeq: 4, surfaceStartSeq: 3, surfaceEndSeq: 4 })
    addFact(store, second, 'attempt-2', 1, '新片记忆')
    const firstRef = store.memorySlice(1).members[0]!.ref
    const secondRef = store.memorySlice(2).members[0]!.ref
    store.close()
    const calls: string[] = []
    const llm: MemoryRecallLlm = {
      provider: 'commander-provider', model: 'commander-model',
      stream: options => {
        const prompt = promptOf(options as never)
        calls.push(prompt)
        const ref = calls.length === 1 ? firstRef : secondRef
        const range = calls.length === 1 ? { fromSeq: 1, throughSeq: 2 } : { fromSeq: 3, throughSeq: 4 }
        return chunks(JSON.stringify({ segments: [{ ...range, refs: [ref] }], irrelevantRefs: [] }))
      },
    }
    const events = Array.from({ length: 4 }, (_, seq) => event('user/message', seq + 1, createUserMessage({ content: [{ type: 'text', text: `原始问题 ${seq + 1} ${'x'.repeat(MEMORY_RECALL_MAX_TOKENS)}` }], source: { kind: 'user' } }) as never))
    const ctx = { sessionQuery: { observeSession: observe(events) } } as never
    const recall = new MemoryRecall(ctx, () => database)
    const result = await recall.recall({ sessionId: 'session-recall', agent: { session: { id: 'session-recall' } } as never }, { question: '查详情', memories: [{ ref: firstRef, content: '旧片记忆' }, { ref: secondRef, content: '新片记忆' }] }, llm, new AbortController().signal)
    expect(calls).toHaveLength(1)
    expect(calls[0]).toContain('从一段结构化历史会话中选出与问题相关的原始记录')
    expect(calls[0]).toContain('当前片：S1')
    expect(result).toMatchObject({ truncated: true, stopReason: 'limit', omittedAfter: { sliceNumber: 1 } })
    expect(result.irrelevantRefs).toEqual([])
    expect(result.unprocessedRefs).toEqual([secondRef])
  })

  it('builds one source segment for refs sharing the same S and uses its full pass range', async () => {
    const root = mkdtempSync(join(tmpdir(), 'arch-team-recall-s-group-'))
    roots.push(root)
    const database = join(root, 'memory.sqlite')
    const store = new ArchitectMemoryStore('session-recall', database)
    const snapshot = store.openAttempt({ attemptKey: 'attempt-s', sourceStartSeq: 1, sourceThroughSeq: 4, surfaceStartSeq: 1, surfaceEndSeq: 4 })
    addFact(store, snapshot, 'attempt-s', 0, '同一分片第一条')
    addFact(store, snapshot, 'attempt-s', 0, '同一分片第二条')
    const members = store.memorySlice(1).members
    const refs = members.map(member => member.ref)
    const memories = members.map(member => ({ ref: member.ref, content: member.statement }))
    store.close()
    const calls: string[] = []
    const llm: MemoryRecallLlm = {
      provider: 'commander-provider', model: 'commander-model',
      stream: options => {
        const prompt = promptOf(options as never)
        calls.push(prompt)
        return chunks(JSON.stringify({ segments: [{ fromSeq: 1, throughSeq: 2, refs }], irrelevantRefs: [] }))
      },
    }
    const events = [
      event('user/message', 1, createUserMessage({ content: [{ type: 'text', text: '用户原文' }], source: { kind: 'user' } }) as never),
    ]
    const ctx = { sessionQuery: { observeSession: observe(events) } } as never
    const recall = new MemoryRecall(ctx, () => database)
    const result = await recall.recall({ sessionId: 'session-recall', agent: { session: { id: 'session-recall' } } as never }, { question: '查同一片', memories }, llm, new AbortController().signal)

    expect(calls).toHaveLength(1)
    expect(calls[0]).toContain('当前片：S1')
    expect(calls[0]).toContain('本次线索编号：S1M1、S1M2')
    expect(calls[0]).toContain('用户原文')
    expect(calls[0]).toContain('"type":"user/message"')
    expect(calls[0]).toContain('"role":"user"')
    expect(calls[0]).toContain('"source":{"kind":"user"}')
    expect(calls[0]).toContain('"content":[{"type":"text","text":"用户原文"}]')
    expect(result.text).toContain('[原文]')
    expect(result.text).toContain('用户原文')
  })

  it('keeps structured tool call metadata in source material', async () => {
    const root = mkdtempSync(join(tmpdir(), 'arch-team-recall-tool-source-'))
    roots.push(root)
    const database = join(root, 'memory.sqlite')
    const store = new ArchitectMemoryStore('session-recall', database)
    const snapshot = store.openAttempt({ attemptKey: 'attempt-tool-source', sourceStartSeq: 1, sourceThroughSeq: 1, surfaceStartSeq: 1, surfaceEndSeq: 1 })
    addFact(store, snapshot, 'attempt-tool-source', 0, '工具调用记忆')
    const ref = store.memorySlice(1).members[0]!.ref
    store.close()
    const calls: string[] = []
    const llm: MemoryRecallLlm = {
      provider: 'commander-provider', model: 'commander-model',
      stream: options => {
        calls.push(promptOf(options as never))
        return chunks(JSON.stringify({ segments: [{ fromSeq: 1, throughSeq: 1, refs: [ref] }], irrelevantRefs: [] }))
      },
    }
    const events = [
      event('tool/call', 1, { callId: 'call-1', name: 'read_task_list', arguments: '{}' }),
    ]
    const ctx = { sessionQuery: { observeSession: observe(events) } } as never
    const recall = new MemoryRecall(ctx, () => database)
    const result = await recall.recall({ sessionId: 'session-recall', agent: { session: { id: 'session-recall' } } as never }, { question: '查工具调用', memories: [{ ref, content: '工具调用记忆' }] }, llm, new AbortController().signal)

    expect(calls[0]).toContain('"type":"tool/call"')
    expect(calls[0]).toContain('"callId":"call-1"')
    expect(calls[0]).toContain('"name":"read_task_list"')
    expect(calls[0]).toContain('"arguments":"{}"')
    expect(result.text).toContain('"type":"tool/call"')
  })

  it('accepts recalled content that includes its reference prefix', async () => {
    const root = mkdtempSync(join(tmpdir(), 'arch-team-recall-prefix-'))
    roots.push(root)
    const database = join(root, 'memory.sqlite')
    const store = new ArchitectMemoryStore('session-recall', database)
    const snapshot = store.openAttempt({
      attemptKey: 'attempt-prefix', sourceStartSeq: 0, sourceThroughSeq: 1,
      surfaceStartSeq: 0, surfaceEndSeq: 1,
    })
    addFact(store, snapshot, 'attempt-prefix', 0, '数据库中的记忆')
    const ref = store.memorySlice(1).members[0]!.ref
    store.close()
    const ctx = {
      sessionQuery: {
        observeSession: observe([
          event('user/message', 0, createUserMessage({ content: [{ type: 'text', text: '旧记忆原文' }], source: { kind: 'user' } }) as never),
          event('assistant/message', 1, {
            turn: 1,
            step: 1,
            message: createAssistantMessage({ content: [{ type: 'text', text: '相关原文' }], source: { provider: 'test', model: 'test' } }),
            stream: [],
          }),
        ]),
      },
    } as never
    const recall = new MemoryRecall(ctx, () => database)
    const llm: MemoryRecallLlm = {
      provider: 'test', model: 'test',
      stream: () => chunks(JSON.stringify({ segments: [], irrelevantRefs: [ref] })),
    }

    await expect(recall.recall(
      { sessionId: 'session-recall', agent: { session: { id: 'session-recall' } } as never },
      { question: '回忆', memories: [{ ref, content: `${ref} 数据库中的记忆` }] },
      llm,
      new AbortController().signal,
    )).resolves.toMatchObject({ irrelevantRefs: [ref] })
  })

  it('describes proactive architect recall and documents every parameter', () => {
    const definition = recallToolDefinition()
    const description = definition.description
    expect(description).toContain('主动回忆')
    expect(description).toContain('从 <architect-memory> 中选择一条或多条相关记忆')
    expect(description).toContain('程序按记忆所属的片提取与问题直接相关的历史原文，而不是重写摘要')
    expect(description).toContain('例如记忆行是 `- S1M2 用户与架构师讨论并确定了记忆压缩方案。`')
    expect(description).toContain('ref 填 `S1M2`')
    expect(description).toContain('content 填去掉列表符号和编号后的完整正文 `用户与架构师讨论并确定了记忆压缩方案。`')
    expect(description).toContain('irrelevantRefs 是在对应历史记录中未找到与本次问题直接相关依据的记忆编号')
    expect(description).toContain('unprocessedRefs 是本次尚未处理的记忆编号')
    expect(description).toContain('truncated 表示结果是否因达到上限被截断')
    expect(description).toContain('stopReason 为 complete 表示所选记忆都已处理完成，为 limit 表示达到上限')
    expect(description).toContain('tokenCount 是 text 的估算 token 数')
    expect(description).toContain('单次最多返回约 12K tokens')
    expect(description).toContain('可以只针对 unprocessedRefs 中的编号继续召回')
    expect(description).toContain('缩小问题范围后再次召回')
    expect(description).toContain('没有找到相关原文不代表事情一定没发生')
    expect(description).not.toContain('Pollux')
    expect(description).not.toContain('Castor')

    const expectedQuestion = '你希望通过本次回忆搞清楚的具体问题，根据当前工作的需要自行组织，明确希望找回哪些内容，不必照搬用户原话；可以包括判断或全局审查所需的历史依据，若要具体方法、规则、步骤、结构、数据或原文，请指明要这些细节，而不仅是讨论和结论。'
    const expectedMemories = '从 <architect-memory> 选取与本次目的相关的记忆，可一次多条。'
    const expectedRef = '实际存在的记忆编号，如 S1M2。'
    const expectedContent = '该编号对应的完整记忆正文，原样复制，不包含列表符号和编号前缀，不要改写、概括或省略。'
    expect(definition.parameters.question.description).toBe(expectedQuestion)
    expect(definition.parameters.memories.description).toBe(expectedMemories)
    expect(definition.parameters.memories.items.properties.ref.description).toBe(expectedRef)
    expect(definition.parameters.memories.items.properties.content.description).toBe(expectedContent)

    const tool = createMemoryRecallTool({} as never, {} as never, () => ({ state: 'idle', members: {} }), () => 'unused')
    expect(tool.description).toBe(description)
    const registered = tool.parameters as unknown as {
      properties: {
        question: { description: string }
        memories: {
          description: string
          items: { properties: { ref: { description: string }; content: { description: string } } }
        }
      }
    }
    expect(registered.properties.question.description).toBe(expectedQuestion)
    expect(registered.properties.memories.description).toBe(expectedMemories)
    expect(registered.properties.memories.items.properties.ref.description).toBe(expectedRef)
    expect(registered.properties.memories.items.properties.content.description).toBe(expectedContent)
  })

  it('registers recall only with the architect tool definition and uses live or persisted commander model', async () => {
    expect(recallToolDefinition().name).toBe('recall_memory')
    const root = mkdtempSync(join(tmpdir(), 'arch-team-recall-routing-'))
    roots.push(root)
    const database = join(root, 'memory.sqlite')
    const store = new ArchitectMemoryStore('session-recall', database)
    const snapshot = store.openAttempt({ attemptKey: 'attempt-tool', sourceStartSeq: 0, sourceThroughSeq: 1, surfaceStartSeq: 0, surfaceEndSeq: 1 })
    addFact(store, snapshot, 'attempt-tool', 0, '需要召回的旧记忆')
    const ref = store.memorySlice(1).members[0]!.ref
    store.close()
    const architect = {
      id: 'session-recall', session: { id: 'session-recall', header: {} }, ctx: {}, model: { current: () => ({ provider: 'architect-provider', model: 'architect-model' }) },
    } as never
    const commander = {
      id: 'session-commander', model: { current: () => ({ provider: 'commander-provider', model: 'commander-model' }) },
      session: { header: { parentSession: 'session-recall' }, requestHeader: () => undefined }, options: {},
    } as never
    let castorLive = true
    const requests: unknown[] = []
    const ctx = {
      agents: { get: () => castorLive ? commander : undefined },
      llm: { stream: (options: unknown) => { requests.push(options); return chunks(JSON.stringify({ segments: [], irrelevantRefs: [ref] })) } },
      sessionQuery: { observeSession: observe([event('user/message', 0, createUserMessage({ content: [{ type: 'text', text: '原始内容' }], source: { kind: 'user' } }) as never)], { values: { modelSelection: { lastUsed: { provider: 'persisted-provider', model: 'persisted-model' } } } }) },
    } as never
    const team = () => ({ state: 'ready', members: { commander: { childId: 'session-commander' } } })
    const tool = createMemoryRecallTool(ctx, architect, team, () => database)
    const exec = { agent: architect, signal: new AbortController().signal } as never
    const result = await tool.execute({ question: '回忆', memories: [{ ref, content: '需要召回的旧记忆' }] }, exec)
    expect(result).toMatchObject({ text: '', irrelevantRefs: ['S1M1'], unprocessedRefs: [], truncated: false, stopReason: 'complete' })
    expect(requests[0]).toMatchObject({ provider: 'commander-provider', model: 'commander-model' })
    castorLive = false
    await tool.execute({ question: '回忆', memories: [{ ref, content: '需要召回的旧记忆' }] }, exec)
    expect(requests[1]).toMatchObject({ provider: 'persisted-provider', model: 'persisted-model' })
  })
})
