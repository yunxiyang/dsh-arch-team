import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { estimateTextTokens } from './session-log.mjs'

function now() {
  return Date.now()
}

function tokenCountOfFacts(facts) {
  return facts.reduce((sum, fact) => sum + estimateTextTokens(`- ${fact.statement}\n`), 0)
}

export class MemoryStore {
  constructor(path) {
    this.db = new DatabaseSync(path)
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS memory_run (
        run_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        segment_index INTEGER NOT NULL,
        stage TEXT NOT NULL,
        start_turn INTEGER,
        end_turn INTEGER,
        start_seq INTEGER,
        end_seq INTEGER,
        start_time INTEGER,
        end_time INTEGER,
        model TEXT NOT NULL,
        prompt_version TEXT NOT NULL,
        status TEXT NOT NULL,
        applied INTEGER NOT NULL DEFAULT 0,
        raw_output TEXT,
        error TEXT,
        input_tokens INTEGER,
        output_tokens INTEGER,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS memory_event (
        event_key TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        statement TEXT NOT NULL,
        event_time INTEGER NOT NULL,
        turn INTEGER,
        step INTEGER,
        source_seq INTEGER,
        source_ref TEXT,
        run_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        active INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS memory_event_active_time
        ON memory_event(active, event_time, source_seq);
      CREATE TABLE IF NOT EXISTS memory_link (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        from_event_key TEXT NOT NULL,
        to_event_key TEXT NOT NULL,
        relation TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS context_snapshot (
        snapshot_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        path TEXT NOT NULL,
        token_count INTEGER NOT NULL,
        fact_count INTEGER NOT NULL,
        last_event_time INTEGER,
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
    `)
  }

  close() {
    this.db.close()
  }

  beginRun(input) {
    const runId = randomUUID()
    this.db.prepare(`
      INSERT INTO memory_run (
        run_id, session_id, segment_index, stage, start_turn, end_turn, start_seq, end_seq,
        start_time, end_time, model, prompt_version, status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', ?)
    `).run(
      runId,
      input.sessionId,
      input.segment.index,
      input.stage,
      input.segment.turns[0] ?? null,
      input.segment.turns.at(-1) ?? null,
      input.segment.startSeq ?? null,
      input.segment.endSeq ?? null,
      input.segment.startTime ?? null,
      input.segment.endTime ?? null,
      input.model,
      input.promptVersion,
      now(),
    )
    return runId
  }

  failRun(runId, error, rawOutput = null) {
    this.db.prepare(`UPDATE memory_run SET status = 'failed', error = ?, raw_output = ? WHERE run_id = ?`)
      .run(error instanceof Error ? error.message : String(error), rawOutput, runId)
  }

  completeRun(runId, result) {
    this.db.prepare(`
      UPDATE memory_run
      SET status = 'completed', raw_output = ?, input_tokens = ?, output_tokens = ?
      WHERE run_id = ?
    `).run(
      result.rawOutput,
      result.usage?.input_tokens ?? null,
      result.usage?.output_tokens ?? null,
      runId,
    )
  }

  segmentState(segmentIndex) {
    const rows = this.db.prepare(`
      SELECT run_id AS runId, stage, status, applied, raw_output AS rawOutput
      FROM memory_run
      WHERE segment_index = ?
      ORDER BY created_at DESC
    `).all(segmentIndex)
    return {
      summary: rows.find(row => row.stage === 'summary'),
      merge: rows.find(row => row.stage === 'merge'),
    }
  }

  activeHistory() {
    return this.db.prepare(`
      SELECT event_key AS eventKey, statement, source_ref AS sourceRef, event_time AS eventTime
      FROM memory_event
      WHERE active = 1
      ORDER BY event_time ASC, source_seq ASC
    `).all()
  }

  recordSummaryEvents(sessionId, runId, facts, sources) {
    const insertEvent = this.db.prepare(`
      INSERT INTO memory_event (
        event_key, session_id, statement, event_time, turn, step,
        source_seq, source_ref, run_id, kind, active, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'summary', 0, ?)
    `)
    const recorded = []
    const at = now()
    this.db.exec('BEGIN IMMEDIATE')
    try {
      for (const fact of facts) {
        const refs = fact.sources.map(ref => {
          const source = sources.get(ref)
          if (!source) throw new Error(`fact source ${ref} is unavailable`)
          return source
        })
        const source = refs.reduce((latest, candidate) => candidate.seq > latest.seq ? candidate : latest)
        const eventKey = randomUUID()
        insertEvent.run(
          eventKey,
          sessionId,
          fact.statement,
          source.time,
          source.turn,
          source.step,
          source.seq,
          fact.sources.join(','),
          runId,
          at,
        )
        recorded.push({
          ...fact,
          eventKey,
          eventTime: source.time,
          turn: source.turn,
          step: source.step,
          sourceSeq: source.seq,
        })
      }
      this.db.prepare('UPDATE memory_run SET applied = 1 WHERE run_id = ?').run(runId)
      this.db.exec('COMMIT')
      return recorded
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  summaryEventsForRun(runId) {
    return this.db.prepare(`
      SELECT
        event_key AS eventKey,
        statement,
        source_ref AS sourceRef,
        event_time AS eventTime,
        turn,
        step,
        source_seq AS sourceSeq
      FROM memory_event
      WHERE run_id = ? AND kind = 'summary'
      ORDER BY created_at ASC
    `).all(runId).map(row => ({
      ...row,
      sources: String(row.sourceRef ?? '').split(',').filter(Boolean),
    }))
  }

  applyMergeResults(sessionId, runId, results) {
    const insertEvent = this.db.prepare(`
      INSERT INTO memory_event (
        event_key, session_id, statement, event_time, turn, step,
        source_seq, source_ref, run_id, kind, active, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'merged', 1, ?)
    `)
    const retire = this.db.prepare(`
      UPDATE memory_event SET active = 0, kind = 'superseded' WHERE event_key = ?
    `)
    const activateSummary = this.db.prepare(`
      UPDATE memory_event SET active = 1, kind = 'original' WHERE event_key = ? AND kind = 'summary'
    `)
    const sourceOf = this.db.prepare(`
      SELECT statement, source_ref AS sourceRef
      FROM memory_event
      WHERE event_key = ? AND kind = 'summary'
    `)
    const insertLink = this.db.prepare(`
      INSERT INTO memory_link (from_event_key, to_event_key, relation, created_at)
      VALUES (?, ?, ?, ?)
    `)

    this.db.exec('BEGIN IMMEDIATE')
    try {
      const processedNew = new Map()
      for (const result of results) {
        const fact = result.fact
        const summary = sourceOf.get(fact.eventKey)
        if (!summary) throw new Error(`summary event ${fact.eventKey} is unavailable`)
        const sourceRefs = new Set(String(summary.sourceRef ?? '').split(',').filter(Boolean))
        for (const previous of result.history) {
          const refs = previous.sourceRef === undefined
            ? previous.sources ?? []
            : String(previous.sourceRef ?? '').split(',')
          for (const ref of refs) {
            if (ref !== '') sourceRefs.add(ref)
          }
        }
        const at = now()
        let activeEventKey
        if (result.text === summary.statement) {
          activeEventKey = fact.eventKey
          activateSummary.run(activeEventKey)
        } else {
          activeEventKey = randomUUID()
          insertEvent.run(
            activeEventKey,
            sessionId,
            result.text,
            fact.eventTime,
            fact.turn,
            fact.step,
            fact.sourceSeq,
            [...sourceRefs].join(','),
            runId,
            at,
          )
          insertLink.run(fact.eventKey, activeEventKey, 'rewritten_to', at)
        }
        for (const previous of result.history) {
          const previousKey = previous.ref?.startsWith('N')
            ? processedNew.get(previous.ref)
            : previous.eventKey
          if (!previousKey) throw new Error(`previous new item ${previous.ref} was not processed`)
          retire.run(previousKey)
          insertLink.run(
            previousKey,
            activeEventKey,
            result.action === 'replace' ? 'superseded_by' : 'merged_into',
            at,
          )
        }
        processedNew.set(result.newRef, activeEventKey)
      }
      this.db.prepare('UPDATE memory_run SET applied = 1 WHERE run_id = ?').run(runId)
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  renderActive(tokenBudget) {
    const rows = this.db.prepare(`
      SELECT statement, event_time, source_seq
      FROM memory_event
      WHERE active = 1
      ORDER BY event_time DESC, source_seq DESC
    `).all()
    const kept = []
    let tokens = 0
    for (const row of rows) {
      const line = `- ${row.statement}\n`
      const lineTokens = estimateTextTokens(line)
      if (kept.length > 0 && tokens + lineTokens > tokenBudget) break
      kept.push({ ...row, line, lineTokens })
      tokens += lineTokens
    }
    kept.sort((left, right) => left.event_time - right.event_time || left.source_seq - right.source_seq)
    return {
      text: kept.length === 0 ? '' : kept.map(row => row.line).join(''),
      tokenCount: tokenCountOfFacts(kept),
      factCount: kept.length,
      lastEventTime: kept.at(-1)?.event_time ?? null,
    }
  }

  saveSnapshot(sessionId, path, snapshot, status = 'active') {
    const snapshotId = randomUUID()
    this.db.prepare(`
      INSERT INTO context_snapshot (
        snapshot_id, session_id, path, token_count, fact_count, last_event_time, status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      snapshotId,
      sessionId,
      path,
      snapshot.tokenCount,
      snapshot.factCount,
      snapshot.lastEventTime,
      status,
      now(),
    )
    return snapshotId
  }
}
