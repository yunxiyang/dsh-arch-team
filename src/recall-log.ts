import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  unlinkSync,
  writeSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const RECALL_LOG_RETENTION_DAYS = 30

const LOG_FILE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})\.jsonl$/u

export type RecallFailureStage = 'state' | 'model' | 'validate' | 'read' | 'extract' | 'parse' | 'cancel' | 'unknown'

export type RecallFailureCode =
  | 'agent_mismatch'
  | 'state_unavailable'
  | 'model_unavailable'
  | 'invalid_input'
  | 'memory_content_mismatch'
  | 'memory_reference_unavailable'
  | 'memory_slice_unavailable'
  | 'source_unavailable'
  | 'extraction_failed'
  | 'extraction_max_tokens'
  | 'extraction_empty_output'
  | 'invalid_extraction_output'
  | 'unhandled_references'
  | 'cancelled'
  | 'unknown'

export interface RecallLogResult {
  readonly tokenCount: number
  readonly truncated: boolean
  readonly stopReason: 'complete' | 'limit'
  readonly irrelevantRefs: readonly string[]
  readonly unprocessedRefs: readonly string[]
}

export interface RecallLogExtraction {
  /** The extraction call uses the commander model route, not the architect's. */
  readonly role: 'commander'
  readonly provider?: string
  readonly model?: string
  /** Number of extraction LLM calls actually started. */
  readonly calls: number
}

export interface RecallLogFailure {
  readonly stage: RecallFailureStage
  readonly code: RecallFailureCode
}

interface RecallLogCommon {
  readonly sessionId: string
  readonly callId: string
  readonly rootCallId?: string
  readonly question: string
  readonly memories: readonly { readonly ref: string; readonly content: string }[]
  readonly durationMs: number
  readonly extraction: RecallLogExtraction
}

export type RecallLogRecord =
  | (RecallLogCommon & { readonly success: true; readonly result: RecallLogResult })
  | (RecallLogCommon & { readonly success: false; readonly failure: RecallLogFailure })

export interface RecallLogOptions {
  /** Final log directory; defaults to the DSH_HOME-based arch_team recall_logs directory. */
  readonly directory?: string
  readonly now?: () => Date
}

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

function dayKeyOf(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, '0')}-${pad2(month)}-${pad2(day)}`
}

/** Local calendar day used for file names, e.g. 2026-12-23. */
export function recallLogDateKey(date: Date): string {
  return dayKeyOf(date.getFullYear(), date.getMonth() + 1, date.getDate())
}

/** File path for one local calendar day inside the recall log directory. */
export function recallLogFilePath(directory: string, date: Date): string {
  return join(directory, `${recallLogDateKey(date)}.jsonl`)
}

/** Same DSH_HOME convention as the architect memory database. */
export function defaultRecallLogDirectory(): string {
  const root = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  return join(root, 'storages', 'arch_team', 'recall_logs')
}

function localDayOffset(date: Date, offsetDays: number): string {
  const shifted = new Date(date.getFullYear(), date.getMonth(), date.getDate() + offsetDays, 12)
  return recallLogDateKey(shifted)
}

/** Strictly validate YYYY-MM-DD.jsonl as a real calendar day; anything else is not ours to touch. */
function validLogDay(name: string): string | null {
  const match = LOG_FILE_PATTERN.exec(name)
  if (match === null) return null
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const probe = new Date(0)
  probe.setUTCHours(12, 0, 0, 0)
  probe.setUTCFullYear(year, month - 1, day)
  if (probe.getUTCFullYear() !== year || probe.getUTCMonth() !== month - 1 || probe.getUTCDate() !== day) return null
  return `${match[1]}-${match[2]}-${match[3]}`
}

function ensureLogDirectory(directory: string): void {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const stats = lstatSync(directory)
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new Error('recall log directory is not a regular directory')
  }
  if (process.platform !== 'win32') chmodSync(directory, 0o700)
}

function appendLine(path: string, line: string): void {
  let existing: ReturnType<typeof lstatSync> | null = null
  try {
    existing = lstatSync(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  if (existing !== null && (existing.isSymbolicLink() || !existing.isFile())) {
    throw new Error('recall log target is not a regular file')
  }
  const flags = constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0)
  const fd = openSync(path, flags, 0o600)
  try {
    if (process.platform !== 'win32') fchmodSync(fd, 0o600)
    const buffer = Buffer.from(line, 'utf8')
    let offset = 0
    while (offset < buffer.length) {
      const written = writeSync(fd, buffer, offset, buffer.length - offset, null)
      if (written <= 0) throw new Error('recall log write made no progress')
      offset += written
    }
  } finally {
    closeSync(fd)
  }
}

function pruneExpired(directory: string, date: Date): void {
  const cutoff = localDayOffset(date, -(RECALL_LOG_RETENTION_DAYS - 1))
  let names: string[]
  try {
    names = readdirSync(directory)
  } catch {
    return
  }
  for (const name of names) {
    const day = validLogDay(name)
    if (day === null || day >= cutoff) continue
    const path = join(directory, name)
    try {
      const stats = lstatSync(path)
      if (stats.isSymbolicLink() || !stats.isFile()) continue
      unlinkSync(path)
    } catch {
      // Retention is best-effort and must never touch symlinks, directories, or unrelated files.
    }
  }
}

interface StoredRecallLogLine {
  readonly timestamp: string
  readonly sessionId: string
  readonly callId: string
  readonly rootCallId?: string
  readonly question: string
  readonly memories: readonly { readonly ref: string; readonly content: string }[]
  readonly durationMs: number
  readonly success: boolean
  readonly result?: RecallLogResult
  readonly failure?: RecallLogFailure
  readonly extraction: RecallLogExtraction
}

function serializeRecord(record: RecallLogRecord, timestamp: string): string {
  const extraction: RecallLogExtraction = {
    role: 'commander',
    ...(record.extraction.provider === undefined ? {} : { provider: record.extraction.provider }),
    ...(record.extraction.model === undefined ? {} : { model: record.extraction.model }),
    calls: record.extraction.calls,
  }
  const base = {
    timestamp,
    sessionId: record.sessionId,
    callId: record.callId,
    ...(record.rootCallId === undefined || record.rootCallId === '' ? {} : { rootCallId: record.rootCallId }),
    question: record.question,
    memories: record.memories.map(({ ref, content }) => ({ ref, content })),
    durationMs: record.durationMs,
    success: record.success,
  }
  const line: StoredRecallLogLine = record.success
    ? {
      ...base,
      result: {
        tokenCount: record.result.tokenCount,
        truncated: record.result.truncated,
        stopReason: record.result.stopReason,
        irrelevantRefs: [...record.result.irrelevantRefs],
        unprocessedRefs: [...record.result.unprocessedRefs],
      },
      extraction,
    }
    : {
      ...base,
      failure: { stage: record.failure.stage, code: record.failure.code },
      extraction,
    }
  return `${JSON.stringify(line)}\n`
}

/**
 * Append one recall call record as a single JSON line, then prune expired day files.
 * This is best-effort local logging: every filesystem failure is swallowed so the
 * caller's recall result or original exception is never affected.
 */
export function appendRecallLog(record: RecallLogRecord, options: RecallLogOptions = {}): void {
  const directory = options.directory ?? defaultRecallLogDirectory()
  let at: Date
  let line: string
  try {
    at = options.now?.() ?? new Date()
    line = serializeRecord(record, at.toISOString())
  } catch {
    return
  }
  try {
    ensureLogDirectory(directory)
  } catch {
    return
  }
  try {
    pruneExpired(directory, at)
  } catch {
    // Cleanup is best-effort; never block the append.
  }
  try {
    appendLine(recallLogFilePath(directory, at), line)
  } catch {
    // Local logging must not override the business result or original error.
  }
}
