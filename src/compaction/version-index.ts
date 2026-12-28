import { existsSync, mkdirSync, readdirSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { defaultDatabasePath } from './store.ts'

const INDEX_FILE = 'version_index.sqlite'
const SESSION_ID_PATTERN = /^session-[A-Za-z0-9][A-Za-z0-9._-]*$/

export interface VersionHolder {
  readonly sessionId: string
  readonly snapshotId: string
  readonly checkpointSeq: number
  readonly sourceThroughSeq: number
}

export interface VersionIndexEntry extends VersionHolder {
  readonly compactionId: string
}

export function memoryDatabaseDirectory(databasePath: (sessionId: string) => string = defaultDatabasePath): string {
  return dirname(databasePath('session-placeholder'))
}

export function isSafeSessionId(value: string): boolean {
  return SESSION_ID_PATTERN.test(value) && value.length <= 240
}

function isWithin(parent: string, child: string): boolean {
  const rel = relative(resolve(parent), resolve(child))
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel) && !rel.split(sep).includes('..')
}

function validateDatabasePath(sessionId: string, databasePath: (id: string) => string): string {
  if (!isSafeSessionId(sessionId)) {
    throw new Error(`architect memory: unsafe session id "${sessionId}" for fork inheritance`)
  }
  const directory = memoryDatabaseDirectory(databasePath)
  if (!isAbsolute(directory)) throw new Error('architect memory: memory database directory must be absolute')
  const path = databasePath(sessionId)
  const expected = join(directory, `${sessionId}.sqlite`)
  if (resolve(path) !== resolve(expected) || !isWithin(directory, path)) {
    throw new Error(`architect memory: database path ${path} is outside the configured memory directory`)
  }
  return path
}

function sourceHasCompaction(path: string, compactionId: string): boolean {
  try {
    const db = new DatabaseSync(path, { readOnly: true })
    try {
      const row = db.prepare(`
        SELECT 1 AS ok FROM snapshot
        WHERE compaction_id = ? AND status IN ('active', 'superseded') LIMIT 1
      `).get(compactionId) as { ok?: unknown } | undefined
      return row?.ok === 1
    } finally {
      db.close()
    }
  } catch {
    return false
  }
}

function candidateIds(directory: string, currentId: string, preferred: readonly string[]): string[] {
  const result: string[] = []
  const push = (id: string): void => {
    if (id !== currentId && isSafeSessionId(id) && !result.includes(id)) result.push(id)
  }
  for (const id of preferred) push(id)
  let names: string[] = []
  try {
    names = readdirSync(directory).filter(name => name.endsWith('.sqlite')).map(name => name.slice(0, -'.sqlite'.length))
  } catch {
    return result
  }
  const sorted = names.map(name => {
    let mtime = 0
    try { mtime = statSync(join(directory, `${name}.sqlite`)).mtimeMs } catch { /* ignore */ }
    return { name, mtime }
  }).sort((a, b) => b.mtime - a.mtime)
  for (const { name } of sorted) push(name)
  return result
}

/** Lightweight compaction-version locator cache. It stores no memory text. */
export class ArchitectMemoryIndex {
  private readonly db: DatabaseSync
  private readonly directory: string
  private readonly databasePath: (sessionId: string) => string

  constructor(databasePath: (sessionId: string) => string = defaultDatabasePath) {
    this.databasePath = databasePath
    this.directory = memoryDatabaseDirectory(databasePath)
    if (!isAbsolute(this.directory)) throw new Error('architect memory: memory database directory must be absolute')
    mkdirSync(this.directory, { recursive: true })
    this.db = new DatabaseSync(join(this.directory, INDEX_FILE))
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS versions (
        compaction_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        snapshot_id TEXT NOT NULL,
        checkpoint_seq INTEGER NOT NULL,
        source_through_seq INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (compaction_id, session_id, snapshot_id)
      );
      CREATE INDEX IF NOT EXISTS versions_session ON versions(session_id);
    `)
  }

  close(): void {
    this.db.close()
  }

  /** Register an activated version; callers treat any failure as non-fatal. */
  register(entry: VersionIndexEntry): void {
    validateDatabasePath(entry.sessionId, this.databasePath)
    if (!existsSync(join(this.directory, `${entry.sessionId}.sqlite`))) return
    if (!Number.isSafeInteger(entry.checkpointSeq) || !Number.isSafeInteger(entry.sourceThroughSeq)) return
    this.db.prepare(`
      INSERT INTO versions (compaction_id, session_id, snapshot_id, checkpoint_seq, source_through_seq, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(compaction_id, session_id, snapshot_id) DO UPDATE SET
        checkpoint_seq = excluded.checkpoint_seq,
        source_through_seq = excluded.source_through_seq,
        updated_at = excluded.updated_at
    `).run(entry.compactionId, entry.sessionId, entry.snapshotId, entry.checkpointSeq, entry.sourceThroughSeq, Date.now())
  }

  holders(compactionId: string): VersionHolder[] {
    const rows = this.db.prepare(`
      SELECT session_id, snapshot_id, checkpoint_seq, source_through_seq
      FROM versions WHERE compaction_id = ?
      ORDER BY updated_at DESC, session_id ASC
    `).all(compactionId) as Array<Record<string, unknown>>
    const result: VersionHolder[] = []
    for (const row of rows) {
      if (typeof row.session_id !== 'string' || typeof row.snapshot_id !== 'string'
        || typeof row.checkpoint_seq !== 'number' || typeof row.source_through_seq !== 'number') continue
      try { validateDatabasePath(row.session_id, this.databasePath) } catch { continue }
      const path = join(this.directory, `${row.session_id}.sqlite`)
      if (!isWithin(this.directory, path) || !existsSync(path)) continue
      result.push({
        sessionId: row.session_id,
        snapshotId: row.snapshot_id,
        checkpointSeq: row.checkpoint_seq,
        sourceThroughSeq: row.source_through_seq,
      })
    }
    return result
  }

  /** Find holder session ids, repairing stale index entries and discovering legacy databases within the memory directory. */
  discover(compactionId: string, currentSessionId: string): string[] {
    const directory = this.directory
    const result: string[] = []
    const holders = this.holders(compactionId)
    const valid: string[] = []
    for (const holder of holders) {
      const path = join(directory, `${holder.sessionId}.sqlite`)
      if (sourceHasCompaction(path, compactionId)) valid.push(holder.sessionId)
    }
    for (const holder of holders) {
      if (!valid.includes(holder.sessionId)) {
        this.db.prepare('DELETE FROM versions WHERE compaction_id = ? AND session_id = ? AND snapshot_id = ?')
          .run(compactionId, holder.sessionId, holder.snapshotId)
      }
    }
    for (const id of valid) if (!result.includes(id)) result.push(id)
    for (const id of candidateIds(directory, currentSessionId, [])) {
      if (result.includes(id)) continue
      if (!sourceHasCompaction(join(directory, `${id}.sqlite`), compactionId)) continue
      result.push(id)
    }
    return result
  }
}
