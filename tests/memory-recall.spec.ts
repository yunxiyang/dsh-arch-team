import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import type { ToolExecutionToken } from '@deepseek-ai/dsh-tools'
import { createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { ArchitectMemoryStore, type SnapshotRow } from '../src/compaction/store.ts'
import {
  MEMORY_RECALL_MAX_TOKENS, MemoryRecall, createMemoryRecallTool, recallToolDefinition, type MemoryRecallLlm,
} from '../src/memory-recall.ts'
import { parseMemoryExtraction } from '../src/compaction/prompts.ts'
import { recallLogFilePath } from '../src/recall-log.ts'

const roots: string[] = []
const originalDshHome = process.env.DSH_HOME
let isolatedHome = ''

beforeEach(() => {
  isolatedHome = mkdtempSync(join(tmpdir(), 'arch-recall-log-home-'))
  process.env.DSH_HOME = isolatedHome
})

afterEach(() => {
  if (originalDshHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = originalDshHome
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
  if (isolatedHome !== '') rmSync(isolatedHome, { recursive: true, force: true })
})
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
    const exec = { agent: architect, callId: 'call-routing-0', rootCallId: 'call-routing-0', signal: new AbortController().signal } as never
    const result = await tool.execute({ question: '回忆', memories: [{ ref, content: '需要召回的旧记忆' }] }, exec)
    expect(result).toMatchObject({ text: '', irrelevantRefs: ['S1M1'], unprocessedRefs: [], truncated: false, stopReason: 'complete' })
    expect(requests[0]).toMatchObject({ provider: 'commander-provider', model: 'commander-model' })
    castorLive = false
    await tool.execute({ question: '回忆', memories: [{ ref, content: '需要召回的旧记忆' }] }, exec)
    expect(requests[1]).toMatchObject({ provider: 'persisted-provider', model: 'persisted-model' })
  })
})

interface RecallLogHarnessOptions {
  readonly root: string
  readonly sessionId?: string
  readonly statements?: readonly string[]
  readonly events?: readonly SessionEvent[]
  readonly liveCommander?: boolean
  readonly state?: unknown
  readonly stream?: (options: unknown, callIndex: number, refs: readonly string[]) => AsyncIterable<unknown>
  readonly observe?: (sessionId: unknown, options?: { projectionMode?: string }) => Promise<unknown>
  readonly now?: () => Date
  readonly logDirectory?: string
}

function createRecallLogHarness(options: RecallLogHarnessOptions) {
  const sessionId = options.sessionId ?? 'session-recall'
  const statements = options.statements ?? ['需要召回的旧记忆']
  const database = join(options.root, 'memory.sqlite')
  const memoryStore = new ArchitectMemoryStore(sessionId, database)
  for (const [index, statement] of statements.entries()) {
    const start = index * 2 + 1
    const attemptKey = index === 0 ? 'attempt-1' : index === 1 ? 'attempt-2' : `attempt-log-${index}`
    const snapshot = memoryStore.openAttempt({
      attemptKey,
      sourceStartSeq: start,
      sourceThroughSeq: start + 1,
      surfaceStartSeq: start,
      surfaceEndSeq: start + 1,
    })
    addFact(memoryStore, snapshot, attemptKey, index, statement)
  }
  const refs = statements.map((_, index) => memoryStore.memorySlice(index + 1).members[0]!.ref)
  memoryStore.close()

  const logDirectory = options.logDirectory ?? join(options.root, 'recall_logs')
  const architect = {
    id: sessionId,
    session: { id: sessionId, header: { parentSession: 'parent' } },
    ctx: {},
    model: { current: () => ({ provider: 'architect-provider', model: 'architect-model' }) },
  } as unknown as Agent
  const commander = {
    id: 'commander-session',
    model: { current: () => ({ provider: 'commander-provider', model: 'commander-model' }) },
    session: { header: { parentSession: sessionId }, requestHeader: () => undefined },
    options: { provider: 'fallback-provider', model: 'fallback-model' },
  } as never
  const streamRequests: unknown[] = []
  const events = options.events ?? [
    event('user/message', 0, createUserMessage({ content: [{ type: 'text', text: '旧记忆原文' }], source: { kind: 'user' } }) as never),
    event('assistant/message', 1, {
      turn: 1,
      step: 1,
      message: createAssistantMessage({ content: [{ type: 'text', text: '相关原文' }], source: { provider: 'test', model: 'test' } }),
      stream: [],
    }),
  ]
  const ctx = {
    agents: { get: () => options.liveCommander === false ? undefined : commander },
    llm: {
      stream: (streamOptions: unknown) => {
        const callIndex = streamRequests.length
        streamRequests.push(streamOptions)
        if (options.stream !== undefined) return options.stream(streamOptions, callIndex, refs)
        return chunks(JSON.stringify({ segments: [], irrelevantRefs: refs }))
      },
    },
    sessionQuery: {
      observeSession: async (id: unknown, observeOptions?: { projectionMode?: string }): Promise<unknown> => (
        options.observe !== undefined
          ? options.observe(id, observeOptions)
          : {
            events,
            projections: undefined,
            [Symbol.dispose]: () => undefined,
          }
      ),
    },
  } as never
  const state = 'state' in options ? options.state : { role: 'architect', team: { state: 'ready', members: { commander: { childId: 'commander-session' } } } }
  const team = () => {
    const value = state as { readonly role?: string; readonly team?: { readonly state: string; readonly members: { readonly commander?: { readonly childId: string } } } } | null
    if (value?.team !== undefined) return value.team
    return { state: 'idle', members: {} }
  }
  const tool = createMemoryRecallTool(ctx, architect, team, () => database, {
    directory: logDirectory,
    ...(options.now === undefined ? {} : { now: options.now }),
  })
  return { tool, architect, refs, logDirectory, sessionId, streamRequests }
}

function recallToolExec(
  architect: Agent,
  callId: string,
  options: { rootCallId?: string; signal?: AbortSignal; agent?: Agent; extra?: Record<string, unknown> } = {},
) {
  return {
    agent: options.agent === undefined ? architect : options.agent,
    callId: ToolCallId(callId),
    rootCallId: ToolCallId(options.rootCallId ?? callId),
    name: 'recall_memory',
    arguments: {},
    signal: options.signal ?? new AbortController().signal,
    token: Symbol('recall-tool-token') as ToolExecutionToken,
    deferContext() {},
    concludeTurn() {},
    ...options.extra,
  }
}

function readRecallLogEntries(directory: string, date: Date): Array<Record<string, any>> {
  return readFileSync(recallLogFilePath(directory, date), 'utf8')
    .trimEnd()
    .split('\n')
    .map(line => JSON.parse(line) as Record<string, any>)
}

describe('recall_memory local call log', () => {
  it('logs successful calls with real correlation ids, whitelisted args and no recalled raw text', async () => {
    const root = mkdtempSync(join(tmpdir(), 'arch-recall-log-ok-'))
    roots.push(root)
    const at = new Date(2026, 11, 23, 10, 30, 0)
    const sensitiveSource = '机密原文-ALPHA-98765'
    const harness = createRecallLogHarness({
      root,
      now: () => at,
      events: [
        event('user/message', 0, createUserMessage({ content: [{ type: 'text', text: '旧记忆原文' }], source: { kind: 'user' } }) as never),
        event('assistant/message', 1, {
          turn: 1,
          step: 1,
          message: createAssistantMessage({ content: [{ type: 'text', text: sensitiveSource }], source: { provider: 'test', model: 'test' } }),
          stream: [],
        }),
      ],
      stream: (_options, _callIndex, refs) => chunks(JSON.stringify({
        segments: [{ fromSeq: 1, throughSeq: 1, refs: [refs[0]] }],
        irrelevantRefs: [],
      })),
    })
    const args = {
      question: '当时具体定了什么？\n包括边界',
      memories: [{ ref: harness.refs[0]!, content: '需要召回的旧记忆' }],
    }
    const argsBefore = JSON.stringify(args)
    const result = await harness.tool.execute(args, recallToolExec(harness.architect, 'call_recall_ok_1', {
      rootCallId: 'call_root_1',
      extra: { host: { secret: 'EXEC-ONLY-SECRET' } },
    })) as { text: string; tokenCount: number; truncated: boolean; stopReason: string; irrelevantRefs: string[]; unprocessedRefs: string[] }
    expect(result.text).toContain('[原文]')
    expect(result.text).toContain(sensitiveSource)
    expect(result).toMatchObject({
      truncated: false,
      stopReason: 'complete',
      irrelevantRefs: [],
      unprocessedRefs: [],
    })
    expect(JSON.stringify(args)).toBe(argsBefore)
    expect(harness.streamRequests).toEqual([
      expect.objectContaining({ provider: 'commander-provider', model: 'commander-model' }),
    ])

    const raw = readFileSync(recallLogFilePath(harness.logDirectory, at), 'utf8')
    expect(raw.endsWith('\n')).toBe(true)
    expect(raw.trimEnd().split('\n')).toHaveLength(1)
    expect(raw).not.toContain(sensitiveSource)
    expect(raw).not.toContain('[原文]')
    expect(raw).not.toContain('[对应记忆]')
    expect(raw).not.toContain('旧记忆原文')
    expect(raw).not.toContain('EXEC-ONLY-SECRET')

    const entry = readRecallLogEntries(harness.logDirectory, at)[0]!
    expect(entry).toMatchObject({
      timestamp: at.toISOString(),
      sessionId: 'session-recall',
      callId: 'call_recall_ok_1',
      rootCallId: 'call_root_1',
      question: args.question,
      memories: [{ ref: harness.refs[0]!, content: '需要召回的旧记忆' }],
      success: true,
      result: {
        tokenCount: result.tokenCount,
        truncated: false,
        stopReason: 'complete',
        irrelevantRefs: [],
        unprocessedRefs: [],
      },
      extraction: { role: 'commander', provider: 'commander-provider', model: 'commander-model', calls: 1 },
    })
    expect(typeof entry.durationMs).toBe('number')
    expect(entry.durationMs).toBeGreaterThanOrEqual(0)
    expect(Object.keys(entry).sort()).toEqual([
      'callId', 'durationMs', 'extraction', 'memories', 'question', 'result', 'rootCallId', 'sessionId', 'success', 'timestamp',
    ])
    expect(entry).not.toHaveProperty('text')
    expect(entry).not.toHaveProperty('failure')
  })

  it('logs an all-irrelevant recall as success', async () => {
    const root = mkdtempSync(join(tmpdir(), 'arch-recall-log-irrelevant-'))
    roots.push(root)
    const at = new Date(2026, 11, 23, 10, 31, 0)
    const harness = createRecallLogHarness({ root, now: () => at })
    const args = { question: '这条记忆和当前问题有关吗？', memories: [{ ref: harness.refs[0]!, content: '需要召回的旧记忆' }] }
    const result = await harness.tool.execute(args, recallToolExec(harness.architect, 'call_recall_irrelevant_1')) as { text: string; tokenCount: number; truncated: boolean; stopReason: string; irrelevantRefs: string[]; unprocessedRefs: string[] }
    expect(result).toMatchObject({
      text: '',
      tokenCount: 0,
      truncated: false,
      stopReason: 'complete',
      irrelevantRefs: [harness.refs[0]!],
      unprocessedRefs: [],
    })
    const entry = readRecallLogEntries(harness.logDirectory, at)[0]!
    expect(entry).toMatchObject({
      callId: 'call_recall_irrelevant_1',
      question: args.question,
      success: true,
      result: {
        tokenCount: 0,
        truncated: false,
        stopReason: 'complete',
        irrelevantRefs: [harness.refs[0]!],
        unprocessedRefs: [],
      },
      extraction: { role: 'commander', provider: 'commander-provider', model: 'commander-model', calls: 1 },
    })
    expect(entry).not.toHaveProperty('failure')
  })

  it('logs a 12K truncation as success with actual extraction calls, not slices length', async () => {
    const root = mkdtempSync(join(tmpdir(), 'arch-recall-log-limit-'))
    roots.push(root)
    const at = new Date(2026, 11, 23, 10, 32, 0)
    const longSource = 'x'.repeat(MEMORY_RECALL_MAX_TOKENS * 2)
    const harness = createRecallLogHarness({
      root,
      statements: ['旧片记忆', '新片记忆'],
      now: () => at,
      events: [
        event('user/message', 0, createUserMessage({ content: [{ type: 'text', text: '原始问题' }], source: { kind: 'user' } }) as never),
        event('assistant/message', 1, {
          turn: 1,
          step: 1,
          message: createAssistantMessage({ content: [{ type: 'text', text: longSource }], source: { provider: 'test', model: 'test' } }),
          stream: [],
        }),
      ],
      stream: (_options, callIndex, refs) => chunks(JSON.stringify(callIndex === 0
        ? { segments: [{ fromSeq: 1, throughSeq: 1, refs: [refs[0]] }], irrelevantRefs: [] }
        : { segments: [], irrelevantRefs: refs })),
    })
    const args = { question: '查一下旧片细节', memories: [{ ref: harness.refs[0]!, content: '旧片记忆' }, { ref: harness.refs[1]!, content: '新片记忆' }] }
    const result = await harness.tool.execute(args, recallToolExec(harness.architect, 'call_recall_limit_1')) as { tokenCount: number; truncated: boolean; stopReason: string; irrelevantRefs: string[]; unprocessedRefs: string[] }
    expect(result).toMatchObject({
      truncated: true,
      stopReason: 'limit',
      irrelevantRefs: [],
      unprocessedRefs: [harness.refs[1]!],
    })
    expect(harness.streamRequests).toHaveLength(1)

    const raw = readFileSync(recallLogFilePath(harness.logDirectory, at), 'utf8')
    expect(raw).not.toContain('x'.repeat(64))
    expect(raw).not.toContain('[原文]')
    const entry = readRecallLogEntries(harness.logDirectory, at)[0]!
    expect(entry).toMatchObject({
      callId: 'call_recall_limit_1',
      success: true,
      result: {
        tokenCount: result.tokenCount,
        truncated: true,
        stopReason: 'limit',
        irrelevantRefs: [],
        unprocessedRefs: [harness.refs[1]!],
      },
      extraction: { role: 'commander', provider: 'commander-provider', model: 'commander-model', calls: 1 },
    })
    expect(entry.result).not.toHaveProperty('text')
    expect(entry.result).not.toHaveProperty('slices')
    expect(entry.result).not.toHaveProperty('omittedAfter')
    expect(entry).not.toHaveProperty('failure')
  })

  it('logs persisted commander model selection when commander is not live', async () => {
    const root = mkdtempSync(join(tmpdir(), 'arch-recall-log-persisted-'))
    roots.push(root)
    const at = new Date(2026, 11, 23, 10, 31, 30)
    const harness = createRecallLogHarness({
      root,
      liveCommander: false,
      now: () => at,
      observe: async () => ({
        events: [
          event('user/message', 0, createUserMessage({ content: [{ type: 'text', text: '旧记忆原文' }], source: { kind: 'user' } }) as never),
        ],
        projections: { values: { modelSelection: { lastUsed: { provider: 'persisted-provider', model: 'persisted-model' } } } },
        [Symbol.dispose]: () => undefined,
      }),
    })
    const args = { question: '回忆持久化路由', memories: [{ ref: harness.refs[0]!, content: '需要召回的旧记忆' }] }
    const result = await harness.tool.execute(args, recallToolExec(harness.architect, 'call_recall_persisted_1')) as { irrelevantRefs: string[]; stopReason: string; truncated: boolean; unprocessedRefs: string[] }
    expect(result).toMatchObject({ irrelevantRefs: [harness.refs[0]!], stopReason: 'complete', truncated: false, unprocessedRefs: [] })
    expect(harness.streamRequests).toEqual([
      expect.objectContaining({ provider: 'persisted-provider', model: 'persisted-model' }),
    ])
    const entry = readRecallLogEntries(harness.logDirectory, at)[0]!
    expect(entry).toMatchObject({
      callId: 'call_recall_persisted_1',
      success: true,
      extraction: { role: 'commander', provider: 'persisted-provider', model: 'persisted-model', calls: 1 },
    })
  })

  it('logs validation failures with safe codes and preserves original errors', async () => {

    const root = mkdtempSync(join(tmpdir(), 'arch-recall-log-validate-'))
    roots.push(root)
    const at = new Date(2026, 11, 23, 10, 33, 0)
    const harness = createRecallLogHarness({ root, now: () => at })
    const ref = harness.refs[0]!
    await expect(harness.tool.execute(
      { question: '   ', memories: [{ ref, content: '需要召回的旧记忆' }] },
      recallToolExec(harness.architect, 'call_validate_empty'),
    )).rejects.toThrow('memory recall question is empty')
    await expect(harness.tool.execute(
      { question: '回忆', memories: [{ ref, content: '被改写的记忆' }] },
      recallToolExec(harness.architect, 'call_validate_mismatch'),
    )).rejects.toThrow('召回工具实现有问题：记忆编号 S1M1 对应的数据库记忆内容与传入内容不一致。请通知用户修改工具；继续重试会持续失败。')
    expect(harness.streamRequests).toHaveLength(0)

    const raw = readFileSync(recallLogFilePath(harness.logDirectory, at), 'utf8')
    expect(raw).not.toContain('memory recall question is empty')
    expect(raw).not.toContain('请通知用户修改工具')
    expect(raw).not.toContain('Error:')
    const entries = readRecallLogEntries(harness.logDirectory, at)
    expect(entries).toHaveLength(2)
    expect(entries[0]).toMatchObject({
      callId: 'call_validate_empty',
      question: '   ',
      memories: [{ ref, content: '需要召回的旧记忆' }],
      success: false,
      failure: { stage: 'validate', code: 'invalid_input' },
      extraction: { role: 'commander', provider: 'commander-provider', model: 'commander-model', calls: 0 },
    })
    expect(entries[0]).not.toHaveProperty('result')
    expect(entries[1]).toMatchObject({
      callId: 'call_validate_mismatch',
      question: '回忆',
      memories: [{ ref, content: '被改写的记忆' }],
      success: false,
      failure: { stage: 'validate', code: 'memory_content_mismatch' },
      extraction: { role: 'commander', provider: 'commander-provider', model: 'commander-model', calls: 0 },
    })
  })

  it('logs state and model-selection failures before any extraction call', async () => {
    const at = new Date(2026, 11, 23, 10, 34, 0)
    const stateRoot = mkdtempSync(join(tmpdir(), 'arch-recall-log-state-'))
    roots.push(stateRoot)
    const stateHarness = createRecallLogHarness({ root: stateRoot, state: null, now: () => at })
    await expect(stateHarness.tool.execute(
      { question: '回忆', memories: [{ ref: stateHarness.refs[0]!, content: '需要召回的旧记忆' }] },
      recallToolExec(stateHarness.architect, 'call_state_fail'),
    )).rejects.toThrow('architect has no bound commander')
    expect(stateHarness.streamRequests).toHaveLength(0)
    const stateRaw = readFileSync(recallLogFilePath(stateHarness.logDirectory, at), 'utf8')
    expect(stateRaw).not.toContain('architect has no bound commander')
    const stateEntry = readRecallLogEntries(stateHarness.logDirectory, at)[0]!
    expect(stateEntry).toMatchObject({
      sessionId: 'session-recall',
      callId: 'call_state_fail',
      success: false,
      failure: { stage: 'model', code: 'model_unavailable' },
      extraction: { role: 'commander', calls: 0 },
    })
    expect(stateEntry.extraction).not.toHaveProperty('provider')
    expect(stateEntry.extraction).not.toHaveProperty('model')

    const modelRoot = mkdtempSync(join(tmpdir(), 'arch-recall-log-model-'))
    roots.push(modelRoot)
    const modelHarness = createRecallLogHarness({ root: modelRoot, liveCommander: false, now: () => at })
    await expect(modelHarness.tool.execute(
      { question: '回忆', memories: [{ ref: modelHarness.refs[0]!, content: '需要召回的旧记忆' }] },
      recallToolExec(modelHarness.architect, 'call_model_fail'),
    )).rejects.toThrow('commander has no persisted model selection')
    expect(modelHarness.streamRequests).toHaveLength(0)
    const modelRaw = readFileSync(recallLogFilePath(modelHarness.logDirectory, at), 'utf8')
    expect(modelRaw).not.toContain('commander has no persisted model selection')
    const modelEntry = readRecallLogEntries(modelHarness.logDirectory, at)[0]!
    expect(modelEntry).toMatchObject({
      callId: 'call_model_fail',
      success: false,
      failure: { stage: 'model', code: 'model_unavailable' },
      extraction: { role: 'commander', calls: 0 },
    })
    expect(modelEntry.extraction).not.toHaveProperty('provider')
    expect(modelEntry.extraction).not.toHaveProperty('model')
  })

  it('logs read failures without leaking the original read error', async () => {
    const root = mkdtempSync(join(tmpdir(), 'arch-recall-log-read-'))
    roots.push(root)
    const at = new Date(2026, 11, 23, 10, 35, 0)
    const readError = new Error('读取原文失败 secret-read-detail-4242')
    const harness = createRecallLogHarness({
      root,
      now: () => at,
      observe: async () => { throw readError },
    })
    await expect(harness.tool.execute(
      { question: '回忆', memories: [{ ref: harness.refs[0]!, content: '需要召回的旧记忆' }] },
      recallToolExec(harness.architect, 'call_read_fail'),
    )).rejects.toBe(readError)
    expect(harness.streamRequests).toHaveLength(0)
    const raw = readFileSync(recallLogFilePath(harness.logDirectory, at), 'utf8')
    expect(raw).not.toContain('secret-read-detail-4242')
    expect(raw).not.toContain('读取原文失败')
    expect(raw).not.toContain('Error:')
    const entry = readRecallLogEntries(harness.logDirectory, at)[0]!
    expect(entry).toMatchObject({
      callId: 'call_read_fail',
      success: false,
      failure: { stage: 'read', code: 'source_unavailable' },
      extraction: { role: 'commander', provider: 'commander-provider', model: 'commander-model', calls: 0 },
    })
  })

  it('logs extraction failures with a safe code and rethrows the exact original error', async () => {
    const root = mkdtempSync(join(tmpdir(), 'arch-recall-log-extract-'))
    roots.push(root)
    const at = new Date(2026, 11, 23, 10, 36, 0)
    const upstreamError = new Error('上游响应 secret-upstream-token-777')
    const harness = createRecallLogHarness({
      root,
      now: () => at,
      stream: () => { throw upstreamError },
    })
    await expect(harness.tool.execute(
      { question: '回忆', memories: [{ ref: harness.refs[0]!, content: '需要召回的旧记忆' }] },
      recallToolExec(harness.architect, 'call_extract_fail'),
    )).rejects.toBe(upstreamError)
    expect(harness.streamRequests).toHaveLength(1)
    const raw = readFileSync(recallLogFilePath(harness.logDirectory, at), 'utf8')
    expect(raw).not.toContain('secret-upstream-token-777')
    expect(raw).not.toContain('上游响应')
    expect(raw).not.toContain('Error:')
    const entry = readRecallLogEntries(harness.logDirectory, at)[0]!
    expect(entry).toMatchObject({
      callId: 'call_extract_fail',
      success: false,
      failure: { stage: 'extract', code: 'extraction_failed' },
      extraction: { role: 'commander', provider: 'commander-provider', model: 'commander-model', calls: 1 },
    })
  })

  it('logs parse failures without raw model output or raw exceptions', async () => {
    const root = mkdtempSync(join(tmpdir(), 'arch-recall-log-parse-'))
    roots.push(root)
    const at = new Date(2026, 11, 23, 10, 37, 0)
    const rawOutput = 'RAW-MODEL-OUTPUT-敏感内容-8888'
    const harness = createRecallLogHarness({
      root,
      now: () => at,
      stream: () => chunks(rawOutput),
    })
    await expect(harness.tool.execute(
      { question: '回忆', memories: [{ ref: harness.refs[0]!, content: '需要召回的旧记忆' }] },
      recallToolExec(harness.architect, 'call_parse_fail'),
    )).rejects.toThrow('memory extraction response contains no JSON object')
    expect(harness.streamRequests).toHaveLength(1)
    const raw = readFileSync(recallLogFilePath(harness.logDirectory, at), 'utf8')
    expect(raw).not.toContain('RAW-MODEL-OUTPUT')
    expect(raw).not.toContain('敏感内容')
    expect(raw).not.toContain('memory extraction response contains no JSON object')
    const entry = readRecallLogEntries(harness.logDirectory, at)[0]!
    expect(entry).toMatchObject({
      callId: 'call_parse_fail',
      success: false,
      failure: { stage: 'parse', code: 'invalid_extraction_output' },
      extraction: { role: 'commander', provider: 'commander-provider', model: 'commander-model', calls: 1 },
    })
  })

  it('logs cancellation as cancel/cancelled and rethrows the original abort reason', async () => {
    const root = mkdtempSync(join(tmpdir(), 'arch-recall-log-cancel-'))
    roots.push(root)
    const at = new Date(2026, 11, 23, 10, 38, 0)
    const controller = new AbortController()
    const reason = new Error('用户取消 secret-cancel-reason-555')
    controller.abort(reason)
    const harness = createRecallLogHarness({ root, now: () => at })
    await expect(harness.tool.execute(
      { question: '回忆', memories: [{ ref: harness.refs[0]!, content: '需要召回的旧记忆' }] },
      recallToolExec(harness.architect, 'call_cancel_1', { signal: controller.signal }),
    )).rejects.toBe(reason)
    expect(harness.streamRequests).toHaveLength(0)
    const raw = readFileSync(recallLogFilePath(harness.logDirectory, at), 'utf8')
    expect(raw).not.toContain('secret-cancel-reason-555')
    expect(raw).not.toContain('用户取消')
    const entry = readRecallLogEntries(harness.logDirectory, at)[0]!
    expect(entry).toMatchObject({
      callId: 'call_cancel_1',
      success: false,
      failure: { stage: 'cancel', code: 'cancelled' },
      extraction: { role: 'commander', provider: 'commander-provider', model: 'commander-model', calls: 0 },
    })
  })

  it('keeps successful results and original failures when log writing fails', async () => {
    const root = mkdtempSync(join(tmpdir(), 'arch-recall-log-writefail-'))
    roots.push(root)
    const at = new Date(2026, 11, 23, 10, 39, 0)
    const blocked = join(root, 'blocked-log-path')
    writeFileSync(blocked, 'not a directory')

    const okHarness = createRecallLogHarness({ root: join(root, 'ok'), now: () => at, logDirectory: blocked })
    const okArgs = { question: '日志写入失败时仍应正常返回', memories: [{ ref: okHarness.refs[0]!, content: '需要召回的旧记忆' }] }
    const result = await okHarness.tool.execute(okArgs, recallToolExec(okHarness.architect, 'call_log_blocked_ok')) as { text: string; tokenCount: number; truncated: boolean; stopReason: string; irrelevantRefs: string[]; unprocessedRefs: string[] }
    expect(result).toMatchObject({
      text: '',
      tokenCount: 0,
      truncated: false,
      stopReason: 'complete',
      irrelevantRefs: [okHarness.refs[0]!],
      unprocessedRefs: [],
    })
    expect(readFileSync(blocked, 'utf8')).toBe('not a directory')

    const failure = new Error('secret-business-error-999')
    const failingHarness = createRecallLogHarness({
      root: join(root, 'fail'),
      now: () => at,
      logDirectory: blocked,
      stream: () => { throw failure },
    })
    await expect(failingHarness.tool.execute(
      { question: '日志写入失败时仍应抛原错误', memories: [{ ref: failingHarness.refs[0]!, content: '需要召回的旧记忆' }] },
      recallToolExec(failingHarness.architect, 'call_log_blocked_fail'),
    )).rejects.toBe(failure)
    expect(readFileSync(blocked, 'utf8')).toBe('not a directory')
  })

  it('splits logs by local day and prunes expired day files when the tool writes', async () => {
    const root = mkdtempSync(join(tmpdir(), 'arch-recall-log-days-'))
    roots.push(root)
    const logDirectory = join(root, 'recall_logs')
    let now = new Date(2026, 11, 23, 23, 59, 30)
    const harness = createRecallLogHarness({ root, logDirectory, now: () => now })
    mkdirSync(logDirectory, { recursive: true })
    const expired = recallLogFilePath(logDirectory, new Date(2026, 10, 23, 12))
    const boundary = recallLogFilePath(logDirectory, new Date(2026, 10, 24, 12))
    const future = recallLogFilePath(logDirectory, new Date(2026, 11, 25, 12))
    const unrelated = join(logDirectory, 'keep.txt')
    writeFileSync(expired, 'expired\n')
    writeFileSync(boundary, 'boundary\n')
    writeFileSync(future, 'future\n')
    writeFileSync(unrelated, 'keep')
    const args = { question: '跨日回忆', memories: [{ ref: harness.refs[0]!, content: '需要召回的旧记忆' }] }

    await harness.tool.execute(args, recallToolExec(harness.architect, 'call_day_1'))
    expect(existsSync(expired)).toBe(false)
    expect(existsSync(boundary)).toBe(true)
    expect(existsSync(future)).toBe(true)
    expect(existsSync(unrelated)).toBe(true)
    const day1File = recallLogFilePath(logDirectory, now)
    const day1Entries = readRecallLogEntries(logDirectory, now)
    expect(day1Entries).toHaveLength(1)
    expect(day1Entries[0]).toMatchObject({ callId: 'call_day_1', timestamp: now.toISOString(), sessionId: 'session-recall' })

    now = new Date(2026, 11, 24, 0, 0, 30)
    await harness.tool.execute(args, recallToolExec(harness.architect, 'call_day_2'))
    expect(existsSync(boundary)).toBe(false)
    expect(existsSync(unrelated)).toBe(true)
    expect(readFileSync(day1File, 'utf8').trimEnd().split('\n')).toHaveLength(1)
    const day2Entries = readRecallLogEntries(logDirectory, now)
    expect(day2Entries).toHaveLength(1)
    expect(day2Entries[0]).toMatchObject({ callId: 'call_day_2', timestamp: now.toISOString(), sessionId: 'session-recall' })
    if (process.platform !== 'win32') {
      expect(statSync(logDirectory).mode & 0o777).toBe(0o700)
      expect(statSync(recallLogFilePath(logDirectory, now)).mode & 0o777).toBe(0o600)
    }
  })

  it('appends sequential and concurrent calls as intact JSON lines across sessions', async () => {
    const root = mkdtempSync(join(tmpdir(), 'arch-recall-log-concurrent-'))
    roots.push(root)
    const at = new Date(2026, 11, 23, 12, 0, 0)
    const logDirectory = join(root, 'shared_recall_logs')
    const harnessA = createRecallLogHarness({ root: join(root, 'a'), sessionId: 'session-a', logDirectory, now: () => at })
    const harnessB = createRecallLogHarness({ root: join(root, 'b'), sessionId: 'session-b', logDirectory, now: () => at })
    const argsFor = (harness: ReturnType<typeof createRecallLogHarness>, question: string) => ({
      question,
      memories: [{ ref: harness.refs[0]!, content: '需要召回的旧记忆' }],
    })

    await harnessA.tool.execute(argsFor(harnessA, '顺序\n回忆'), recallToolExec(harnessA.architect, 'call_seq_1'))
    await Promise.all([
      harnessA.tool.execute(argsFor(harnessA, '来自 A 的并发一'), recallToolExec(harnessA.architect, 'call_con_a')),
      harnessB.tool.execute(argsFor(harnessB, '来自 B 的并发一'), recallToolExec(harnessB.architect, 'call_con_b')),
      harnessB.tool.execute(argsFor(harnessB, '来自 B 的并发二'), recallToolExec(harnessB.architect, 'call_con_c')),
    ])

    const raw = readFileSync(recallLogFilePath(logDirectory, at), 'utf8')
    expect(raw.endsWith('\n')).toBe(true)
    const lines = raw.trimEnd().split('\n')
    expect(lines).toHaveLength(4)
    const entries = lines.map(line => JSON.parse(line) as Record<string, any>)
    const byCall = new Map(entries.map(entry => [entry.callId, entry]))
    expect([...byCall.keys()].sort()).toEqual(['call_con_a', 'call_con_b', 'call_con_c', 'call_seq_1'])
    expect(byCall.get('call_seq_1')).toMatchObject({ sessionId: 'session-a', question: '顺序\n回忆', success: true })
    expect(byCall.get('call_con_a')).toMatchObject({ sessionId: 'session-a', success: true })
    expect(byCall.get('call_con_b')).toMatchObject({ sessionId: 'session-b', success: true })
    expect(byCall.get('call_con_c')).toMatchObject({ sessionId: 'session-b', success: true })
    expect(entries.every(entry => entry.extraction.calls === 1 && entry.extraction.role === 'commander')).toBe(true)
  })
})
