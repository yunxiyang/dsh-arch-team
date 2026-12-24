import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  appendRecallLog,
  defaultRecallLogDirectory,
  RECALL_LOG_RETENTION_DAYS,
  recallLogDateKey,
  recallLogFilePath,
  type RecallLogRecord,
} from '../src/recall-log.ts'

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function tempRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix))
  roots.push(root)
  return root
}

function sampleRecord(question = '问题', content = '记忆正文'): RecallLogRecord {
  return {
    sessionId: 'session-log',
    callId: 'call-log',
    rootCallId: 'call-log-root',
    question,
    memories: [{ ref: 'S1M1', content }],
    durationMs: 12,
    success: true,
    result: { tokenCount: 3, truncated: false, stopReason: 'complete', irrelevantRefs: [], unprocessedRefs: [] },
    extraction: { role: 'commander', provider: 'commander-provider', model: 'commander-model', calls: 1 },
  }
}

function dayFile(directory: string, offsetDays: number, base = new Date(2026, 11, 23, 12, 0, 0)): string {
  return recallLogFilePath(directory, new Date(base.getFullYear(), base.getMonth(), base.getDate() + offsetDays, 12))
}

describe('recall call log storage', () => {
  it('resolves its directory from DSH_HOME using the same root as memory', () => {
    const root = tempRoot('arch-recall-log-home-')
    const previous = process.env.DSH_HOME
    try {
      process.env.DSH_HOME = root
      expect(defaultRecallLogDirectory()).toBe(join(root, 'storages', 'arch_team', 'recall_logs'))
    } finally {
      if (previous === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previous
    }
  })

  it('appends one private JSON line per call by local day and escapes embedded newlines', () => {
    const root = tempRoot('arch-recall-log-format-')
    const directory = join(root, 'recall_logs')
    const day1 = new Date(2026, 11, 23, 23, 59, 30)
    appendRecallLog(sampleRecord('第一行\n第二行\r\n"引号"', '内容\n含换行'), { directory, now: () => day1 })
    const file1 = recallLogFilePath(directory, day1)
    const raw1 = readFileSync(file1, 'utf8')
    expect(raw1.endsWith('\n')).toBe(true)
    expect(raw1.split('\n')).toHaveLength(2)
    const parsed1 = JSON.parse(raw1.trimEnd()) as Record<string, any>
    expect(parsed1).toMatchObject({
      timestamp: day1.toISOString(),
      sessionId: 'session-log',
      callId: 'call-log',
      rootCallId: 'call-log-root',
      question: '第一行\n第二行\r\n"引号"',
      memories: [{ ref: 'S1M1', content: '内容\n含换行' }],
      durationMs: 12,
      success: true,
      result: { tokenCount: 3, truncated: false, stopReason: 'complete', irrelevantRefs: [], unprocessedRefs: [] },
      extraction: { role: 'commander', provider: 'commander-provider', model: 'commander-model', calls: 1 },
    })
    if (process.platform !== 'win32') {
      expect(statSync(directory).mode & 0o777).toBe(0o700)
      expect(statSync(file1).mode & 0o777).toBe(0o600)
    }
    expect(recallLogDateKey(day1)).toBe('2026-12-23')

    const day2 = new Date(2026, 11, 24, 0, 0, 30)
    appendRecallLog(sampleRecord('次日', '内容2'), { directory, now: () => day2 })
    const file2 = recallLogFilePath(directory, day2)
    expect(file2).not.toBe(file1)
    expect(readFileSync(file1, 'utf8').trimEnd().split('\n')).toHaveLength(1)
    expect(readFileSync(file2, 'utf8').trimEnd().split('\n')).toHaveLength(1)
    expect(JSON.parse(readFileSync(file2, 'utf8').trimEnd())).toMatchObject({ timestamp: day2.toISOString(), question: '次日' })
  })

  it('prunes only expired regular day files and leaves unrelated entries and symlinks alone', () => {
    const root = tempRoot('arch-recall-log-retain-')
    const directory = join(root, 'recall_logs')
    mkdirSync(directory, { recursive: true })
    const now = new Date(2026, 11, 23, 12, 0, 0)
    const expired = dayFile(directory, -RECALL_LOG_RETENTION_DAYS) // 2026-11-23
    const boundary = dayFile(directory, -(RECALL_LOG_RETENTION_DAYS - 1)) // 2026-11-24
    const recent = dayFile(directory, -1)
    const invalidOld = join(directory, '2025-02-30.jsonl')
    const unrelated = join(directory, 'notes.txt')
    const oldDirectory = join(directory, '2024-01-01.jsonl')
    const sentinel = join(root, 'sentinel.txt')
    writeFileSync(expired, 'expired\n')
    writeFileSync(boundary, 'boundary\n')
    writeFileSync(recent, 'recent\n')
    writeFileSync(invalidOld, 'invalid-date\n')
    writeFileSync(unrelated, 'unrelated\n')
    writeFileSync(sentinel, 'sentinel\n')
    mkdirSync(oldDirectory)
    const oldSymlink = join(directory, '2023-12-31.jsonl')
    if (process.platform !== 'win32') symlinkSync(sentinel, oldSymlink)

    appendRecallLog(sampleRecord('今天', '内容'), { directory, now: () => now })

    expect(existsSync(expired)).toBe(false)
    expect(existsSync(boundary)).toBe(true)
    expect(existsSync(recent)).toBe(true)
    expect(existsSync(invalidOld)).toBe(true)
    expect(existsSync(unrelated)).toBe(true)
    expect(existsSync(oldDirectory)).toBe(true)
    expect(readFileSync(sentinel, 'utf8')).toBe('sentinel\n')
    if (process.platform !== 'win32') {
      expect(lstatSync(oldSymlink).isSymbolicLink()).toBe(true)
      expect(existsSync(oldSymlink)).toBe(true)
    }
    expect(JSON.parse(readFileSync(recallLogFilePath(directory, now), 'utf8').trimEnd())).toMatchObject({ question: '今天' })
    expect(readdirSync(directory)).toContain('2026-12-23.jsonl')
    expect(readdirSync(directory)).not.toContain('2026-11-23.jsonl')
  })

  it('does not follow a symlinked day file or a symlinked log directory', () => {
    if (process.platform === 'win32') return
    const root = tempRoot('arch-recall-log-symlink-')
    const directory = join(root, 'recall_logs')
    mkdirSync(directory, { recursive: true })
    const now = new Date(2026, 11, 23, 12, 0, 0)
    const sentinel = join(root, 'sentinel.txt')
    writeFileSync(sentinel, 'untouched\n')
    const target = recallLogFilePath(directory, now)
    symlinkSync(sentinel, target)

    appendRecallLog(sampleRecord('不应写入软链目标', '内容'), { directory, now: () => now })
    expect(readFileSync(sentinel, 'utf8')).toBe('untouched\n')
    expect(lstatSync(target).isSymbolicLink()).toBe(true)

    const realDirectory = join(root, 'real_logs')
    mkdirSync(realDirectory)
    const linkedDirectory = join(root, 'linked_logs')
    symlinkSync(realDirectory, linkedDirectory)
    appendRecallLog(sampleRecord('不应写入软链目录', '内容'), { directory: linkedDirectory, now: () => now })
    expect(readdirSync(realDirectory)).toEqual([])
  })

  it('never throws when the log destination is not writable or the clock is invalid', () => {
    const root = tempRoot('arch-recall-log-failure-')
    const blocked = join(root, 'blocked')
    writeFileSync(blocked, 'not a directory')
    expect(() => appendRecallLog(sampleRecord(), { directory: blocked })).not.toThrow()
    expect(readFileSync(blocked, 'utf8')).toBe('not a directory')
    const directory = join(root, 'recall_logs')
    expect(() => appendRecallLog(sampleRecord(), { directory, now: () => new Date(Number.NaN) })).not.toThrow()
    expect(existsSync(directory)).toBe(false)
  })
})
