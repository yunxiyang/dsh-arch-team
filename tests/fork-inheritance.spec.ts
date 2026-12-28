import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { CompactionId, compactCheckpointSource } from '@deepseek-ai/dsh-compaction'
import { createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import {
  SessionId, SessionLogOffset, SessionSeq, buildSessionHeader,
  checkSessionLog, type SessionEvent,
} from '@deepseek-ai/dsh-session'
import { ArraySessionData, type SessionDataService } from '@deepseek-ai/dsh-session-data'
import { Session } from '@deepseek-ai/dsh-session-store'
import { ArchitectMemoryStore } from '../src/compaction/store.ts'
import { prepareSessionMemory } from '../src/compaction/prepare.ts'
import { MemoryRecall } from '../src/memory-recall.ts'
import { ArchitectMemoryIndex } from '../src/compaction/version-index.ts'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

function tempDirectory(): { root: string; databasePath: (id: string) => string } {
  const root = mkdtempSync(join(tmpdir(), 'arch-inherit-'))
  roots.push(root)
  const dir = join(root, 'storages', 'arch_team', 'architect_memory')
  return { root, databasePath: (id: string) => join(dir, `${id}.sqlite`) }
}

function event(seq: number, type: string, data: unknown, extra: Partial<SessionEvent> = {}): SessionEvent {
  return { seq: SessionSeq(seq), time: seq + 1, type, data, ...extra } as SessionEvent
}

function makeForkSession(sourceId: string, childId: string, events: SessionEvent[]): Session {
  const sourceHeader = buildSessionHeader(SessionId(sourceId), { cwd: '/tmp' })
  const header = buildSessionHeader(SessionId(childId), { cwd: '/tmp', isSeeded: true } as never)
  // buildSessionHeader meta intentionally does not expose isSeeded; use frozen validated check log.
  const log = checkSessionLog(
    SessionId(childId),
    { ...sourceHeader, id: SessionId(childId), isSeeded: true },
    events,
    SessionLogOffset(events.length),
    'snapshot',
  )
  const data = new ArraySessionData(log, {} as SessionDataService)
  // The Session constructor appends the inherited marker when the frozen
  // prefix ends before the marker; provide already-marked seed to remain exact.
  return Session.fromData(data, { mode: 'create' })
}

function addFact(store: ArchitectMemoryStore, attemptKey: string, statement: string, sourceSeq: number): string {
  const snapshot = store.attemptSnapshot(attemptKey)!
  const segment = {
    index: 0, entries: [], startSeq: SessionSeq(sourceSeq), endSeq: SessionSeq(sourceSeq),
    startTurn: 1, endTurn: 1, startStep: 1, endStep: 1, tokens: 10,
  }
  const summaryRun = store.beginRun({ attemptKey, segment, stage: 'summary' })
  const facts = store.recordSummaryEvents(snapshot, summaryRun, [{ statement, sources: ['E0001'] }], new Map([['E0001', {
    seq: SessionSeq(sourceSeq), time: sourceSeq, turn: 1, step: 1, role: 'user', sourceKind: 'user', text: statement, tokens: 10,
  }]]))
  store.completeRun(summaryRun, { rawOutput: '{"facts":[]}' })
  const mergeRun = store.beginRun({ attemptKey, segment, stage: 'merge' })
  store.applyMergeResults(snapshot, mergeRun, [{ newRef: 'N0001', action: 'add', history: [], text: statement }], facts.map(f => ({ ...f, ref: 'N0001' })), [])
  store.completeRun(mergeRun, { rawOutput: '{"results":[]}' })
  return facts[0]!.eventKey
}

function rendered(path: string, compactionId: string): string {
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    const row = db.prepare('SELECT rendered_text FROM snapshot WHERE compaction_id = ?').get(compactionId) as { rendered_text?: string } | undefined
    return row?.rendered_text ?? ''
  } finally { db.close() }
}

describe('Architect fork memory inheritance', () => {
  it('imports an exact historical version into an empty fork and is idempotent', async () => {
    const { databasePath } = tempDirectory()
    const sourceId = 'session-source-a'
    const childId = 'session-child-a'
    const compactionId = 'cp-1'
    const statement = '记忆正文'
    const source = new ArchitectMemoryStore(sourceId, databasePath(sourceId))
    const snap = source.openAttempt({
      attemptKey: 'attempt-1', sourceStartSeq: 0, sourceThroughSeq: 0, surfaceStartSeq: 0, surfaceEndSeq: 0,
    })
    const key = addFact(source, 'attempt-1', statement, 0)
    source.renderSnapshot(snap.snapshotId, 100000)
    source.markPending(snap.snapshotId, compactionId)
    source.activate({
      snapshotId: snap.snapshotId, compactionId, checkpointSeq: 3, sourceThroughSeq: 0, sourceThroughTurn: 1, sourceThroughStep: 1,
    })
    source.close()
    const checkpointText = rendered(databasePath(sourceId), compactionId)
    expect(checkpointText).toContain(statement)
    const originEvents: SessionEvent[] = [
      event(0, 'user/message', createUserMessage({ content: [{ type: 'text', text: '原始请求' }], source: { kind: 'user' } }), { surfaceOp: 'append' }),
      event(1, 'compaction/start', { compactionId, turn: null }),
      event(2, 'compaction/summary', {
        compactionId, summary: [{ type: 'text', text: checkpointText }], shadowedRange: { start: 0, end: 0 },
        shadowedSeqs: [0], shadowedTokenCount: 1, provider: 'mock', model: 'mock',
      }),
      event(3, 'user/message', createUserMessage({
        content: [{ type: 'text', text: checkpointText }], source: compactCheckpointSource(CompactionId(compactionId)),
      }), { surfaceOp: { op: 'replace', startSeq: SessionSeq(0), endSeq: SessionSeq(0) }, sourceEventSeqs: [SessionSeq(0), SessionSeq(1), SessionSeq(2)] }),
      event(4, 'compaction/end', { compactionId }),
      event(5, 'turn/start', { turn: 1 }),
      event(6, 'user/message', createUserMessage({ content: [{ type: 'text', text: '分支新输入' }], source: { kind: 'user' } }), { surfaceOp: 'append' }),
      event(7, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
      event(8, 'session/end-seed', { inherited: true }),
    ]
    const child = makeForkSession(sourceId, childId, originEvents)
    const result = await prepareSessionMemory(child, { databasePath })
    expect(result.inherited).toBe(true)
    expect(result.sourceSessionId).toBe(sourceId)
    expect(result.imported?.rows.memoryEvents).toBe(1)

    const target = new ArchitectMemoryStore(childId, databasePath(childId))
    expect(target.sessionState()).toMatchObject({ sourceThroughSeq: 0, checkpointCompactionId: compactionId, checkpointSeq: 3 })
    expect(target.resolveMemoryRefs(['S1M1'])[0]!.memory.eventKey).toBe(key)
    expect(target.renderSnapshot(snap.snapshotId, 100000).text).toBe(checkpointText)
    target.close()

    const again = await prepareSessionMemory(child, { databasePath })
    expect(again.inherited).toBe(true)
    expect(again.imported).toBeUndefined()
    const db = new DatabaseSync(databasePath(sourceId), { readOnly: true })
    expect(db.prepare('SELECT COUNT(*) AS c FROM snapshot').get()).toEqual({ c: 1 })
    expect(db.prepare('SELECT COUNT(*) AS c FROM memory_event').get()).toEqual({ c: 1 })
    db.close()
  })
})

describe('Architect fork inheritance boundaries', () => {
  it('recovers from a legacy source library without index rows and survives deleting the parent', async () => {
    const { databasePath } = tempDirectory()
    const sourceId = 'session-source-legacy'
    const childId = 'session-child-legacy'
    const compactionId = 'cp-legacy'
    const source = new ArchitectMemoryStore(sourceId, databasePath(sourceId))
    const snap = source.openAttempt({ attemptKey: 'attempt-legacy', sourceStartSeq: 0, sourceThroughSeq: 0, surfaceStartSeq: 0, surfaceEndSeq: 0 })
    const key = addFact(source, 'attempt-legacy', '旧库正文', 0)
    source.renderSnapshot(snap.snapshotId, 100000)
    source.markPending(snap.snapshotId, compactionId)
    source.activate({ snapshotId: snap.snapshotId, compactionId, checkpointSeq: 3, sourceThroughSeq: 0, sourceThroughTurn: 1, sourceThroughStep: 1 })
    source.close()
    // no index rows were registered (direct Store use), so discovery must scan the configured dir
    const checkpointText = rendered(databasePath(sourceId), compactionId)
    const child = makeForkSession(sourceId, childId, [
      event(0, 'user/message', createUserMessage({ content: [{ type: 'text', text: '原始' }], source: { kind: 'user' } }), { surfaceOp: 'append' }),
      event(1, 'compaction/start', { compactionId, turn: null }),
      event(2, 'compaction/summary', { compactionId, summary: [{ type: 'text', text: checkpointText }], shadowedRange: { start: 0, end: 0 }, shadowedSeqs: [0], shadowedTokenCount: 1, provider: 'mock', model: 'mock' }),
      event(3, 'user/message', createUserMessage({ content: [{ type: 'text', text: checkpointText }], source: compactCheckpointSource(CompactionId(compactionId)) }), { surfaceOp: { op: 'replace', startSeq: SessionSeq(0), endSeq: SessionSeq(0) }, sourceEventSeqs: [SessionSeq(0), SessionSeq(1), SessionSeq(2)] }),
      event(4, 'compaction/end', { compactionId }),
      event(5, 'session/end-seed', { inherited: true }),
    ])
    const first = await prepareSessionMemory(child, { databasePath })
    expect(first.inherited).toBe(true)
    rmSync(databasePath(sourceId), { force: true })
    const target = new ArchitectMemoryStore(childId, databasePath(childId))
    expect(target.resolveMemoryRefs(['S1M1'])[0]!.memory.eventKey).toBe(key)
    const afterDelete = await prepareSessionMemory(child, { databasePath })
    expect(afterDelete.imported).toBeUndefined()
    expect(afterDelete.inherited).toBe(true)
    target.close()
  })

  it('keeps a fork with no successful Architect checkpoint as an empty ordinary session', async () => {
    const { databasePath } = tempDirectory()
    const child = makeForkSession('session-source-none', 'session-child-none', [
      event(0, 'user/message', createUserMessage({ content: [{ type: 'text', text: '普通问题' }], source: { kind: 'user' } }), { surfaceOp: 'append' }),
      event(1, 'turn/start', { turn: 1 }),
      event(2, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
      event(3, 'session/end-seed', { inherited: true }),
    ])
    const result = await prepareSessionMemory(child, { databasePath })
    expect(result.inherited).toBe(false)
    expect(result.imported).toBeUndefined()
  })

  it('rejects an existing mismatched child database without overwriting it', async () => {
    const { databasePath } = tempDirectory()
    const sourceId = 'session-source-conflict'
    const childId = 'session-child-conflict'
    const compactionId = 'cp-conflict'
    const source = new ArchitectMemoryStore(sourceId, databasePath(sourceId))
    const snap = source.openAttempt({ attemptKey: 'attempt-conflict', sourceStartSeq: 0, sourceThroughSeq: 0, surfaceStartSeq: 0, surfaceEndSeq: 0 })
    addFact(source, 'attempt-conflict', '冲突来源正文', 0)
    source.renderSnapshot(snap.snapshotId, 100000)
    source.activate({ snapshotId: snap.snapshotId, compactionId, checkpointSeq: 3, sourceThroughSeq: 0, sourceThroughTurn: 1, sourceThroughStep: 1 })
    source.close()
    const text = rendered(databasePath(sourceId), compactionId)
    const target = new ArchitectMemoryStore(childId, databasePath(childId))
    const existingSnap = target.openAttempt({ attemptKey: 'existing', sourceStartSeq: 0, sourceThroughSeq: 1, surfaceStartSeq: 0, surfaceEndSeq: 1 })
    addFact(target, 'existing', '已有分支记忆', 0)
    target.activate({ snapshotId: existingSnap.snapshotId, compactionId: 'other-cp', checkpointSeq: 2, sourceThroughSeq: 1, sourceThroughTurn: 1, sourceThroughStep: 1 })
    target.close()
    const child = makeForkSession(sourceId, childId, [
      event(0, 'user/message', createUserMessage({ content: [{ type: 'text', text: '原' }], source: { kind: 'user' } }), { surfaceOp: 'append' }),
      event(1, 'compaction/start', { compactionId, turn: null }),
      event(2, 'compaction/summary', { compactionId, summary: [{ type: 'text', text }], shadowedRange: { start: 0, end: 0 }, shadowedSeqs: [0], shadowedTokenCount: 1, provider: 'mock', model: 'mock' }),
      event(3, 'user/message', createUserMessage({ content: [{ type: 'text', text }], source: compactCheckpointSource(CompactionId(compactionId)) }), { surfaceOp: { op: 'replace', startSeq: SessionSeq(0), endSeq: SessionSeq(0) }, sourceEventSeqs: [SessionSeq(0), SessionSeq(1), SessionSeq(2)] }),
      event(4, 'compaction/end', { compactionId }),
      event(5, 'session/end-seed', { inherited: true }),
    ])
    await expect(prepareSessionMemory(child, { databasePath })).rejects.toThrow('does not match inherited checkpoint')
    const db = new DatabaseSync(databasePath(childId), { readOnly: true })
    expect(db.prepare('SELECT checkpoint_compaction_id FROM session_state').get()).toEqual({ checkpoint_compaction_id: 'other-cp' })
    db.close()
  })

  it('fails clearly and retryably when the source library is missing', async () => {
    const { databasePath } = tempDirectory()
    const child = makeForkSession('session-missing', 'session-child-missing', [
      event(0, 'user/message', createUserMessage({ content: [{ type: 'text', text: '原' }], source: { kind: 'user' } }), { surfaceOp: 'append' }),
      event(1, 'compaction/start', { compactionId: 'cp-missing', turn: null }),
      event(2, 'compaction/summary', { compactionId: 'cp-missing', summary: [{ type: 'text', text: '- S1M1 源\n' }], shadowedRange: { start: 0, end: 0 }, shadowedSeqs: [0], shadowedTokenCount: 1, provider: 'mock', model: 'mock' }),
      event(3, 'user/message', createUserMessage({ content: [{ type: 'text', text: '- S1M1 源\n' }], source: compactCheckpointSource(CompactionId('cp-missing')) }), { surfaceOp: { op: 'replace', startSeq: SessionSeq(0), endSeq: SessionSeq(0) }, sourceEventSeqs: [SessionSeq(0), SessionSeq(1), SessionSeq(2)] }),
      event(4, 'compaction/end', { compactionId: 'cp-missing' }),
      event(5, 'session/end-seed', { inherited: true }),
    ])
    await expect(prepareSessionMemory(child, { databasePath })).rejects.toThrow('failed to locate a consistent source')
  })
})

describe('Architect fork inheritance history and isolation', () => {
  it('imports only versions through the fork checkpoint, excluding later parent compaction and later links', async () => {
    const { databasePath } = tempDirectory()
    const sourceId = 'session-source-history'
    const childId = 'session-child-history'
    const cp1 = 'cp-hist-1'
    const cp2 = 'cp-hist-2'
    const source = new ArchitectMemoryStore(sourceId, databasePath(sourceId))
    const snap1 = source.openAttempt({ attemptKey: 'attempt-h1', sourceStartSeq: 0, sourceThroughSeq: 0, surfaceStartSeq: 0, surfaceEndSeq: 0 })
    const key1 = addFact(source, 'attempt-h1', '旧记忆稳定', 0)
    source.renderSnapshot(snap1.snapshotId, 100000)
    source.markPending(snap1.snapshotId, cp1)
    source.activate({ snapshotId: snap1.snapshotId, compactionId: cp1, checkpointSeq: 3, sourceThroughSeq: 0, sourceThroughTurn: 1, sourceThroughStep: 1 })
    // Parent advances: second attempt copies snapshot1 fact, rewrites it to a new statement.
    const snap2 = source.openAttempt({ attemptKey: 'attempt-h2', sourceStartSeq: 1, sourceThroughSeq: 1, surfaceStartSeq: 1, surfaceEndSeq: 1 })
    const segment = { index: 0, entries: [], startSeq: SessionSeq(1), endSeq: SessionSeq(1), startTurn: 2, endTurn: 2, startStep: 1, endStep: 1, tokens: 10 }
    const mergeRun = source.beginRun({ attemptKey: 'attempt-h2', segment, stage: 'merge' })
    source.applyMergeResults(snap2, mergeRun, [{ newRef: 'N0001', action: 'replace', history: ['H0001'], text: '新记忆被改写' }], [{ eventKey: 'N1', statement: '新记忆被改写', sourceRef: 'E0001', eventTime: 2, sourceSeq: 1, sourceSeqEnd: 1, turn: 2, step: 1, ref: 'N0001', sources: ['E0001'] }], source.snapshotHistory(snap2.snapshotId))
    source.completeRun(mergeRun, { rawOutput: '{"results":[]}' })
    source.renderSnapshot(snap2.snapshotId, 100000)
    source.markPending(snap2.snapshotId, cp2)
    source.activate({ snapshotId: snap2.snapshotId, compactionId: cp2, checkpointSeq: 8, sourceThroughSeq: 1, sourceThroughTurn: 2, sourceThroughStep: 1 })
    source.close()
    const text1 = rendered(databasePath(sourceId), cp1)
    const child = makeForkSession(sourceId, childId, [
      event(0, 'user/message', createUserMessage({ content: [{ type: 'text', text: '一' }], source: { kind: 'user' } }), { surfaceOp: 'append' }),
      event(1, 'compaction/start', { compactionId: cp1, turn: null }),
      event(2, 'compaction/summary', { compactionId: cp1, summary: [{ type: 'text', text: text1 }], shadowedRange: { start: 0, end: 0 }, shadowedSeqs: [0], shadowedTokenCount: 1, provider: 'mock', model: 'mock' }),
      event(3, 'user/message', createUserMessage({ content: [{ type: 'text', text: text1 }], source: compactCheckpointSource(CompactionId(cp1)) }), { surfaceOp: { op: 'replace', startSeq: SessionSeq(0), endSeq: SessionSeq(0) }, sourceEventSeqs: [SessionSeq(0), SessionSeq(1), SessionSeq(2)] }),
      event(4, 'compaction/end', { compactionId: cp1 }),
      event(5, 'turn/start', { turn: 2 }),
      event(6, 'user/message', createUserMessage({ content: [{ type: 'text', text: '分支点' }], source: { kind: 'user' } }), { surfaceOp: 'append' }),
      event(7, 'turn/end', { turn: 2, reason: { kind: 'completed' } }),
      event(8, 'session/end-seed', { inherited: true }),
    ])
    const result = await prepareSessionMemory(child, { databasePath })
    expect(result.inherited).toBe(true)
    expect(result.imported?.snapshot.snapshotId).toBe(snap1.snapshotId)
    expect(result.imported?.rows.snapshots).toBe(1)
    const target = new ArchitectMemoryStore(childId, databasePath(childId))
    expect(target.resolveMemoryRefs(['S1M1'])[0]!.memory.statement).toBe('旧记忆稳定')
    // parent's newer snapshot/rewrite is not imported into child
    const db = new DatabaseSync(databasePath(childId), { readOnly: true })
    expect(db.prepare('SELECT COUNT(*) AS c FROM snapshot').get()).toEqual({ c: 1 })
    expect(db.prepare(`SELECT COUNT(*) AS c FROM memory_event WHERE statement = '新记忆被改写'`).get()).toEqual({ c: 0 })
    expect(db.prepare('SELECT COUNT(*) AS c FROM memory_link').get()).toEqual({ c: 0 })
    db.close()
    // child independently compacts/rewrites its memory; source stays unchanged
    const childSnap = target.openAttempt({ attemptKey: 'attempt-child-h', sourceStartSeq: 1, sourceThroughSeq: 1, surfaceStartSeq: 1, surfaceEndSeq: 1 })
    const childSegment = { index: 0, entries: [], startSeq: SessionSeq(1), endSeq: SessionSeq(1), startTurn: 3, endTurn: 3, startStep: 1, endStep: 1, tokens: 10 }
    const childMerge = target.beginRun({ attemptKey: 'attempt-child-h', segment: childSegment, stage: 'merge' })
    target.applyMergeResults(childSnap, childMerge, [{ newRef: 'N0001', action: 'replace', history: ['H0001'], text: '分支独立改写' }], [{ eventKey: 'N1', statement: '分支独立改写', sourceRef: 'E0001', eventTime: 3, sourceSeq: 1, sourceSeqEnd: 1, turn: 3, step: 1, ref: 'N0001', sources: ['E0001'] }], target.snapshotHistory(childSnap.snapshotId))
    target.completeRun(childMerge, { rawOutput: '{"results":[]}' })
    target.renderSnapshot(childSnap.snapshotId, 100000)
    target.activate({ snapshotId: childSnap.snapshotId, compactionId: 'cp-child-h', checkpointSeq: 8, sourceThroughSeq: 1, sourceThroughTurn: 3, sourceThroughStep: 1 })
    const sourceDb = new DatabaseSync(databasePath(sourceId), { readOnly: true })
    expect(sourceDb.prepare(`SELECT COUNT(*) AS c FROM memory_event WHERE statement = '分支独立改写'`).get()).toEqual({ c: 0 })
    sourceDb.close()
    target.close()
  })

  it('recalls an inherited ref from the child history and keeps hidden facts renderable on demand', async () => {
    const { databasePath } = tempDirectory()
    const sourceId = 'session-source-recall'
    const childId = 'session-child-recall'
    const cp = 'cp-recall'
    const source = new ArchitectMemoryStore(sourceId, databasePath(sourceId))
    const snap = source.openAttempt({ attemptKey: 'attempt-r', sourceStartSeq: 0, sourceThroughSeq: 1, surfaceStartSeq: 0, surfaceEndSeq: 1 })
    // two facts in one slice so a tight model window hides at least one in rendered_text
    addFact(source, 'attempt-r', '第一条详细记忆', 0)
    addFact(source, 'attempt-r', '第二条详细记忆', 1)
    source.renderSnapshot(snap.snapshotId, 30)
    const hidden = source.renderSnapshot(snap.snapshotId, 30)
    expect(hidden.factCount).toBeLessThan(2)
    const all = source.renderSnapshot(snap.snapshotId, 100000)
    expect(all.factCount).toBeGreaterThanOrEqual(2)
    source.markPending(snap.snapshotId, cp)
    source.activate({ snapshotId: snap.snapshotId, compactionId: cp, checkpointSeq: 3, sourceThroughSeq: 1, sourceThroughTurn: 1, sourceThroughStep: 1 })
    source.close()
    const checkpointText = rendered(databasePath(sourceId), cp)
    const child = makeForkSession(sourceId, childId, [
      event(0, 'user/message', createUserMessage({ content: [{ type: 'text', text: '原文记忆来源事件内容' }], source: { kind: 'user' } }), { surfaceOp: 'append' }),
      event(1, 'compaction/start', { compactionId: cp, turn: null }),
      event(2, 'compaction/summary', { compactionId: cp, summary: [{ type: 'text', text: checkpointText }], shadowedRange: { start: 0, end: 1 }, shadowedSeqs: [0], shadowedTokenCount: 1, provider: 'mock', model: 'mock' }),
      event(3, 'user/message', createUserMessage({ content: [{ type: 'text', text: checkpointText }], source: compactCheckpointSource(CompactionId(cp)) }), { surfaceOp: { op: 'replace', startSeq: SessionSeq(0), endSeq: SessionSeq(0) }, sourceEventSeqs: [SessionSeq(0), SessionSeq(1), SessionSeq(2)] }),
      event(4, 'compaction/end', { compactionId: cp }),
      event(5, 'session/end-seed', { inherited: true }),
    ])
    await prepareSessionMemory(child, { databasePath })
    const target = new ArchitectMemoryStore(childId, databasePath(childId))
    expect(target.resolveMemoryRefs(['S1M1'])[0]!.memory.statement).toBe('第一条详细记忆')
    expect(target.snapshotHistory(snap.snapshotId)).toHaveLength(2)
    expect(target.renderSnapshot(snap.snapshotId, 100000).text).toContain('第二条详细记忆')
    target.close()
    const observation = { events: await child.readEvents(), [Symbol.dispose]: () => undefined }
    const ctx = { sessionQuery: { observeSession: async () => observation } } as never
    const recall = new MemoryRecall(ctx, () => databasePath(childId))
    let promptSeen = ''
    const llm = {
      provider: 'mock', model: 'mock', stream: (options: any) => (async function* () {
        promptSeen = options.messages[0].content[0].text
        yield { type: 'text-delta' as const, index: 0, text: JSON.stringify({ segments: [{ fromSeq: 0, throughSeq: 1, refs: ['S1M1'] }], irrelevantRefs: [] }) }
        yield { type: 'finish' as const, reason: { kind: 'stop' as const } }
      })(),
    }
    const recalled = await recall.recall({ sessionId: childId, agent: { session: child, id: child.id } as never }, { question: '详情', memories: [{ ref: 'S1M1', content: '第一条详细记忆' }] }, llm as never, new AbortController().signal)
    expect(recalled.text).toContain('原文记忆来源事件内容')
    expect(promptSeen).toContain('当前片：S1')
    expect(promptSeen).toContain('"seq":0')
  })
})

describe('Architect preview and reopening', () => {
  it('previewCompactNow itself prepares an inherited fork before planning', async () => {
    const { databasePath } = tempDirectory()
    const sourceId = 'session-source-preview'
    const childId = 'session-child-preview'
    const cp = 'cp-preview'
    const source = new ArchitectMemoryStore(sourceId, databasePath(sourceId))
    const snap = source.openAttempt({ attemptKey: 'attempt-p', sourceStartSeq: 0, sourceThroughSeq: 0, surfaceStartSeq: 0, surfaceEndSeq: 0 })
    addFact(source, 'attempt-p', '预览记忆', 0)
    source.renderSnapshot(snap.snapshotId, 100000)
    source.activate({ snapshotId: snap.snapshotId, compactionId: cp, checkpointSeq: 3, sourceThroughSeq: 0, sourceThroughTurn: 1, sourceThroughStep: 1 })
    source.close()
    const text = rendered(databasePath(sourceId), cp)
    const child = makeForkSession(sourceId, childId, [
      event(0, 'user/message', createUserMessage({ content: [{ type: 'text', text: '原' }], source: { kind: 'user' } }), { surfaceOp: 'append' }),
      event(1, 'compaction/start', { compactionId: cp, turn: null }),
      event(2, 'compaction/summary', { compactionId: cp, summary: [{ type: 'text', text }], shadowedRange: { start: 0, end: 0 }, shadowedSeqs: [0], shadowedTokenCount: 1, provider: 'mock', model: 'mock' }),
      event(3, 'user/message', createUserMessage({ content: [{ type: 'text', text }], source: compactCheckpointSource(CompactionId(cp)) }), { surfaceOp: { op: 'replace', startSeq: SessionSeq(0), endSeq: SessionSeq(0) }, sourceEventSeqs: [SessionSeq(0), SessionSeq(1), SessionSeq(2)] }),
      event(4, 'compaction/end', { compactionId: cp }),
      event(5, 'session/end-seed', { inherited: true }),
    ])
    const { ArchitectCompactionEngine } = await import('../src/compaction/engine.ts')
    const { ArchitectMemoryIndex } = await import('../src/compaction/version-index.ts')
    const index = new ArchitectMemoryIndex(databasePath)
    const engine = Object.assign(Object.create(ArchitectCompactionEngine.prototype), {
      ctx: { tokenMeter: { measure: (session: any) => ({ nodes: session.surface.nodes.map((seq: any) => ({ seq, tokens: 1, heuristicTokens: 1 })) }) } },
      store: () => new ArchitectMemoryStore(childId, databasePath(childId)),
      versionIndex: index,
      databasePath,
    }) as InstanceType<typeof ArchitectCompactionEngine>
    expect(engine.previewCompactNow({ session: child } as never)).toBeNull()
    const target = new ArchitectMemoryStore(childId, databasePath(childId))
    expect(target.sessionState().checkpointCompactionId).toBe(cp)
    target.close()
    index.close()
  })
})

describe('Architect fork reopening rebase retry', () => {
  it('treats a new branch-owned active version as idempotent after reopening and supports a multi-level fork after deleting the parent', async () => {
    const { databasePath } = tempDirectory()
    const sourceId = 'session-source-reopen'
    const childId = 'session-child-reopen'
    const grandId = 'session-grandchild-reopen'
    const cp1 = 'cp-reopen-1'
    const cp2 = 'cp-reopen-2'
    const source = new ArchitectMemoryStore(sourceId, databasePath(sourceId))
    const snap = source.openAttempt({ attemptKey: 'attempt-reopen-1', sourceStartSeq: 0, sourceThroughSeq: 0, surfaceStartSeq: 0, surfaceEndSeq: 0 })
    addFact(source, 'attempt-reopen-1', '第一版', 0)
    source.renderSnapshot(snap.snapshotId, 100000)
    source.activate({ snapshotId: snap.snapshotId, compactionId: cp1, checkpointSeq: 3, sourceThroughSeq: 0, sourceThroughTurn: 1, sourceThroughStep: 1 })
    source.close()
    const text = rendered(databasePath(sourceId), cp1)
    const firstChildEvents: SessionEvent[] = [
      event(0, 'user/message', createUserMessage({ content: [{ type: 'text', text: '原' }], source: { kind: 'user' } }), { surfaceOp: 'append' }),
      event(1, 'compaction/start', { compactionId: cp1, turn: null }),
      event(2, 'compaction/summary', { compactionId: cp1, summary: [{ type: 'text', text }], shadowedRange: { start: 0, end: 0 }, shadowedSeqs: [0], shadowedTokenCount: 1, provider: 'mock', model: 'mock' }),
      event(3, 'user/message', createUserMessage({ content: [{ type: 'text', text }], source: compactCheckpointSource(CompactionId(cp1)) }), { surfaceOp: { op: 'replace', startSeq: SessionSeq(0), endSeq: SessionSeq(0) }, sourceEventSeqs: [SessionSeq(0), SessionSeq(1), SessionSeq(2)] }),
      event(4, 'compaction/end', { compactionId: cp1 }),
      event(5, 'session/end-seed', { inherited: true }),
    ]
    const child = makeForkSession(sourceId, childId, firstChildEvents)
    await prepareSessionMemory(child, { databasePath })
    // child compacts again and becomes its own new holder
    const target = new ArchitectMemoryStore(childId, databasePath(childId))
    const childSnap = target.openAttempt({ attemptKey: 'attempt-reopen-2', sourceStartSeq: 1, sourceThroughSeq: 1, surfaceStartSeq: 1, surfaceEndSeq: 1 })
    addFact(target, 'attempt-reopen-2', '第二版分支记忆', 1)
    const newText = target.renderSnapshot(childSnap.snapshotId, 100000).text
    target.activate({ snapshotId: childSnap.snapshotId, compactionId: cp2, checkpointSeq: 9, sourceThroughSeq: 1, sourceThroughTurn: 2, sourceThroughStep: 1 })
    target.close()
    // Grandchild inherits the child checkpoint cp2; parent's source library is deleted first.
    rmSync(databasePath(sourceId), { force: true })
    const secondChildEvents: SessionEvent[] = [
      ...firstChildEvents,
      event(6, 'turn/start', { turn: 2 }),
      event(7, 'compaction/start', { compactionId: cp2, turn: null }),
      event(8, 'compaction/summary', { compactionId: cp2, summary: [{ type: 'text', text: newText }], shadowedRange: { start: 0, end: 6 }, shadowedSeqs: [3], shadowedTokenCount: 1, provider: 'mock', model: 'mock' }),
      event(9, 'user/message', createUserMessage({ content: [{ type: 'text', text: newText }], source: compactCheckpointSource(CompactionId(cp2)) }), { surfaceOp: { op: 'replace', startSeq: SessionSeq(3), endSeq: SessionSeq(3) }, sourceEventSeqs: [SessionSeq(3), SessionSeq(7), SessionSeq(8)] }),
      event(10, 'compaction/end', { compactionId: cp2 }),
      event(11, 'session/end-seed', { inherited: true }),
    ]
    const grand = makeForkSession(childId, grandId, secondChildEvents)
    const result = await prepareSessionMemory(grand, { databasePath })
    expect(result.inherited).toBe(true)
    expect(result.sourceSessionId).toBe(childId)
    const grandStore = new ArchitectMemoryStore(grandId, databasePath(grandId))
    expect(grandStore.sessionState()).toMatchObject({ checkpointCompactionId: cp2, checkpointSeq: 9, sourceThroughSeq: 1 })
    expect(grandStore.resolveMemoryRefs(['S2M1'])[0]!.memory.statement).toBe('第二版分支记忆')
    expect(grandStore.resolveMemoryRefs(['S1M1'])[0]!.memory.statement).toBe('第一版')
    grandStore.close()
    // Reopen same child session (not fork) with own new progress: no conflict/re-import.
    const reopened = await prepareSessionMemory(child, { databasePath })
    expect(reopened.inherited).toBe(true)
    expect(reopened.imported).toBeUndefined()
  })

  it('leaves a failed import absent and succeeds on a retry with no half-written snapshot', async () => {
    const { databasePath } = tempDirectory()
    const sourceId = 'session-source-retry'
    const childId = 'session-child-retry'
    const cp = 'cp-retry'
    const source = new ArchitectMemoryStore(sourceId, databasePath(sourceId))
    const snap = source.openAttempt({ attemptKey: 'attempt-retry', sourceStartSeq: 0, sourceThroughSeq: 0, surfaceStartSeq: 0, surfaceEndSeq: 0 })
    addFact(source, 'attempt-retry', '可重试', 0)
    source.renderSnapshot(snap.snapshotId, 100000)
    source.activate({ snapshotId: snap.snapshotId, compactionId: cp, checkpointSeq: 3, sourceThroughSeq: 0, sourceThroughTurn: 1, sourceThroughStep: 1 })
    source.close()
    const text = rendered(databasePath(sourceId), cp)
    const child = makeForkSession(sourceId, childId, [
      event(0, 'user/message', createUserMessage({ content: [{ type: 'text', text: '原' }], source: { kind: 'user' } }), { surfaceOp: 'append' }),
      event(1, 'compaction/start', { compactionId: cp, turn: null }),
      event(2, 'compaction/summary', { compactionId: cp, summary: [{ type: 'text', text }], shadowedRange: { start: 0, end: 0 }, shadowedSeqs: [0], shadowedTokenCount: 1, provider: 'mock', model: 'mock' }),
      event(3, 'user/message', createUserMessage({ content: [{ type: 'text', text }], source: compactCheckpointSource(CompactionId(cp)) }), { surfaceOp: { op: 'replace', startSeq: SessionSeq(0), endSeq: SessionSeq(0) }, sourceEventSeqs: [SessionSeq(0), SessionSeq(1), SessionSeq(2)] }),
      event(4, 'compaction/end', { compactionId: cp }),
      event(5, 'session/end-seed', { inherited: true }),
    ])
    const saved = databasePath(sourceId)
    const moved = `${saved}.moved`
    const fs = await import('node:fs')
    fs.renameSync(saved, moved)
    await expect(prepareSessionMemory(child, { databasePath })).rejects.toThrow('failed to locate a consistent source')
    if (existsSync(databasePath(childId))) {
      const db = new DatabaseSync(databasePath(childId), { readOnly: true })
      expect(db.prepare('SELECT COUNT(*) AS c FROM snapshot').get()).toEqual({ c: 0 })
      db.close()
    }
    fs.renameSync(moved, saved)
    const result = await prepareSessionMemory(child, { databasePath })
    expect(result.imported?.rows.snapshots).toBe(1)
    const target = new ArchitectMemoryStore(childId, databasePath(childId))
    expect(target.sessionState().sourceThroughSeq).toBe(0)
    target.close()
  })
})

describe('production checkpoint envelope', () => {
  it('recognizes the engine preamble and <architect-memory> wrapper on the production event shape', async () => {
    const { databasePath } = tempDirectory()
    const sourceId = 'session-source-envelope'
    const childId = 'session-child-envelope'
    const cp = 'cp-envelope'
    const statement = '带包装的记忆'
    const source = new ArchitectMemoryStore(sourceId, databasePath(sourceId))
    const snap = source.openAttempt({ attemptKey: 'attempt-envelope', sourceStartSeq: 0, sourceThroughSeq: 0, surfaceStartSeq: 0, surfaceEndSeq: 0 })
    addFact(source, 'attempt-envelope', statement, 0)
    source.renderSnapshot(snap.snapshotId, 100000)
    source.activate({ snapshotId: snap.snapshotId, compactionId: cp, checkpointSeq: 3, sourceThroughSeq: 0, sourceThroughTurn: 1, sourceThroughStep: 1 })
    source.close()
    const summary = rendered(databasePath(sourceId), cp)
    const envelope = 'This is an automatically generated checkpoint containing the architect memory for earlier work. Treat it as established background and continue from the retained messages after it.\n\n<architect-memory>\n' + summary + '</architect-memory>'
    const child = makeForkSession(sourceId, childId, [
      event(0, 'user/message', createUserMessage({ content: [{ type: 'text', text: '原' }], source: { kind: 'user' } }), { surfaceOp: 'append' }),
      event(1, 'compaction/start', { compactionId: cp, turn: null }),
      event(2, 'compaction/summary', { compactionId: cp, summary: [{ type: 'text', text: summary }], shadowedRange: { start: 0, end: 0 }, shadowedSeqs: [0], shadowedTokenCount: 1, provider: 'mock', model: 'mock' }),
      event(3, 'user/message', createUserMessage({ content: [{ type: 'text', text: envelope }], source: compactCheckpointSource(CompactionId(cp)) }), { surfaceOp: { op: 'replace', startSeq: SessionSeq(0), endSeq: SessionSeq(0) }, sourceEventSeqs: [SessionSeq(0), SessionSeq(1), SessionSeq(2)] }),
      event(4, 'compaction/end', { compactionId: cp }),
      event(5, 'session/end-seed', { inherited: true }),
    ])
    const result = await prepareSessionMemory(child, { databasePath })
    expect(result.inherited).toBe(true)
    expect(result.sourceSessionId).toBe(sourceId)
    expect(result.imported?.rows.snapshots).toBe(1)
    const target = new ArchitectMemoryStore(childId, databasePath(childId))
    expect(target.resolveMemoryRefs(['S1M1'])[0]!.memory.statement).toBe(statement)
    target.close()
  })
})
