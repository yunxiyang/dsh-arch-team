import type { Session } from '@deepseek-ai/dsh-session'
import { defaultDatabasePath } from './store.ts'
import { ArchitectMemoryIndex } from './version-index.ts'
import {
  isForkChild,
  prepareMemoryInheritance,
  prepareMemoryInheritanceSync,
  type PreparedInheritance,
} from './inheritance.ts'

export interface MemoryPreparationOptions {
  readonly databasePath?: (sessionId: string) => string
  readonly versionIndex?: ArchitectMemoryIndex
}

/**
 * Ensure a forked Architect session owns its source session's fork-point memory
 * before any read or compaction planning. Safe and idempotent for normal
 * sessions: only a DSH seeded session whose inherited prefix contains a
 * successful Architect checkpoint triggers discovery/import.
 */
export async function prepareSessionMemory(
  session: Session,
  options: MemoryPreparationOptions = {},
): Promise<PreparedInheritance> {
  const databasePath = options.databasePath ?? defaultDatabasePath
  if (!isForkChild(session)) return { inherited: false }
  const result = options.versionIndex !== undefined
    ? await prepareMemoryInheritance({ session, targetSessionId: session.id, databasePath, versionIndex: options.versionIndex })
    : await prepareMemoryInheritance({ session, targetSessionId: session.id, databasePath })
  if (result.imported !== undefined && options.versionIndex !== undefined) {
    try {
      options.versionIndex.register({
        compactionId: result.imported.snapshot.compactionId ?? result.checkpoint?.compactionId ?? '',
        sessionId: session.id,
        snapshotId: result.imported.snapshot.snapshotId,
        checkpointSeq: result.imported.checkpointSeq,
        sourceThroughSeq: result.imported.sourceThroughSeq,
      })
    } catch { /* discovery cache is non-authoritative */ }
  }
  return result
}

export function prepareSessionMemorySync(session: Session, options: MemoryPreparationOptions = {}): PreparedInheritance {
  const databasePath = options.databasePath ?? defaultDatabasePath
  if (!isForkChild(session)) return { inherited: false }
  return prepareMemoryInheritanceSync({ session, targetSessionId: session.id, databasePath, ...(options.versionIndex === undefined ? {} : { versionIndex: options.versionIndex }) })
}
