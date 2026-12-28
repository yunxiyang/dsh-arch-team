import { existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { isCompactCheckpointSource } from '@deepseek-ai/dsh-compaction'
import { SessionSeq, type Session, type SessionEvent } from '@deepseek-ai/dsh-session'
import { defaultDatabasePath, type SnapshotRow } from './store.ts'
import { ArchitectMemoryIndex } from './version-index.ts'
export { ArchitectMemoryIndex } from './version-index.ts'

function checkpointMatchesSummary(content: string, summary: string): boolean {
  if (content === summary) return true
  const preamble = 'This is an automatically generated checkpoint containing the architect memory for earlier work. '
    + 'Treat it as established background and continue from the retained messages after it.'
  return content === `${preamble}\n\n<architect-memory>\n${summary}</architect-memory>`
}

export interface InheritedCheckpoint {
  readonly seq: SessionSeq
  readonly compactionId: string
  readonly content: string
  readonly shadowedStart: number
  readonly shadowedEnd: number
}

/** Last `session/end-seed` carrying `{inherited:true}` is the exact fork cut. */
export function inheritedSeedCut(session: Session): number | undefined {
  const count = Number(session.seq)
  let cut: number | undefined
  for (let seq = count - 1; seq >= 0; seq -= 1) {
    const event = session.eventAt(SessionSeq(seq))
    if (event?.type !== 'session/end-seed') continue
    const inherited = (event.data as { readonly inherited?: unknown }).inherited
    if (inherited === true) cut = seq
    break
  }
  return cut
}

export function isForkChild(session: Session): boolean {
  if (session === undefined || session === null) return false
  const header = session.header as { readonly isSeeded?: unknown; readonly origin?: unknown } | undefined
  if (header?.isSeeded === true) return true
  return typeof (session as { eventAt?: unknown }).eventAt === 'function' && inheritedSeedCut(session) !== undefined
}

export async function checkpointEvents(session: Session, seedCut: number | undefined): Promise<InheritedCheckpoint[]> {
  // The seed cut is the last inherited:true end-seed. A checkpoint can be at
  // `seedCut - 1` (the usual fork boundary) or earlier and is still inside
  // the inherited prefix. Exclude everything at/after the cut.
  const end = seedCut === undefined ? Number(session.seq) - 1 : seedCut
  const events = await session.readEvents()
  const byId = new Map<string, { start?: SessionEvent<'compaction/start'>; ends: SessionEvent<'compaction/end'>[]; summaries: SessionEvent<'compaction/summary'>[] }>()
  for (const event of events) {
    const seq = Number(event.seq)
    if (seq > end) break
    if (event.type === 'compaction/start') {
      const id = event.data.compactionId
      const entry = byId.get(id) ?? { ends: [], summaries: [] }
      entry.start = event
      byId.set(id, entry)
    } else if (event.type === 'compaction/summary') {
      const id = event.data.compactionId
      const entry = byId.get(id) ?? { ends: [], summaries: [] }
      entry.summaries.push(event)
      byId.set(id, entry)
    } else if (event.type === 'compaction/end') {
      const id = event.data.compactionId
      const entry = byId.get(id) ?? { ends: [], summaries: [] }
      entry.ends.push(event)
      byId.set(id, entry)
    }
  }
  const checkpoints: InheritedCheckpoint[] = []
  for (const event of events) {
    const seq = Number(event.seq)
    if (seq > end) break
    if (event.type !== 'user/message' || !isCompactCheckpointSource(event.data.source)) continue
    const compactionId = event.data.source.compactionId
    const state = byId.get(compactionId)
    if (state?.start === undefined || state.summaries.length === 0) continue
    const successEnd = state.ends.find(candidate => candidate.data.error === undefined && Number(candidate.seq) > seq)
    if (successEnd === undefined) continue
    const summary = state.summaries.find(candidate => Number(candidate.seq) > Number(state.start!.seq) && Number(candidate.seq) < seq)
    if (summary === undefined) continue
    if (event.surfaceOp === undefined || typeof event.surfaceOp !== 'object' || event.surfaceOp.op !== 'replace') continue
    const replacementText = event.data.content
      .filter((block): block is Extract<typeof block, { type: 'text' }> => block.type === 'text')
      .map(block => block.text).join('')
    const summaryText = summary.data.summary
      .filter((block): block is Extract<typeof block, { type: 'text' }> => block.type === 'text')
      .map((block: { type: 'text'; text: string }) => block.text).join('')
    if (replacementText === '' || !checkpointMatchesSummary(replacementText, summaryText)) continue
    checkpoints.push({
      seq: event.seq,
      compactionId,
      content: replacementText,
      shadowedStart: Number(event.surfaceOp.startSeq),
      shadowedEnd: Number(event.surfaceOp.endSeq),
    })
  }
  checkpoints.sort((a, b) => Number(a.seq) - Number(b.seq))
  return checkpoints
}

/** Synchronous variant for preview entrypoints; reads an immutable session snapshot. */
export function inheritedCheckpointsSync(session: Session, seedCut: number | undefined): InheritedCheckpoint[] {
  const snapshot = (session as Session & { snapshotEvents?: () => readonly SessionEvent[] }).snapshotEvents
  if (typeof snapshot !== 'function') return []
  const events = snapshot.call(session)
  const end = seedCut === undefined ? Number(session.seq) - 1 : seedCut
  const byId = new Map<string, { start?: SessionEvent<'compaction/start'>; ends: SessionEvent<'compaction/end'>[]; summaries: SessionEvent<'compaction/summary'>[] }>()
  for (const event of events) {
    if (Number(event.seq) > end) break
    if (event.type === 'compaction/start') {
      const id = event.data.compactionId
      const entry = byId.get(id) ?? { ends: [], summaries: [] }
      entry.start = event; byId.set(id, entry)
    } else if (event.type === 'compaction/summary') {
      const id = event.data.compactionId
      const entry = byId.get(id) ?? { ends: [], summaries: [] }
      entry.summaries.push(event); byId.set(id, entry)
    } else if (event.type === 'compaction/end') {
      const id = event.data.compactionId
      const entry = byId.get(id) ?? { ends: [], summaries: [] }
      entry.ends.push(event); byId.set(id, entry)
    }
  }
  const checkpoints: InheritedCheckpoint[] = []
  for (const event of events) {
    const seq = Number(event.seq)
    if (seq > end) break
    if (event.type !== 'user/message' || !isCompactCheckpointSource(event.data.source)) continue
    const compactionId = event.data.source.compactionId
    const state = byId.get(compactionId)
    if (state?.start === undefined || state.summaries.length === 0) continue
    if (state.ends.find(candidate => candidate.data.error === undefined && Number(candidate.seq) > seq) === undefined) continue
    const summary = state.summaries.find(candidate => Number(candidate.seq) > Number(state.start!.seq) && Number(candidate.seq) < seq)
    if (summary === undefined) continue
    if (event.surfaceOp === undefined || typeof event.surfaceOp !== 'object' || event.surfaceOp.op !== 'replace') continue
    const replacementText = event.data.content.filter((block): block is Extract<typeof block, { type: 'text' }> => block.type === 'text').map(block => block.text).join('')
    const summaryText = summary.data.summary.filter((block): block is Extract<typeof block, { type: 'text' }> => block.type === 'text').map((block: { type: 'text'; text: string }) => block.text).join('')
    if (replacementText === '' || !checkpointMatchesSummary(replacementText, summaryText)) continue
    checkpoints.push({ seq: event.seq, compactionId, content: replacementText, shadowedStart: Number(event.surfaceOp.startSeq), shadowedEnd: Number(event.surfaceOp.endSeq) })
  }
  return checkpoints.sort((a, b) => Number(a.seq) - Number(b.seq))
}

export interface SourceVersion {
  readonly snapshot: SnapshotRow
  readonly checkpointSeq: number
  readonly sourceThroughSeq: number
  readonly compactionId: string
  readonly fingerprint: string
}

/**
 * Read only the successful historical slice from a source database, in a
 * transactionally consistent read snapshot. Later attempts/runs are excluded,
 * as are failed/unapplied runs and links owned exclusively by later attempts.
 */
export function readSourceVersion(sourcePath: string, compactionId: string, expectedSourceSessionId?: string): SourceVersion {
  if (!existsSync(sourcePath)) throw new Error(`architect inheritance: source database is missing (${sourcePath})`)
  const db = new DatabaseSync(sourcePath, { readOnly: true })
  try {
    db.exec('BEGIN')
    const snapshot = db.prepare(`
      SELECT snapshot_id, slice_number, session_id, attempt_key, status, compaction_id,
             source_start_seq, source_through_seq, surface_start_seq, surface_end_seq,
             rendered_text, token_count, fact_count, checkpoint_seq
      FROM snapshot
      WHERE compaction_id = ? AND status IN ('active', 'superseded')
      ORDER BY created_at ASC, snapshot_id ASC
    `).all(compactionId) as Array<Record<string, unknown>>
    if (snapshot.length === 0) throw new Error(`architect inheritance: source has no successful snapshot for compaction ${compactionId}`)
    // A compactionId belongs to exactly one snapshot in a source database.
    const row = snapshot[0]!
    const sourceSessionId = String(row.session_id)
    if (expectedSourceSessionId !== undefined && sourceSessionId !== expectedSourceSessionId) {
      throw new Error('architect inheritance: source snapshot belongs to a different session')
    }
    if (typeof row.attempt_key !== 'string' || typeof row.snapshot_id !== 'string'
      || typeof row.compaction_id !== 'string' || typeof row.checkpoint_seq !== 'number'
      || typeof row.source_through_seq !== 'number' || typeof row.rendered_text !== 'string') {
      throw new Error('architect inheritance: source snapshot is incomplete')
    }
    const attemptKey = row.attempt_key
    const result = {
      snapshot: {
        snapshotId: String(row.snapshot_id),
        sliceNumber: Number(row.slice_number),
        sessionId: sourceSessionId,
        attemptKey,
        status: String(row.status),
        compactionId: String(row.compaction_id),
        sourceStartSeq: Number(row.source_start_seq),
        sourceThroughSeq: Number(row.source_through_seq),
        surfaceStartSeq: Number(row.surface_start_seq),
        surfaceEndSeq: Number(row.surface_end_seq),
        renderedText: String(row.rendered_text),
        tokenCount: typeof row.token_count === 'number' ? row.token_count : null,
        factCount: typeof row.fact_count === 'number' ? row.fact_count : null,
      } satisfies SnapshotRow,
      checkpointSeq: Number(row.checkpoint_seq),
      sourceThroughSeq: Number(row.source_through_seq),
      compactionId: String(row.compaction_id),
      fingerprint: `${sourceSessionId}:${row.snapshot_id}:${row.attempt_key}:${row.checkpoint_seq}`,
    }
    db.exec('COMMIT')
    return result
  } catch (error) {
    try { db.exec('ROLLBACK') } catch { /* transaction may not be active */ }
    throw error
  } finally {
    db.close()
  }
}

export interface ImportedVersion {
  readonly sourceSessionId: string
  readonly snapshot: SnapshotRow
  readonly checkpointSeq: number
  readonly sourceThroughSeq: number
  readonly rows: {
    readonly snapshots: number
    readonly snapshotFacts: number
    readonly memoryEvents: number
    readonly memoryLinks: number
    readonly compactionRuns: number
  }
}

/**
 * Atomically copy all successful memory versions up to and including the
 * selected snapshot/attempt into a new empty session database. The source is
 * opened read-only and never modified.
 */
export function importSourceVersion(
  targetPath: string,
  sourcePath: string,
  targetSessionId: string,
  sourceSessionId: string,
  compactionId: string,
  sourceThroughTarget: number,
  coordinates: { readonly turn: number; readonly step: number } = { turn: 0, step: 0 },
): ImportedVersion {
  const source = readSourceVersion(sourcePath, compactionId, sourceSessionId)
  const activeSnapshotId = source.snapshot.snapshotId
  const target = new DatabaseSync(targetPath)
  try {
    target.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS session_state (
        session_id TEXT PRIMARY KEY, source_through_seq INTEGER, source_through_turn INTEGER,
        source_through_step INTEGER, checkpoint_seq INTEGER, checkpoint_compaction_id TEXT,
        active_snapshot_id TEXT, updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS snapshot (
        snapshot_id TEXT PRIMARY KEY, slice_number INTEGER, session_id TEXT NOT NULL, attempt_key TEXT NOT NULL,
        status TEXT NOT NULL, compaction_id TEXT, source_start_seq INTEGER NOT NULL, source_through_seq INTEGER NOT NULL,
        surface_start_seq INTEGER NOT NULL, surface_end_seq INTEGER NOT NULL, checkpoint_seq INTEGER,
        rendered_text TEXT, token_count INTEGER, fact_count INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS snapshot_member (snapshot_id TEXT NOT NULL, event_key TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (snapshot_id, event_key));
      CREATE TABLE IF NOT EXISTS memory_event (
        event_key TEXT PRIMARY KEY, session_id TEXT NOT NULL, statement TEXT NOT NULL, event_time INTEGER NOT NULL,
        turn INTEGER, step INTEGER, source_seq INTEGER NOT NULL, source_seq_end INTEGER, source_ref TEXT NOT NULL,
        run_id TEXT NOT NULL, window_index INTEGER NOT NULL DEFAULT 0, kind TEXT NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS memory_link (id INTEGER PRIMARY KEY AUTOINCREMENT, from_event_key TEXT NOT NULL, to_event_key TEXT NOT NULL, relation TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS compaction_run (
        run_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, attempt_key TEXT NOT NULL, segment_index INTEGER NOT NULL,
        window_index INTEGER, stage TEXT NOT NULL, status TEXT NOT NULL, applied INTEGER NOT NULL DEFAULT 0,
        raw_output TEXT, error TEXT, input_tokens INTEGER, output_tokens INTEGER,
        segment_start_seq INTEGER NOT NULL, segment_end_seq INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
    `)
    const src = new DatabaseSync(sourcePath, { readOnly: true })
    try {
      src.exec('BEGIN')
      const importSnapshots = src.prepare(`
        SELECT snapshot_id FROM snapshot
        WHERE session_id = ? AND compaction_id = ? AND status IN ('active', 'superseded')
      `).all(sourceSessionId, compactionId) as Array<{ snapshot_id: string }>
      if (importSnapshots.length !== 1) throw new Error('architect inheritance: source compaction does not map to one snapshot')
      const allSnapshotIds = (src.prepare(`
        SELECT snapshot_id, attempt_key, slice_number, status, compaction_id, source_start_seq, source_through_seq,
               surface_start_seq, surface_end_seq, checkpoint_seq, rendered_text, token_count, fact_count,
               created_at, updated_at
        FROM snapshot WHERE session_id = ? AND (slice_number <= (SELECT slice_number FROM snapshot WHERE compaction_id = ?))
        ORDER BY slice_number ASC, created_at ASC, snapshot_id ASC
      `).all(sourceSessionId, compactionId) as Array<Record<string, unknown>>)
      const maxSlice = Number((src.prepare('SELECT slice_number FROM snapshot WHERE compaction_id = ? LIMIT 1').get(compactionId) as { slice_number?: unknown } | undefined)?.slice_number ?? 0)
      // Only successful snapshots up to the selected one. The selected
      // snapshot is exactly the one bound to this checkpoint; later rows are
      // never imported.
      const snapshots = allSnapshotIds.filter(row => Number(row.slice_number) <= maxSlice)
      if (!snapshots.some(row => row.snapshot_id === activeSnapshotId)) throw new Error('architect inheritance: target snapshot is not in slice history')
      // Include every historical success snapshot up to and including the
      // checkpoint-bound snapshot. Never include later rows or failed/staged
      // attempts. The snapshot bound to this checkpoint is the only active one.
      const validSnapshots = snapshots.filter(row => row.status === 'active' || row.status === 'superseded')
      if (!validSnapshots.some(row => row.snapshot_id === activeSnapshotId)) {
        throw new Error('architect inheritance: checkpoint snapshot is not a successful snapshot')
      }
      const attemptKeys = new Set<string>()
      for (const row of validSnapshots) if (typeof row.attempt_key === 'string') attemptKeys.add(row.attempt_key)
      // Successful runs and applied events for the imported successful attempts.
      // (Attempt-internal retry failures are excluded; links in this schema
      // are append-only and attributed by endpoint event run/attempt.)
      const runs: Array<Record<string, unknown>> = []
      for (const attempt of attemptKeys) {
        runs.push(...(src.prepare(`
          SELECT run_id, session_id, attempt_key, segment_index, window_index, stage, status, applied,
                 raw_output, error, input_tokens, output_tokens, segment_start_seq, segment_end_seq, created_at, updated_at
          FROM compaction_run WHERE session_id = ? AND attempt_key = ? AND status = 'completed' AND applied = 1
          ORDER BY created_at ASC, run_id ASC
        `).all(sourceSessionId, attempt) as Array<Record<string, unknown>>))
      }
      const runIds = [...new Set(runs.map(row => String(row.run_id)))]
      const events: Array<Record<string, unknown>> = []
      for (const runId of runIds) {
        events.push(...(src.prepare(`
          SELECT event_key, session_id, statement, event_time, turn, step, source_seq, source_seq_end,
                 source_ref, run_id, window_index, kind, created_at
          FROM memory_event WHERE session_id = ? AND run_id = ? ORDER BY created_at ASC, event_key ASC
        `).all(sourceSessionId, runId) as Array<Record<string, unknown>>))
      }
      // Some successful summary runs from earlier attempts may be imported
      // only if they belong to snapshots <= the selected slice; their memory
      // events are needed by historical snapshot slices and links. Keep event
      // rows for all successful attempts whose summary/snapshot is retained.
      // Event seqs may span source ranges across later boundary; source
      // events remain in the fork seed because they are <= checkpoint seq.
      const eventKeys = new Set(events.map(row => String(row.event_key)))
      const facts: Array<Record<string, unknown>> = []
      for (const row of validSnapshots) {
        facts.push(...(src.prepare(`
          SELECT f.snapshot_id, f.event_key, f.created_at
          FROM snapshot_member f JOIN memory_event e ON e.event_key = f.event_key
          WHERE f.snapshot_id = ? AND e.session_id = ?
        `).all(String(row.snapshot_id), sourceSessionId) as Array<Record<string, unknown>>))
      }
      // Links are append-only. Include only links whose known-version
      // endpoints belong to the imported events; links introduced exclusively
      // by later attempts are not needed and must not affect historical views.
      // A link with one endpoint imported and the other endpoint from a later
      // attempt is kept only if it was introduced by an imported attempt; in
      // this schema links have no attempt column, so use endpoint attribution:
      // rewritten_to endpoints are same-attempt; superseded/merged target is
      // introduced by the target's event run. Keep only links with both ends
      // present in the imported events. This preserves all intra-version links.
      const links = src.prepare(`
        SELECT id, from_event_key, to_event_key, relation, created_at
        FROM memory_link ORDER BY id ASC
      `).all() as Array<Record<string, unknown>>
      const keptLinks = links.filter(row => eventKeys.has(String(row.from_event_key)) && eventKeys.has(String(row.to_event_key)))
      src.exec('COMMIT')
      // Write all rows atomically in the destination.
      target.exec('BEGIN IMMEDIATE')
      try {
        if ((target.prepare('SELECT COUNT(*) AS count FROM snapshot').get() as { count: number }).count !== 0) {
          throw new Error('architect inheritance: target memory database is not empty')
        }
        for (const row of validSnapshots) {
          const isSelected = row.snapshot_id === activeSnapshotId
          target.prepare(`
            INSERT INTO snapshot (snapshot_id, slice_number, session_id, attempt_key, status, compaction_id,
              source_start_seq, source_through_seq, surface_start_seq, surface_end_seq, checkpoint_seq,
              rendered_text, token_count, fact_count, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(
            String(row.snapshot_id), Number(row.slice_number), targetSessionId, String(row.attempt_key),
            isSelected ? 'active' : 'superseded', String(row.compaction_id), Number(row.source_start_seq),
            Number(row.source_through_seq), Number(row.surface_start_seq), Number(row.surface_end_seq),
            row.checkpoint_seq === null || row.checkpoint_seq === undefined ? null : Number(row.checkpoint_seq),
            String(row.rendered_text ?? ''), row.token_count === null ? null : Number(row.token_count),
            row.fact_count === null ? null : Number(row.fact_count),
            Number(row.created_at), Number(row.updated_at),
          )
        }
        for (const row of runs) {
          target.prepare(`
            INSERT INTO compaction_run (run_id, session_id, attempt_key, segment_index, window_index, stage, status, applied,
              raw_output, error, input_tokens, output_tokens, segment_start_seq, segment_end_seq, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(
            String(row.run_id), targetSessionId, String(row.attempt_key), Number(row.segment_index),
            row.window_index === null ? null : Number(row.window_index), String(row.stage), String(row.status),
            Number(row.applied), row.raw_output === null ? null : String(row.raw_output),
            row.error === null ? null : String(row.error),
            row.input_tokens === null ? null : Number(row.input_tokens), row.output_tokens === null ? null : Number(row.output_tokens),
            Number(row.segment_start_seq), Number(row.segment_end_seq), Number(row.created_at), Number(row.updated_at),
          )
        }
        for (const row of events) {
          target.prepare(`
            INSERT INTO memory_event (event_key, session_id, statement, event_time, turn, step, source_seq, source_seq_end,
              source_ref, run_id, window_index, kind, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(
            String(row.event_key), targetSessionId, String(row.statement), Number(row.event_time),
            row.turn === null ? null : Number(row.turn), row.step === null ? null : Number(row.step),
            Number(row.source_seq), row.source_seq_end === null ? null : Number(row.source_seq_end),
            String(row.source_ref), String(row.run_id), Number(row.window_index), String(row.kind), Number(row.created_at),
          )
        }
        for (const row of facts) {
          target.prepare('INSERT OR IGNORE INTO snapshot_member (snapshot_id, event_key, created_at) VALUES (?, ?, ?)')
            .run(String(row.snapshot_id), String(row.event_key), Number(row.created_at))
        }
        for (const row of keptLinks) {
          target.prepare('INSERT INTO memory_link (id, from_event_key, to_event_key, relation, created_at) VALUES (?, ?, ?, ?, ?)')
            .run(Number(row.id), String(row.from_event_key), String(row.to_event_key), String(row.relation), Number(row.created_at))
        }
        target.prepare(`
          INSERT INTO session_state (session_id, source_through_seq, source_through_turn, source_through_step,
            checkpoint_seq, checkpoint_compaction_id, active_snapshot_id, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(session_id) DO UPDATE SET
            source_through_seq = excluded.source_through_seq,
            source_through_turn = excluded.source_through_turn,
            source_through_step = excluded.source_through_step,
            checkpoint_seq = excluded.checkpoint_seq,
            checkpoint_compaction_id = excluded.checkpoint_compaction_id,
            active_snapshot_id = excluded.active_snapshot_id,
            updated_at = excluded.updated_at
        `).run(
          targetSessionId, sourceThroughTarget, coordinates.turn, coordinates.step,
          source.checkpointSeq, compactionId, activeSnapshotId, Date.now(),
        )
        target.exec('COMMIT')
      } catch (error) {
        target.exec('ROLLBACK')
        throw error
      }
      return {
        sourceSessionId,
        snapshot: source.snapshot,
        checkpointSeq: source.checkpointSeq,
        sourceThroughSeq: sourceThroughTarget,
        rows: { snapshots: validSnapshots.length, snapshotFacts: facts.length, memoryEvents: events.length, memoryLinks: keptLinks.length, compactionRuns: runs.length },
      }
    } catch (error) {
      try { src.exec('ROLLBACK') } catch { /* closed/aborted read */ }
      throw error
    } finally {
      src.close()
    }
  } finally {
    target.close()
  }
}

export function isTargetMemoryEmpty(targetPath: string): boolean {
  if (!existsSync(targetPath)) return true
  const db = new DatabaseSync(targetPath, { readOnly: true })
  try {
    const row = db.prepare('SELECT COUNT(*) AS count FROM snapshot').get() as { count?: number } | undefined
    return (row?.count ?? 0) === 0
  } catch {
    return true
  } finally {
    db.close()
  }
}

function targetHasInheritedCheckpoint(targetPath: string, targetSessionId: string, compactionId: string, checkpointSeq: number): boolean {
  if (!existsSync(targetPath)) return false
  const db = new DatabaseSync(targetPath, { readOnly: true })
  try {
    const row = db.prepare(`
      SELECT 1 AS ok FROM snapshot
      WHERE session_id = ? AND compaction_id = ? AND checkpoint_seq = ?
        AND status IN ('active', 'superseded') LIMIT 1
    `).get(targetSessionId, compactionId, checkpointSeq) as { ok?: unknown } | undefined
    return row?.ok === 1
  } finally { db.close() }
}

function targetState(targetPath: string, targetSessionId: string): {
  state: { sourceThroughSeq: number | null; checkpointCompactionId: string | null; activeSnapshotId: string | null; checkpointSeq: number | null }
  snapshots: number
  activeMatching: boolean
  pending: boolean
} | null {
  if (!existsSync(targetPath)) return null
  let db: DatabaseSync
  try { db = new DatabaseSync(targetPath, { readOnly: true }) } catch { return null }
  try {
    const stateRow = db.prepare(`
      SELECT source_through_seq, checkpoint_compaction_id, active_snapshot_id, checkpoint_seq
      FROM session_state WHERE session_id = ?
    `).get(targetSessionId) as Record<string, unknown> | undefined
    if (stateRow === undefined) return null
    const count = Number((db.prepare('SELECT COUNT(*) AS count FROM snapshot WHERE session_id = ?').get(targetSessionId) as { count?: number } | undefined)?.count ?? 0)
    const activeSnapshotId = typeof stateRow.active_snapshot_id === 'string' ? stateRow.active_snapshot_id : null
    const compactionId = typeof stateRow.checkpoint_compaction_id === 'string' ? stateRow.checkpoint_compaction_id : null
    const active = activeSnapshotId === null ? undefined : db.prepare('SELECT status, compaction_id FROM snapshot WHERE snapshot_id = ?').get(activeSnapshotId) as Record<string, unknown> | undefined
    const pending = (db.prepare(`SELECT COUNT(*) AS count FROM snapshot WHERE session_id = ? AND status = 'pending'`).get(targetSessionId) as { count?: number } | undefined)?.count ?? 0
    return {
      state: {
        sourceThroughSeq: typeof stateRow.source_through_seq === 'number' ? stateRow.source_through_seq : null,
        checkpointCompactionId: compactionId,
        activeSnapshotId,
        checkpointSeq: typeof stateRow.checkpoint_seq === 'number' ? stateRow.checkpoint_seq : null,
      },
      snapshots: count,
      activeMatching: active?.compaction_id === compactionId && active?.status === 'active',
      pending: Number(pending) > 0,
    }
  } catch {
    return null
  } finally {
    db.close()
  }
}

async function coordinatesForSeq(session: Session, targetSeq: number): Promise<{ turn: number; step: number }> {
  const events = await session.readEvents()
  let turn = 0
  let step = 0
  for (const event of events) {
    if (Number(event.seq) > targetSeq) break
    if (event.type === 'turn/start' || event.type === 'turn/end') {
      turn = event.data.turn
      step = 0
    } else if (event.type === 'step/start' || event.type === 'step/end') {
      turn = event.data.turn
      step = event.data.step
    }
  }
  return { turn, step }
}

export interface PrepareInput {
  readonly session: Session
  readonly targetSessionId: string
  readonly databasePath?: (sessionId: string) => string
  readonly versionIndex?: ArchitectMemoryIndex
}

export interface PreparedInheritance {
  readonly inherited: boolean
  readonly checkpoint?: InheritedCheckpoint
  readonly sourceSessionId?: string | undefined
  readonly imported?: ImportedVersion | undefined
}

/**
 * Idempotent preparation called before any memory read/compaction for a
 * Architect session. Normal new/restored sessions are untouched. A fork with an
 * inherited completed Architect checkpoint gets its version copied from an
 * existing holder DB (index first, then sibling DBs inside the configured
 * memory directory). Existing inconsistent target state is never overwritten.
 */
export async function prepareMemoryInheritance(input: PrepareInput): Promise<PreparedInheritance> {
  const { session, targetSessionId } = input
  const databasePath = input.databasePath ?? defaultDatabasePath
  const targetPath = databasePath(targetSessionId)
  if (!isForkChild(session)) return { inherited: false }
  const cut = inheritedSeedCut(session)
  const checkpoints = await checkpointEvents(session, cut)
  if (checkpoints.length === 0) return { inherited: false }
  const checkpoint = checkpoints[checkpoints.length - 1]!
  const ownedIndex = input.versionIndex === undefined
  const index = input.versionIndex ?? new ArchitectMemoryIndex(databasePath)
  const closeIndex = (): void => { if (ownedIndex) index.close() }
  let sourceIds: string[]
  try {
    sourceIds = index.discover(checkpoint.compactionId, targetSessionId)
  } catch (error) {
    closeIndex()
    throw error
  }
  const existing = targetState(targetPath, targetSessionId)
  if (existing !== null && existing.snapshots > 0) {
    closeIndex()
    // An already imported fork is recognized only by the exact active
    // snapshot/checkpoint/source pair. Pending snapshots are left for the
    // normal recoverPending path; any other existing data is never overwritten.
    if (!existing.pending
      && existing.state.checkpointCompactionId === checkpoint.compactionId
      && existing.state.activeSnapshotId !== null
      && existing.state.checkpointSeq === Number(checkpoint.seq)
      && existing.state.sourceThroughSeq !== null) {
      return { inherited: true, checkpoint, sourceSessionId: sourceIds[0] }
    }
    if (existing.pending) {
      if (existing.state.checkpointCompactionId === checkpoint.compactionId
        && existing.state.checkpointSeq === Number(checkpoint.seq)) {
        return { inherited: true, checkpoint, sourceSessionId: sourceIds[0] }
      }
      throw new Error(
        `architect memory inheritance: Session ${targetSessionId} has a pending memory snapshot that does not match inherited checkpoint ${checkpoint.compactionId}`,
      )
    }
    if (existing.state.activeSnapshotId !== null
      && targetHasInheritedCheckpoint(targetPath, targetSessionId, checkpoint.compactionId, Number(checkpoint.seq))) {
      // This branch has already inherited this checkpoint and then advanced
      // through its own later compactions; the inherited checkpoint remains in
      // its historical snapshot rows. Reopening must not treat that as conflict.
      return { inherited: true, checkpoint, sourceSessionId: sourceIds[0] }
    }
    throw new Error(
      `architect memory inheritance: Session ${targetSessionId} already has memory data that does not match inherited checkpoint ${checkpoint.compactionId}`,
    )
  }
  let selected: { sourceSessionId: string; sourcePath: string; source: ReturnType<typeof readSourceVersion> } | undefined
  let lastError: unknown
  for (const sourceSessionId of sourceIds) {
    const sourcePath = databasePath(sourceSessionId)
    try {
      const source = readSourceVersion(sourcePath, checkpoint.compactionId, sourceSessionId)
      if (source.checkpointSeq !== Number(checkpoint.seq)) {
        throw new Error('source checkpoint sequence does not match the inherited checkpoint')
      }
      if (source.snapshot.renderedText !== null
        && !checkpoint.content.includes(source.snapshot.renderedText)) {
        throw new Error('source memory text does not match the inherited checkpoint')
      }
      // The source snapshot's shadowed surface range must be present in the
      // fork seed. This excludes a normal/foreign checkpoint being used as a
      // cross-session inheritance permission.
      if (source.snapshot.surfaceStartSeq < 0
        || source.snapshot.surfaceEndSeq < source.snapshot.surfaceStartSeq
        || source.snapshot.surfaceEndSeq >= Number(checkpoint.seq)) {
        throw new Error('source memory surface range is outside the inherited prefix')
      }
      selected = { sourceSessionId, sourcePath, source }
      break
    } catch (error) {
      lastError = error
    }
  }
  closeIndex()
  if (selected === undefined) {
    const detail = lastError instanceof Error ? `: ${lastError.message}` : ''
    throw new Error(
      `architect memory inheritance: failed to locate a consistent source for checkpoint ${checkpoint.compactionId} (${checkpoint.seq})${detail}`,
    )
  }
  const coordinates = await coordinatesForSeq(session, selected.source.sourceThroughSeq)
  const imported = importSourceVersion(
    targetPath, selected.sourcePath, targetSessionId, selected.sourceSessionId,
    checkpoint.compactionId, selected.source.sourceThroughSeq, coordinates,
  )
  return { inherited: true, checkpoint, sourceSessionId: selected.sourceSessionId, imported }
}

/** Synchronous preparation for `previewCompactNow`; operates on the immutable session snapshot. */
export function prepareMemoryInheritanceSync(input: PrepareInput): PreparedInheritance {
  const { session, targetSessionId } = input
  const databasePath = input.databasePath ?? defaultDatabasePath
  const targetPath = databasePath(targetSessionId)
  if (!isForkChild(session)) return { inherited: false }
  const cut = inheritedSeedCut(session)
  const checkpoints = inheritedCheckpointsSync(session, cut)
  if (checkpoints.length === 0) return { inherited: false }
  const checkpoint = checkpoints[checkpoints.length - 1]!
  const ownedIndex = input.versionIndex === undefined
  const index = input.versionIndex ?? new ArchitectMemoryIndex(databasePath)
  const closeIndex = (): void => { if (ownedIndex) index.close() }
  let sourceIds: string[] = index.discover(checkpoint.compactionId, targetSessionId)
  try {
    const existing = targetState(targetPath, targetSessionId)
    if (existing !== null && existing.snapshots > 0) {
      if (!existing.pending && existing.state.checkpointCompactionId === checkpoint.compactionId
        && existing.state.activeSnapshotId !== null && existing.state.checkpointSeq === Number(checkpoint.seq)
        && existing.state.sourceThroughSeq !== null) {
        return { inherited: true, checkpoint, sourceSessionId: sourceIds[0] }
      }
      if (existing.pending && existing.state.checkpointCompactionId === checkpoint.compactionId
        && existing.state.checkpointSeq === Number(checkpoint.seq)) {
        return { inherited: true, checkpoint, sourceSessionId: sourceIds[0] }
      }
      if (!existing.pending && existing.state.activeSnapshotId !== null
        && targetHasInheritedCheckpoint(targetPath, targetSessionId, checkpoint.compactionId, Number(checkpoint.seq))) {
        return { inherited: true, checkpoint, sourceSessionId: sourceIds[0] }
      }
      throw new Error(`architect memory inheritance: Session ${targetSessionId} already has memory data that does not match inherited checkpoint ${checkpoint.compactionId}`)
    }
    let selected: { sourceSessionId: string; sourcePath: string; source: ReturnType<typeof readSourceVersion> } | undefined
    let lastError: unknown
    for (const sourceSessionId of sourceIds) {
      const sourcePath = databasePath(sourceSessionId)
      try {
        const source = readSourceVersion(sourcePath, checkpoint.compactionId, sourceSessionId)
        if (source.checkpointSeq !== Number(checkpoint.seq)) throw new Error('source checkpoint sequence does not match the inherited checkpoint')
        if (source.snapshot.renderedText !== null && !checkpoint.content.includes(source.snapshot.renderedText)) throw new Error('source memory text does not match the inherited checkpoint')
        if (source.snapshot.surfaceStartSeq < 0 || source.snapshot.surfaceEndSeq < source.snapshot.surfaceStartSeq || source.snapshot.surfaceEndSeq >= Number(checkpoint.seq)) throw new Error('source memory surface range is outside the inherited prefix')
        selected = { sourceSessionId, sourcePath, source }
        break
      } catch (error) { lastError = error }
    }
    if (selected === undefined) {
      const detail = lastError instanceof Error ? `: ${lastError.message}` : ''
      throw new Error(`architect memory inheritance: failed to locate a consistent source for checkpoint ${checkpoint.compactionId} (${checkpoint.seq})${detail}`)
    }
    const events = typeof (session as Session & { snapshotEvents?: () => readonly SessionEvent[] }).snapshotEvents === 'function'
      ? (session as Session & { snapshotEvents: () => readonly SessionEvent[] }).snapshotEvents() : []
    let turn = 0; let step = 0
    for (const event of events) {
      if (Number(event.seq) > selected.source.sourceThroughSeq) break
      if (event.type === 'turn/start' || event.type === 'turn/end') { turn = event.data.turn; step = 0 }
      else if (event.type === 'step/start' || event.type === 'step/end') { turn = event.data.turn; step = event.data.step }
    }
    const imported = importSourceVersion(targetPath, selected.sourcePath, targetSessionId, selected.sourceSessionId, checkpoint.compactionId, selected.source.sourceThroughSeq, { turn, step })
    return { inherited: true, checkpoint, sourceSessionId: selected.sourceSessionId, imported }
  } finally { closeIndex() }
}
