import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import type { SessionSeq } from '@deepseek-ai/dsh-session'
import type { SummaryFact, MergeResult } from './prompts.ts'
import type { SourceEntry, SourceSegment } from './source.ts'

const SCHEMA_VERSION = 2

export interface SessionStateRow {
  readonly sourceThroughSeq: number | null
  readonly sourceThroughTurn: number | null
  readonly sourceThroughStep: number | null
  readonly checkpointSeq: number | null
  readonly checkpointCompactionId: string | null
  readonly activeSnapshotId: string | null
}

export interface MemoryRow {
  readonly eventKey: string
  readonly statement: string
  readonly sourceRef: string
  readonly eventTime: number
  readonly sourceSeq: number
  readonly sourceSeqEnd: number | null
  readonly turn: number | null
  readonly step: number | null
}

export interface SnapshotRow {
  readonly snapshotId: string
  readonly sessionId: string
  readonly attemptKey: string
  readonly status: string
  readonly compactionId: string | null
  readonly sourceStartSeq: number
  readonly sourceThroughSeq: number
  readonly surfaceStartSeq: number
  readonly surfaceEndSeq: number
  readonly sliceNumber: number
  readonly renderedText: string | null
  readonly tokenCount: number | null
  readonly factCount: number | null
}

export interface ResolvedMemoryRef {
  readonly ref: string
  readonly sliceNumber: number
  readonly memberNumber: number
  readonly memory: MemoryRow
  readonly snapshot: SnapshotRow
}

export interface SnapshotSlice {
  readonly snapshot: SnapshotRow
  readonly sliceNumber: number
  readonly members: readonly (MemoryRow & { readonly ref: string })[]
  readonly text: string
}

export interface CompactionSegmentRange {
  readonly sliceNumber: number
  readonly attemptKey: string
  readonly segmentIndex: number
  readonly startSeq: number
  readonly endSeq: number
}

export interface MemoryReferenceEntry {
  readonly ref: string
  readonly sliceNumber: number
  readonly memberNumber: number
  readonly memory: MemoryRow
}

export interface SegmentStateRow {
  readonly runId: string
  readonly status: string
  readonly applied: number
  readonly windowIndex: number | null
}

export interface RecordedFact extends MemoryRow {
  readonly ref: string
  readonly sources: readonly string[]
}

export function defaultDatabasePath(sessionId: string): string {
  const root = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  return join(root, 'storages', 'arch_team', 'architect_memory', `${sessionId}.sqlite`)
}

export function memoryDatabaseDirectory(): string {
  const root = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  return join(root, 'storages', 'arch_team', 'architect_memory')
}

function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' ? value : null
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' ? value : null
}

function rowSessionState(value: unknown): SessionStateRow | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  const row = value as Record<string, unknown>
  return {
    sourceThroughSeq: numberOrNull(row.source_through_seq),
    sourceThroughTurn: numberOrNull(row.source_through_turn),
    sourceThroughStep: numberOrNull(row.source_through_step),
    checkpointSeq: numberOrNull(row.checkpoint_seq),
    checkpointCompactionId: stringOrNull(row.checkpoint_compaction_id),
    activeSnapshotId: stringOrNull(row.active_snapshot_id),
  }
}

function rowSnapshot(value: unknown): SnapshotRow | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  const row = value as Record<string, unknown>
  if (typeof row.snapshot_id !== 'string' || typeof row.session_id !== 'string'
    || typeof row.attempt_key !== 'string' || typeof row.status !== 'string'
    || typeof row.source_start_seq !== 'number' || typeof row.source_through_seq !== 'number'
    || typeof row.surface_start_seq !== 'number' || typeof row.surface_end_seq !== 'number'
    || typeof row.slice_number !== 'number') {
    throw new Error('architect memory snapshot row is malformed')
  }
  return {
    snapshotId: row.snapshot_id,
    sessionId: row.session_id,
    attemptKey: row.attempt_key,
    status: row.status,
    compactionId: stringOrNull(row.compaction_id),
    sourceStartSeq: row.source_start_seq,
    sourceThroughSeq: row.source_through_seq,
    surfaceStartSeq: row.surface_start_seq,
    surfaceEndSeq: row.surface_end_seq,
    sliceNumber: row.slice_number,
    renderedText: stringOrNull(row.rendered_text),
    tokenCount: numberOrNull(row.token_count),
    factCount: numberOrNull(row.fact_count),
  }
}

function rowMemory(value: unknown): MemoryRow {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('architect memory event row is malformed')
  }
  const row = value as Record<string, unknown>
  if (typeof row.event_key !== 'string' || typeof row.statement !== 'string'
    || typeof row.source_ref !== 'string' || typeof row.event_time !== 'number'
    || typeof row.source_seq !== 'number') {
    throw new Error('architect memory event row is malformed')
  }
  return {
    eventKey: row.event_key,
    statement: row.statement,
    sourceRef: row.source_ref,
    eventTime: row.event_time,
    sourceSeq: row.source_seq,
    sourceSeqEnd: numberOrNull(row.source_seq_end) ?? row.source_seq,
    turn: numberOrNull(row.turn),
    step: numberOrNull(row.step),
  }
}

function rowSegmentState(value: unknown): SegmentStateRow | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const row = value as Record<string, unknown>
  if (typeof row.run_id !== 'string' || typeof row.status !== 'string'
    || typeof row.applied !== 'number') {
    throw new Error('architect compaction run row is malformed')
  }
  return {
    runId: row.run_id,
    status: row.status,
    applied: row.applied,
    windowIndex: numberOrNull(row.window_index),
  }
}

function now(): number {
  return Date.now()
}

function tokensOf(statement: string): number {
  return Math.ceil((statement.length + 3) / 2) + 8
}

export class ArchitectMemoryStore {
  private readonly db: DatabaseSync
  readonly sessionId: string
  readonly path: string

  constructor(
    sessionId: string,
    path: string,
    private readonly onVersionActivated?: (entry: { readonly compactionId: string; readonly sessionId: string; readonly snapshotId: string; readonly checkpointSeq: number; readonly sourceThroughSeq: number }) => void,
  ) {
    this.sessionId = sessionId
    this.path = path
    mkdirSync(dirname(path), { recursive: true })
    this.db = new DatabaseSync(path)
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS session_state (
        session_id TEXT PRIMARY KEY,
        source_through_seq INTEGER,
        source_through_turn INTEGER,
        source_through_step INTEGER,
        checkpoint_seq INTEGER,
        checkpoint_compaction_id TEXT,
        active_snapshot_id TEXT,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS snapshot (
        snapshot_id TEXT PRIMARY KEY,
        slice_number INTEGER,
        session_id TEXT NOT NULL,
        attempt_key TEXT NOT NULL,
        status TEXT NOT NULL,
        compaction_id TEXT,
        source_start_seq INTEGER NOT NULL,
        source_through_seq INTEGER NOT NULL,
        surface_start_seq INTEGER NOT NULL,
        surface_end_seq INTEGER NOT NULL,
        checkpoint_seq INTEGER,
        rendered_text TEXT,
        token_count INTEGER,
        fact_count INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS snapshot_attempt
        ON snapshot(session_id, attempt_key);
      CREATE INDEX IF NOT EXISTS snapshot_compaction
        ON snapshot(session_id, compaction_id, status);
      CREATE TABLE IF NOT EXISTS snapshot_member (
        snapshot_id TEXT NOT NULL,
        event_key TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (snapshot_id, event_key)
      );
      CREATE TABLE IF NOT EXISTS memory_event (
        event_key TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        statement TEXT NOT NULL,
        event_time INTEGER NOT NULL,
        turn INTEGER,
        step INTEGER,
        source_seq INTEGER NOT NULL,
        source_seq_end INTEGER,
        source_ref TEXT NOT NULL,
        run_id TEXT NOT NULL,
        window_index INTEGER NOT NULL DEFAULT 0,
        kind TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS memory_event_session_time
        ON memory_event(session_id, event_time, source_seq);
      CREATE TABLE IF NOT EXISTS memory_link (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        from_event_key TEXT NOT NULL,
        to_event_key TEXT NOT NULL,
        relation TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS compaction_run (
        run_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        attempt_key TEXT NOT NULL,
        segment_index INTEGER NOT NULL,
        window_index INTEGER,
        stage TEXT NOT NULL,
        status TEXT NOT NULL,
        applied INTEGER NOT NULL DEFAULT 0,
        raw_output TEXT,
        error TEXT,
        input_tokens INTEGER,
        output_tokens INTEGER,
        segment_start_seq INTEGER NOT NULL,
        segment_end_seq INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS compaction_run_attempt
        ON compaction_run(attempt_key, segment_index, stage, created_at);
    `)
    this.ensureColumn('memory_event', 'window_index', 'INTEGER NOT NULL DEFAULT 0')
    this.ensureColumn('memory_event', 'source_seq_end', 'INTEGER')
    this.ensureColumn('snapshot', 'slice_number', 'INTEGER')
    const slices = this.db.prepare(`
      SELECT snapshot_id FROM snapshot
      WHERE session_id = ? AND (slice_number IS NULL OR slice_number <= 0)
      ORDER BY created_at ASC, snapshot_id ASC
    `).all(this.sessionId) as Array<{ snapshot_id: string }>
    if (slices.length > 0) {
      const last = this.db.prepare('SELECT COALESCE(MAX(slice_number), 0) AS n FROM snapshot WHERE session_id = ?')
        .get(this.sessionId) as { n: number }
      this.db.exec('BEGIN IMMEDIATE')
      try {
        for (const [index, slice] of slices.entries()) this.assignSliceNumbers(slice.snapshot_id, last.n + index + 1, 1)
        this.db.exec('COMMIT')
      } catch (error) {
        this.db.exec('ROLLBACK')
        throw error
      }
    }
    this.ensureColumn('compaction_run', 'window_index', 'INTEGER')
    this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
    this.db.prepare(`
      INSERT INTO session_state (session_id, updated_at)
      VALUES (?, ?)
      ON CONFLICT(session_id) DO NOTHING
    `).run(sessionId, now())
  }

  close(): void {
    this.db.close()
  }

  private ensureColumn(table: 'memory_event' | 'compaction_run' | 'snapshot' | 'snapshot_member', name: string, definition: string): void {
    const columns = this.db.prepare(`PRAGMA table_info(${table})`).all()
    const present = columns.some(value => {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
      return (value as Record<string, unknown>).name === name
    })
    if (!present) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`)
  }

  sessionState(): SessionStateRow {
    const row = rowSessionState(this.db.prepare(`
      SELECT source_through_seq, source_through_turn, source_through_step,
             checkpoint_seq, checkpoint_compaction_id, active_snapshot_id
      FROM session_state
      WHERE session_id = ?
    `).get(this.sessionId))
    if (row === null) throw new Error(`Session ${this.sessionId}: architect memory state is missing`)
    return row
  }

  openAttempt(input: {
    readonly attemptKey: string
    readonly sourceStartSeq: number
    readonly sourceThroughSeq: number
    readonly surfaceStartSeq: number
    readonly surfaceEndSeq: number
  }): SnapshotRow {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const exact = rowSnapshot(this.db.prepare(`
        SELECT snapshot_id, slice_number, session_id, attempt_key, status, compaction_id,
               source_start_seq, source_through_seq, surface_start_seq, surface_end_seq,
               rendered_text, token_count, fact_count
        FROM snapshot
        WHERE session_id = ? AND attempt_key = ?
      `).get(this.sessionId, input.attemptKey))
      if (exact !== null) {
        if (exact.sliceNumber <= 0) this.assignSliceNumbers(exact.snapshotId, (this.db.prepare('SELECT COALESCE(MAX(slice_number), 0) AS n FROM snapshot WHERE session_id = ?').get(this.sessionId) as { n: number }).n + 1, 1)
        this.db.prepare(`
          UPDATE snapshot
          SET source_through_seq = MAX(source_through_seq, ?),
              surface_end_seq = MAX(surface_end_seq, ?),
              updated_at = ?
          WHERE snapshot_id = ?
        `).run(input.sourceThroughSeq, input.surfaceEndSeq, now(), exact.snapshotId)
        this.db.exec('COMMIT')
        const updated = this.snapshotById(exact.snapshotId)
        if (updated === null) throw new Error(`Session ${this.sessionId}: missing attempted snapshot`)
        return updated
      }

      const state = this.sessionState()
      const snapshotId = randomUUID()
      const at = now()
      const nextSlice = (this.db.prepare('SELECT COALESCE(MAX(slice_number), 0) AS n FROM snapshot WHERE session_id = ?').get(this.sessionId) as { n: number }).n + 1
      this.db.prepare(`
        INSERT INTO snapshot (
          snapshot_id, slice_number, session_id, attempt_key, status,
          source_start_seq, source_through_seq, surface_start_seq, surface_end_seq,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, 'staged', ?, ?, ?, ?, ?, ?)
      `).run(
        snapshotId,
        nextSlice,
        this.sessionId,
        input.attemptKey,
        input.sourceStartSeq,
        input.sourceThroughSeq,
        input.surfaceStartSeq,
        input.surfaceEndSeq,
        at,
        at,
      )
      if (state.activeSnapshotId !== null) {
        this.db.prepare(`
          INSERT INTO snapshot_member (snapshot_id, event_key, created_at)
          SELECT ?, event_key, ? FROM snapshot_member WHERE snapshot_id = ?
        `).run(snapshotId, at, state.activeSnapshotId)
      }
      this.db.exec('COMMIT')
      const created = this.snapshotById(snapshotId)
      if (created === null) throw new Error(`Session ${this.sessionId}: failed to create memory snapshot`)
      return created
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  private snapshotById(snapshotId: string): SnapshotRow | null {
    return rowSnapshot(this.db.prepare(`
      SELECT snapshot_id, slice_number, session_id, attempt_key, status, compaction_id,
             source_start_seq, source_through_seq, surface_start_seq, surface_end_seq,
             rendered_text, token_count, fact_count
      FROM snapshot
      WHERE snapshot_id = ?
    `).get(snapshotId))
  }

  segmentState(attemptKey: string, segmentIndex: number, stage: 'summary' | 'merge'): SegmentStateRow | undefined {
    return rowSegmentState(this.db.prepare(`
      SELECT run_id, status, applied, window_index
      FROM compaction_run
      WHERE attempt_key = ? AND segment_index = ? AND stage = ?
      ORDER BY created_at DESC
      LIMIT 1
    `).get(attemptKey, segmentIndex, stage))
  }

  beginRun(input: {
    readonly attemptKey: string
    readonly segment: SourceSegment
    readonly stage: 'summary' | 'merge'
  }): string {
    const runId = randomUUID()
    const at = now()
    const prior = this.db.prepare(`
      SELECT window_index
      FROM compaction_run
      WHERE attempt_key = ? AND segment_index = ? AND window_index IS NOT NULL
      ORDER BY created_at ASC
      LIMIT 1
    `).get(input.attemptKey, input.segment.index)
    const priorWindow = prior !== null && typeof prior === 'object' && !Array.isArray(prior)
      ? numberOrNull((prior as Record<string, unknown>).window_index)
      : null
    const runMax = this.db.prepare(`
      SELECT MAX(window_index) AS window_index FROM compaction_run WHERE session_id = ?
    `).get(this.sessionId)
    const eventMax = this.db.prepare(`
      SELECT MAX(window_index) AS window_index FROM memory_event WHERE session_id = ?
    `).get(this.sessionId)
    const maxWindow = Math.max(
      runMax !== null && typeof runMax === 'object' && !Array.isArray(runMax)
        ? numberOrNull((runMax as Record<string, unknown>).window_index) ?? -1
        : -1,
      eventMax !== null && typeof eventMax === 'object' && !Array.isArray(eventMax)
        ? numberOrNull((eventMax as Record<string, unknown>).window_index) ?? -1
        : -1,
    )
    const windowIndex = priorWindow ?? maxWindow + 1
    this.db.prepare(`
      INSERT INTO compaction_run (
        run_id, session_id, attempt_key, segment_index, window_index, stage, status, applied,
        segment_start_seq, segment_end_seq, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'running', ?, ?, ?, ?, ?)
    `).run(
      runId,
      this.sessionId,
      input.attemptKey,
      input.segment.index,
      windowIndex,
      input.stage,
      0,
      input.segment.startSeq,
      input.segment.endSeq,
      at,
      at,
    )
    return runId
  }

  windowIndexForRun(runId: string): number {
    const row = this.db.prepare(`
      SELECT window_index, attempt_key, segment_index FROM compaction_run WHERE run_id = ?
    `).get(runId)
    if (row === null || typeof row !== 'object' || Array.isArray(row)) {
      throw new Error(`architect compaction run ${runId} is unavailable`)
    }
    const record = row as Record<string, unknown>
    const current = numberOrNull(record.window_index)
    if (current !== null) return current
    if (typeof record.attempt_key !== 'string' || typeof record.segment_index !== 'number') {
      throw new Error(`architect compaction run ${runId} has malformed window identity`)
    }
    const runMax = this.db.prepare(`
      SELECT MAX(window_index) AS window_index FROM compaction_run WHERE session_id = ?
    `).get(this.sessionId)
    const eventMax = this.db.prepare(`
      SELECT MAX(window_index) AS window_index FROM memory_event WHERE session_id = ?
    `).get(this.sessionId)
    const maxWindow = Math.max(
      runMax !== null && typeof runMax === 'object' && !Array.isArray(runMax)
        ? numberOrNull((runMax as Record<string, unknown>).window_index) ?? -1
        : -1,
      eventMax !== null && typeof eventMax === 'object' && !Array.isArray(eventMax)
        ? numberOrNull((eventMax as Record<string, unknown>).window_index) ?? -1
        : -1,
    )
    const allocated = maxWindow + 1
    this.db.prepare(`
      UPDATE compaction_run
      SET window_index = ?
      WHERE attempt_key = ? AND segment_index = ? AND window_index IS NULL
    `).run(allocated, record.attempt_key, record.segment_index)
    return allocated
  }

  completeRun(runId: string, reply: { readonly rawOutput: string; readonly usage?: { readonly inputTokens: number; readonly outputTokens: number } }): void {
    this.db.prepare(`
      UPDATE compaction_run
      SET status = 'completed', raw_output = ?, input_tokens = ?, output_tokens = ?, updated_at = ?
      WHERE run_id = ?
    `).run(reply.rawOutput, reply.usage?.inputTokens ?? null, reply.usage?.outputTokens ?? null, now(), runId)
  }

  failRun(runId: string, error: unknown, reply?: {
    readonly rawOutput: string
    readonly usage?: {
      readonly inputTokens: number
      readonly outputTokens: number
    }
  }): void {
    this.db.prepare(`
      UPDATE compaction_run
      SET status = 'failed', error = ?, raw_output = ?, input_tokens = ?, output_tokens = ?, updated_at = ?
      WHERE run_id = ?
    `).run(
      error instanceof Error ? error.message : String(error),
      reply?.rawOutput ?? null,
      reply?.usage?.inputTokens ?? null,
      reply?.usage?.outputTokens ?? null,
      now(),
      runId,
    )
  }

  recordSummaryEvents(
    snapshot: SnapshotRow,
    runId: string,
    facts: readonly SummaryFact[],
    sources: ReadonlyMap<string, SourceEntry>,
  ): RecordedFact[] {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const recorded: RecordedFact[] = []
      const at = now()
      const windowIndex = this.windowIndexForRun(runId)
      for (const fact of facts) {
        const sourceEntries = fact.sources.map(source => {
          const entry = sources.get(source)
          if (entry === undefined) throw new Error(`fact source ${source} is unavailable`)
          return entry
        })
        const latest = sourceEntries.reduce((current, candidate) => candidate.seq > current.seq ? candidate : current)
        const first = sourceEntries.reduce((current, candidate) => candidate.seq < current.seq ? candidate : current)
        const eventKey = randomUUID()
        this.db.prepare(`
          INSERT INTO memory_event (
            event_key, session_id, statement, event_time, turn, step,
            source_seq, source_seq_end, source_ref, run_id, window_index, kind, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'summary', ?)
        `).run(
          eventKey,
          this.sessionId,
          fact.statement,
          latest.time,
          latest.turn,
          latest.step,
          first.seq,
          latest.seq,
          fact.sources.join(','),
          runId,
          windowIndex,
          at,
        )
        recorded.push({
          eventKey,
          statement: fact.statement,
          sourceRef: fact.sources.join(','),
          eventTime: latest.time,
          sourceSeq: first.seq,
          sourceSeqEnd: latest.seq,
          turn: latest.turn,
          step: latest.step,
          ref: '',
          sources: fact.sources,
        })
      }
      this.db.prepare(`
        UPDATE compaction_run SET applied = 1, updated_at = ? WHERE run_id = ?
      `).run(at, runId)
      this.db.exec('COMMIT')
      return recorded
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  summaryEventsForRun(runId: string): RecordedFact[] {
    const rows = this.db.prepare(`
      SELECT event_key, statement, source_ref, event_time, source_seq, source_seq_end, turn, step
      FROM memory_event
      WHERE run_id = ? AND kind = 'summary'
      ORDER BY created_at ASC
    `).all(runId).map(rowMemory)
    return rows.map(row => ({
      ...row,
      ref: '',
      sources: row.sourceRef.split(',').filter(Boolean),
    }))
  }

  snapshotHistory(snapshotId: string): MemoryRow[] {
    return this.db.prepare(`
      SELECT e.event_key, e.statement, e.source_ref, e.event_time,
             e.source_seq, e.source_seq_end, e.turn, e.step
      FROM memory_event e
      JOIN snapshot_member m ON m.event_key = e.event_key
      WHERE m.snapshot_id = ?
      ORDER BY e.event_time ASC, e.source_seq ASC
    `).all(snapshotId).map(rowMemory)
  }

  snapshotHistoryWindow(snapshotId: string, beforeWindow: number, windowSize: number): MemoryRow[] {
    const firstWindow = Math.max(0, beforeWindow - windowSize)
    return this.db.prepare(`
      SELECT e.event_key, e.statement, e.source_ref, e.event_time,
             e.source_seq, e.source_seq_end, e.turn, e.step
      FROM memory_event e
      JOIN snapshot_member m ON m.event_key = e.event_key
      WHERE m.snapshot_id = ?
        AND e.window_index >= ?
        AND e.window_index < ?
      ORDER BY e.event_time ASC, e.source_seq ASC
    `).all(snapshotId, firstWindow, beforeWindow).map(rowMemory)
  }

  applyMergeResults(
    snapshot: SnapshotRow,
    runId: string,
    results: readonly MergeResult[],
    facts: readonly RecordedFact[],
    history: readonly MemoryRow[],
  ): void {
    const factByRef = new Map(facts.map((fact, index) => [
      `N${String(index + 1).padStart(4, '0')}`,
      fact,
    ]))
    const historyByRef = new Map(history.map((row, index) => [
      `H${String(index + 1).padStart(4, '0')}`,
      row,
    ]))
    const newEvents = new Map<string, MemoryRow>()
    const at = now()
    const windowIndex = this.windowIndexForRun(runId)
    const insertMember = this.db.prepare(`
      INSERT OR IGNORE INTO snapshot_member (snapshot_id, event_key, created_at)
      VALUES (?, ?, ?)
    `)
    const deleteMember = this.db.prepare(`
      DELETE FROM snapshot_member WHERE snapshot_id = ? AND event_key = ?
    `)
    const insertLink = this.db.prepare(`
      INSERT INTO memory_link (from_event_key, to_event_key, relation, created_at)
      VALUES (?, ?, ?, ?)
    `)

    this.db.exec('BEGIN IMMEDIATE')
    try {
      for (const result of results) {
        const fact = factByRef.get(result.newRef)
        if (fact === undefined) throw new Error(`merge result references unknown new item ${result.newRef}`)
        const prior = result.history.map(ref => {
          if (ref.startsWith('H')) {
            const row = historyByRef.get(ref)
            if (row === undefined) throw new Error(`merge result references unknown history ${ref}`)
            return row
          }
          const row = newEvents.get(ref)
          if (row === undefined) throw new Error(`merge result references unprocessed new item ${ref}`)
          return row
        })
        const sourceRefs = new Set(fact.sourceRef.split(',').filter(Boolean))
        const sourceSeqs: number[] = [fact.sourceSeq, fact.sourceSeqEnd ?? fact.sourceSeq]
        for (const previous of prior) {
          for (const ref of previous.sourceRef.split(',').filter(Boolean)) sourceRefs.add(ref)
          sourceSeqs.push(previous.sourceSeq, previous.sourceSeqEnd ?? previous.sourceSeq)
        }
        const sourceRef = [...sourceRefs].join(',')
        const sourceSeq = Math.min(...sourceSeqs)
        const sourceSeqEnd = Math.max(...sourceSeqs)
        let activeEventKey: string
        let activeRow: MemoryRow
        if (result.text === fact.statement && prior.length === 0) {
          activeEventKey = fact.eventKey
          activeRow = fact
        } else {
          activeEventKey = randomUUID()
          this.db.prepare(`
            INSERT INTO memory_event (
              event_key, session_id, statement, event_time, turn, step,
              source_seq, source_seq_end, source_ref, run_id, window_index, kind, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'merged', ?)
          `).run(
            activeEventKey,
            this.sessionId,
            result.text,
            fact.eventTime,
            fact.turn,
            fact.step,
            sourceSeq,
            sourceSeqEnd,
            sourceRef,
            runId,
            windowIndex,
            at,
          )
          insertLink.run(fact.eventKey, activeEventKey, 'rewritten_to', at)
          activeRow = {
            eventKey: activeEventKey,
            statement: result.text,
            sourceRef,
            eventTime: fact.eventTime,
            sourceSeq,
            sourceSeqEnd,
            turn: fact.turn,
            step: fact.step,
          }
        }
        insertMember.run(snapshot.snapshotId, activeEventKey, at)
        for (const previous of prior) {
          deleteMember.run(snapshot.snapshotId, previous.eventKey)
          insertLink.run(
            previous.eventKey,
            activeEventKey,
            result.action === 'replace' ? 'superseded_by' : 'merged_into',
            at,
          )
        }
        newEvents.set(result.newRef, activeRow)
      }
      this.db.prepare(`
        UPDATE compaction_run SET applied = 1, updated_at = ? WHERE run_id = ?
      `).run(at, runId)
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  private assignSliceNumbers(snapshotId: string, start: number, count: number): number {
    this.db.prepare('UPDATE snapshot SET slice_number = ? WHERE snapshot_id = ?').run(start + count - 1, snapshotId)
    return start + count - 1
  }

  resolveMemoryRef(ref: string): ResolvedMemoryRef {
    this.assertMemoryReference(ref)
    const entry = this.memoryReferenceIndex().byRef.get(ref)
    if (entry === undefined) throw new Error(`architect memory reference ${ref} is unavailable`)
    return { ...entry, snapshot: this.snapshotForSlice(entry.sliceNumber) }
  }

  resolveMemoryRefs(refs: readonly string[]): ResolvedMemoryRef[] {
    for (const ref of refs) this.assertMemoryReference(ref)
    const index = this.memoryReferenceIndex()
    return refs.map(ref => {
      const entry = index.byRef.get(ref)
      if (entry === undefined) throw new Error(`architect memory reference ${ref} is unavailable`)
      return { ...entry, snapshot: this.snapshotForSlice(entry.sliceNumber) }
    })
  }

  private assertMemoryReference(ref: string): void {
    if (!/^S\d+M\d+$/u.test(ref)) throw new Error(`invalid architect memory reference ${ref}`)
  }

  memorySlice(sliceNumber: number): SnapshotSlice {
    const range = this.compactionSegmentForSlice(sliceNumber)
    const snapshot = this.snapshotForSegment(range)
    if (snapshot === null) throw new Error(`architect memory slice ${sliceNumber} has no snapshot`)
    const members = (this.memoryReferenceIndex().bySlice.get(sliceNumber) ?? [])
      .map(({ ref, memory }) => ({ ...memory, ref }))
    return { snapshot, sliceNumber, members, text: members.map(member => `- ${member.ref} ${member.statement}\n`).join('') }
  }

  dynamicCompactionSegments(): CompactionSegmentRange[] {
    const rows = this.db.prepare(`
      SELECT attempt_key, segment_index, segment_start_seq, segment_end_seq
      FROM compaction_run
      WHERE session_id = ? AND stage = 'summary' AND status = 'completed' AND applied = 1
      ORDER BY segment_start_seq ASC, segment_end_seq ASC, attempt_key ASC, segment_index ASC
    `).all(this.sessionId) as Array<{
      attempt_key: string
      segment_index: number
      segment_start_seq: number
      segment_end_seq: number
    }>
    const ranges: CompactionSegmentRange[] = []
    for (const row of rows) {
      const range = {
        sliceNumber: ranges.length + 1,
        attemptKey: row.attempt_key,
        segmentIndex: row.segment_index,
        startSeq: row.segment_start_seq,
        endSeq: row.segment_end_seq,
      }
      const overlaps = ranges.some(previous => previous.startSeq <= range.endSeq && range.startSeq <= previous.endSeq)
      if (overlaps) continue
      const hasMemory = this.db.prepare(`
        SELECT 1 FROM memory_event
        WHERE session_id = ? AND run_id IN (
          SELECT run_id FROM compaction_run
          WHERE session_id = ? AND attempt_key = ? AND segment_index = ?
            AND stage = 'summary' AND status = 'completed' AND applied = 1
        ) LIMIT 1
      `).get(this.sessionId, this.sessionId, range.attemptKey, range.segmentIndex)
      if (hasMemory === undefined) continue
      ranges.push(range)
    }
    return ranges
  }

  compactionSegmentForSlice(sliceNumber: number, _memberNumber?: number): CompactionSegmentRange {
    const range = this.dynamicCompactionSegments()[sliceNumber - 1]
    if (range === undefined) throw new Error(`architect memory slice ${sliceNumber} is unavailable`)
    return range
  }

  private snapshotForSlice(sliceNumber: number): SnapshotRow {
    const range = this.compactionSegmentForSlice(sliceNumber)
    const snapshot = this.snapshotForSegment(range)
    if (snapshot === null) throw new Error(`architect memory slice ${sliceNumber} has no snapshot`)
    return snapshot
  }

  private snapshotForSegment(range: CompactionSegmentRange): SnapshotRow | null {
    return this.snapshotById(String((this.db.prepare(`
      SELECT snapshot_id FROM snapshot
      WHERE session_id = ? AND attempt_key = ? AND source_start_seq <= ? AND source_through_seq >= ?
      ORDER BY created_at DESC LIMIT 1
    `).get(this.sessionId, range.attemptKey, range.startSeq, range.endSeq) as { snapshot_id: string } | undefined)?.snapshot_id ?? ''))
  }

  memoryReferenceIndex(): {
    readonly byRef: ReadonlyMap<string, MemoryReferenceEntry>
    readonly byEvent: ReadonlyMap<string, MemoryReferenceEntry>
    readonly bySlice: ReadonlyMap<number, readonly MemoryReferenceEntry[]>
  } {
    const segments = this.dynamicCompactionSegments()
    const ownerByEvent = this.memoryEventOwnerSlices(segments)
    const byRef = new Map<string, MemoryReferenceEntry>()
    const byEvent = new Map<string, MemoryReferenceEntry>()
    const bySlice = new Map<number, MemoryReferenceEntry[]>()
    for (const range of segments) {
      const entries = this.segmentMembers(range).map((memory, index) => ({
        ref: `S${range.sliceNumber}M${index + 1}`,
        sliceNumber: range.sliceNumber,
        memberNumber: index + 1,
        memory,
      }))
      bySlice.set(range.sliceNumber, entries)
      for (const entry of entries) {
        if (byRef.has(entry.ref)) throw new Error(`duplicate architect memory reference ${entry.ref}`)
        byRef.set(entry.ref, entry)
        const ownerSlice = ownerByEvent.get(entry.memory.eventKey)
        if (ownerSlice === entry.sliceNumber || !byEvent.has(entry.memory.eventKey)) {
          byEvent.set(entry.memory.eventKey, entry)
        }
      }
    }
    return { byRef, byEvent, bySlice }
  }

  private memoryEventOwnerSlices(segments: readonly CompactionSegmentRange[]): ReadonlyMap<string, number> {
    const sliceBySegment = new Map(segments.map(range => [
      `${range.attemptKey}\0${range.segmentIndex}`,
      range.sliceNumber,
    ]))
    const rows = this.db.prepare(`
      SELECT e.event_key, r.attempt_key, r.segment_index
      FROM memory_event e
      JOIN compaction_run r ON r.run_id = e.run_id AND r.session_id = e.session_id
      WHERE e.session_id = ?
    `).all(this.sessionId) as Array<{
      event_key: string
      attempt_key: string
      segment_index: number
    }>
    const owners = new Map<string, number>()
    for (const row of rows) {
      const sliceNumber = sliceBySegment.get(`${row.attempt_key}\0${row.segment_index}`)
      if (sliceNumber !== undefined) owners.set(row.event_key, sliceNumber)
    }
    return owners
  }

  segmentMembers(range: CompactionSegmentRange): MemoryRow[] {
    const values = this.db.prepare(`
      WITH source AS (
        SELECT e.event_key
        FROM memory_event e
        WHERE e.session_id = ?
          AND e.source_seq >= ? AND COALESCE(e.source_seq_end, e.source_seq) <= ?
          AND e.run_id IN (
            SELECT run_id FROM compaction_run
            WHERE session_id = ? AND attempt_key = ? AND segment_index = ?
              AND stage = 'summary' AND status = 'completed' AND applied = 1
          )
      ),
      current_links AS (
        SELECT l.from_event_key, l.to_event_key,
               ROW_NUMBER() OVER (PARTITION BY l.from_event_key ORDER BY l.id DESC) AS rank
        FROM memory_link l
        JOIN source s ON s.event_key = l.from_event_key
        WHERE l.relation IN ('rewritten_to', 'merged_into', 'superseded_by')
      )
      SELECT e.event_key, e.statement, e.source_ref, e.event_time,
             e.source_seq, e.source_seq_end, e.turn, e.step
      FROM memory_event e
      JOIN (
        SELECT COALESCE((SELECT to_event_key FROM current_links WHERE from_event_key = s.event_key AND rank = 1 LIMIT 1), s.event_key) AS event_key
        FROM source s
      ) current ON current.event_key = e.event_key
      ORDER BY e.event_time ASC, e.source_seq ASC, e.event_key ASC
    `).all(this.sessionId, range.startSeq, range.endSeq, this.sessionId, range.attemptKey, range.segmentIndex)
    return values.map(rowMemory)
  }

  renderSnapshot(snapshotId: string, maxTokens: number): {
    readonly text: string
    readonly tokenCount: number
    readonly factCount: number
  } {
    if (!Number.isSafeInteger(maxTokens) || maxTokens <= 0) {
      throw new Error(`architect memory snapshot maxTokens must be a positive integer, got ${String(maxTokens)}`)
    }
    const snapshot = this.snapshotById(snapshotId)
    if (snapshot === null) throw new Error(`architect memory snapshot ${snapshotId} is unavailable`)
    const visibleRows = this.db.prepare(`
      SELECT m.event_key AS event_key, e.statement AS statement, e.source_ref AS source_ref,
             e.event_time AS event_time, e.source_seq AS source_seq,
             e.source_seq_end AS source_seq_end, e.turn AS turn, e.step AS step
      FROM snapshot_member m
      JOIN memory_event e ON e.event_key = m.event_key
      WHERE m.snapshot_id = ?
    `).all(snapshotId).map(rowMemory)
    const visible = new Map(visibleRows.map(row => [row.eventKey, row]))
    const members = this.memoryReferenceIndex().byEvent
    const referenced: Array<MemoryRow & { readonly ref: string; readonly line: string; readonly lineTokens: number }> = []
    for (const [eventKey, actual] of visible) {
      let member = members.get(eventKey)
      let current = eventKey
      for (let depth = 0; member === undefined && depth < 8; depth += 1) {
        const link = this.db.prepare(`
          SELECT from_event_key FROM memory_link
          WHERE to_event_key = ? AND relation IN ('rewritten_to', 'merged_into', 'superseded_by')
          LIMIT 1
        `).get(current) as { from_event_key: string } | undefined
        if (link === undefined) break
        current = link.from_event_key
        member = members.get(current)
      }
      if (member === undefined) throw new Error(`architect memory snapshot ${snapshotId}: memory ${eventKey} is not in a completed compaction segment`)
      const line = `- ${member.ref} ${actual.statement}\n`
      referenced.push({ ...actual, ...member.memory, statement: actual.statement, ref: member.ref, line, lineTokens: tokensOf(line) })
    }
    referenced.sort((left, right) => left.eventTime - right.eventTime || left.sourceSeq - right.sourceSeq || left.ref.localeCompare(right.ref))
    const totalTokens = referenced.reduce((total, row) => total + row.lineTokens, 0)
    const threshold = Math.floor(maxTokens / 2)
    const keepBudget = totalTokens >= threshold ? Math.floor(maxTokens / 4) : Number.POSITIVE_INFINITY
    const kept: Array<MemoryRow & { readonly line: string; readonly lineTokens: number }> = []
    let tokenCount = 0
    for (let index = referenced.length - 1; index >= 0; index -= 1) {
      const row = referenced[index]!
      if (kept.length > 0 && tokenCount + row.lineTokens > keepBudget) break
      kept.push(row)
      tokenCount += row.lineTokens
    }
    kept.reverse()
    const text = kept.map(row => row.line).join('')
    this.db.prepare(`UPDATE snapshot SET rendered_text = ?, token_count = ?, fact_count = ?, updated_at = ? WHERE snapshot_id = ?`)
      .run(text, tokenCount, kept.length, now(), snapshotId)
    return { text, tokenCount, factCount: kept.length }
  }

  markPending(snapshotId: string, compactionId: string, checkpointSeq: SessionSeq | null = null): void {
    this.db.prepare(`
      UPDATE snapshot
      SET status = 'pending', compaction_id = ?, checkpoint_seq = ?, updated_at = ?
      WHERE snapshot_id = ?
    `).run(compactionId, checkpointSeq, now(), snapshotId)
  }

  pendingForCompaction(compactionId: string): SnapshotRow | null {
    return rowSnapshot(this.db.prepare(`
      SELECT snapshot_id, slice_number, session_id, attempt_key, status, compaction_id,
             source_start_seq, source_through_seq, surface_start_seq, surface_end_seq,
             rendered_text, token_count, fact_count
      FROM snapshot
      WHERE session_id = ? AND compaction_id = ? AND status = 'pending'
      ORDER BY created_at DESC
      LIMIT 1
    `).get(this.sessionId, compactionId))
  }

  activeSnapshot(): SnapshotRow | null {
    const state = this.sessionState()
    if (state.activeSnapshotId === null) return null
    return rowSnapshot(this.db.prepare(`
      SELECT snapshot_id, slice_number, session_id, attempt_key, status, compaction_id,
             source_start_seq, source_through_seq, surface_start_seq, surface_end_seq,
             rendered_text, token_count, fact_count
      FROM snapshot
      WHERE snapshot_id = ?
    `).get(state.activeSnapshotId))
  }

  activate(input: {
    readonly snapshotId: string
    readonly compactionId: string
    readonly checkpointSeq: number
    readonly sourceThroughSeq: number
    readonly sourceThroughTurn: number
    readonly sourceThroughStep: number
  }): void {
    const at = now()
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const previous = this.sessionState().activeSnapshotId
      if (previous !== null && previous !== input.snapshotId) {
        this.db.prepare(`
          UPDATE snapshot SET status = 'superseded', updated_at = ?
          WHERE snapshot_id = ? AND status = 'active'
        `).run(at, previous)
      }
      this.db.prepare(`
        UPDATE snapshot
        SET status = 'active', compaction_id = ?, checkpoint_seq = ?, updated_at = ?
        WHERE snapshot_id = ?
      `).run(input.compactionId, input.checkpointSeq, at, input.snapshotId)
      this.db.prepare(`
        UPDATE session_state
        SET source_through_seq = ?, source_through_turn = ?, source_through_step = ?,
            checkpoint_seq = ?, checkpoint_compaction_id = ?, active_snapshot_id = ?,
            updated_at = ?
        WHERE session_id = ?
      `).run(
        input.sourceThroughSeq,
        input.sourceThroughTurn,
        input.sourceThroughStep,
        input.checkpointSeq,
        input.compactionId,
        input.snapshotId,
        at,
        this.sessionId,
      )
      this.db.exec('COMMIT')
      try {
        this.onVersionActivated?.({
          compactionId: input.compactionId,
          sessionId: this.sessionId,
          snapshotId: input.snapshotId,
          checkpointSeq: input.checkpointSeq,
          sourceThroughSeq: input.sourceThroughSeq,
        })
      } catch {
        // The version index is a non-authoritative discovery cache.
      }
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  attemptSnapshot(attemptKey: string): SnapshotRow | null {
    return rowSnapshot(this.db.prepare(`
      SELECT snapshot_id, slice_number, session_id, attempt_key, status, compaction_id,
             source_start_seq, source_through_seq, surface_start_seq, surface_end_seq,
             rendered_text, token_count, fact_count
      FROM snapshot
      WHERE session_id = ? AND attempt_key = ?
    `).get(this.sessionId, attemptKey))
  }
}
