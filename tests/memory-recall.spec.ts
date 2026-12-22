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
  const segment = { index, entries: [], startSeq: SessionSeq(index + 1), endSeq: SessionSeq(index + 1), startTurn: index + 1, endTurn: index + 1, startStep: 1, endStep: 1, tokens: 10 }
  const run = store.beginRun({ attemptKey, segment, stage: 'summary' })
  const facts = store.recordSummaryEvents(snapshot, run, [{ statement, sources: ['E0001'] }], new Map([['E0001', {
    seq: SessionSeq(index + 1), time: index + 1, turn: index + 1, step: 1, role: 'user', sourceKind: 'user', text: statement, tokens: 10,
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
    expect(parseMemoryExtraction(JSON.stringify({ segments: [{ text: '连续原文', refs: ['S1M1', 'S1M2'] }], irrelevantRefs: ['S1M3'] }), 1, input)).toMatchObject({ segments: [{ refs: ['S1M1', 'S1M2'] }], irrelevantRefs: ['S1M3'] })
    expect(parseMemoryExtraction(JSON.stringify({ segments: [], irrelevantRefs: input }), 1, input)).toMatchObject({ segments: [], irrelevantRefs: input })
    expect(() => parseMemoryExtraction(JSON.stringify({ segments: [{ text: '原文', refs: ['S1M1'] }], irrelevantRefs: [] }), 1, input)).toThrow('memory extraction did not handle refs')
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

    const slice = store.memorySlice(snapshot.sliceNumber)
    expect(slice.members.map(member => member.ref)).toEqual([`S${snapshot.sliceNumber}M1`])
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
        return chunks(JSON.stringify({ segments: [{ text: 'x'.repeat(MEMORY_RECALL_MAX_TOKENS * 2), refs: [calls.length === 1 ? secondRef : firstRef] }], irrelevantRefs: [] }))
      },
    }
    const events = [event('user/message', 0, createUserMessage({ content: [{ type: 'text', text: '原始问题' }], source: { kind: 'user' } }) as never)]
    const ctx = { sessionQuery: { observeSession: observe(events) } } as never
    const recall = new MemoryRecall(ctx, () => database)
    const result = await recall.recall({ sessionId: 'session-recall', agent: { session: { id: 'session-recall' } } as never }, { question: '查详情', refs: [firstRef, secondRef] }, llm, new AbortController().signal)
    expect(calls).toHaveLength(1)
    expect(calls[0]).toContain('帮架构师回忆')
    expect(calls[0]).toContain('当前片：S2')
    expect(result).toMatchObject({ truncated: true, stopReason: 'limit', omittedAfter: { sliceNumber: 2 } })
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
    const result = await tool.execute({ question: '回忆', refs: [ref] }, exec)
    expect(result).toMatchObject({ text: '[不太相关记忆]\n- S1M1', irrelevantRefs: ['S1M1'], truncated: false, stopReason: 'complete' })
    expect(requests[0]).toMatchObject({ provider: 'commander-provider', model: 'commander-model' })
    castorLive = false
    await tool.execute({ question: '回忆', refs: [ref] }, exec)
    expect(requests[1]).toMatchObject({ provider: 'persisted-provider', model: 'persisted-model' })
  })
})
