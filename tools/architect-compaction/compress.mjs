#!/usr/bin/env node
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { createLlmClient, readCredential } from './llm.mjs'
import {
  extractUnits,
  loadSession,
  segmentTurns,
  segmentationConfig,
  sourceMap,
} from './session-log.mjs'
import { MemoryStore } from './store.mjs'

const DEFAULT_SESSION_ID = 'session-f1253241-4a42-4d34-bc83-5602d443083b'
const PROMPT_VERSION = 'architect-positive-v1'
const TOKEN_BUDGET = 128 * 1024
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')

function findSessionPath(sessionId) {
  const root = join(homedir(), '.dsh', 'sessions')
  for (const workspace of readdirSync(root, { withFileTypes: true })) {
    if (!workspace.isDirectory()) continue
    const candidate = join(root, workspace.name, sessionId, 'session.v4.jsonl.zstd')
    if (existsSync(candidate)) return candidate
  }
  throw new Error(`cannot find Session ${sessionId}; pass --session-path`)
}

function parseOptions() {
  const { values } = parseArgs({
    options: {
      'session-id': { type: 'string', default: DEFAULT_SESSION_ID },
      'session-path': { type: 'string' },
      db: { type: 'string' },
      out: { type: 'string' },
      'base-url': { type: 'string', default: 'https://vibeg.seer-robotics.cn/anthropic' },
      model: { type: 'string' },
      'credential-file': { type: 'string', default: join(homedir(), '.dsh', '.credentials.yaml') },
      'credential-ref': { type: 'string', default: 'DS_CHAT_API_KEY' },
      'max-segments': { type: 'string' },
      'max-output-tokens': { type: 'string', default: '16384' },
      'dry-run': { type: 'boolean', default: false },
      reset: { type: 'boolean', default: false },
    },
  })
  const outputDir = resolve(values.out ?? join(ROOT, 'artifacts', 'architect-compaction', values['session-id']))
  return {
    sessionId: values['session-id'],
    sessionPath: resolve(values['session-path'] ?? findSessionPath(values['session-id'])),
    dbPath: resolve(values.db ?? join(outputDir, 'memory.sqlite')),
    outputDir,
    baseURL: values['base-url'],
    model: values.model,
    credentialFile: resolve(values['credential-file']),
    credentialRef: values['credential-ref'],
    maxSegments: values['max-segments'] === undefined ? undefined : Number(values['max-segments']),
    maxOutputTokens: Number(values['max-output-tokens']),
    dryRun: values['dry-run'],
    reset: values.reset,
  }
}

async function main() {
  const options = parseOptions()
  if (options.reset) {
    rmSync(options.outputDir, { recursive: true, force: true })
  }
  mkdirSync(options.outputDir, { recursive: true })

  const session = loadSession(options.sessionPath)
  const units = extractUnits(session.events)
  const model = options.model ?? session.header.requestConfig?.model
  if (!model) throw new Error('Session has no routed model; pass --model')
  const apiKey = readCredential(options.credentialFile, options.credentialRef)
  const llm = createLlmClient({
    baseURL: options.baseURL,
    apiKey,
    model,
    maxTokens: options.maxOutputTokens,
  })
  const { segments, tail } = segmentTurns(units)
  const selected = options.maxSegments === undefined ? segments : segments.slice(0, options.maxSegments)

  const plan = {
    sessionId: options.sessionId,
    source: options.sessionPath,
    events: session.events.length,
    turns: units.length,
    segments: segments.length,
    selectedSegments: selected.length,
    tailTurns: tail.length,
    tailTokens: tail.flatMap(turn => turn.entries).reduce((sum, entry) => sum + entry.tokens, 0),
    segmentation: segmentationConfig,
    tokenEstimate: 'ceil(characterCount / 2) + 8',
    model,
  }
  writeFileSync(join(options.outputDir, 'segments.json'), JSON.stringify({
    plan,
    segments: selected.map(segment => ({
      index: segment.index,
      turns: segment.turns,
      tokens: segment.tokens,
      startSeq: segment.startSeq,
      endSeq: segment.endSeq,
      startTime: segment.startTime,
      endTime: segment.endTime,
    })),
    tailTurns: tail.map(turn => ({ turn: turn.turn, tokens: turn.tokens })),
  }, null, 2))
  console.log(JSON.stringify(plan, null, 2))
  if (options.dryRun) return

  const store = new MemoryStore(options.dbPath)

  const runs = []
  try {
    for (const segment of selected) {
      const state = store.segmentState(segment.index)
      if (state.merge?.status === 'completed' && state.merge.applied === 1) {
        console.log(`segment ${segment.index}: complete, skipped`)
        continue
      }

      let summaryRunId = state.summary?.runId
      let summaryEvents
      if (state.summary?.status === 'completed' && state.summary.applied === 1) {
        summaryEvents = store.summaryEventsForRun(summaryRunId)
        console.log(`segment ${segment.index} summary: reused ${summaryEvents.length} facts`)
      } else {
        summaryRunId = store.beginRun({
          sessionId: options.sessionId,
          segment,
          stage: 'summary',
          model,
          promptVersion: PROMPT_VERSION,
        })
        let summary
        try {
          summary = await llm.summarize(segment, AbortSignal.timeout(10 * 60 * 1000))
          store.completeRun(summaryRunId, summary)
          runs.push({
            segment: segment.index,
            stage: 'summary',
            turns: segment.turns,
            facts: summary.facts.length,
            usage: summary.usage,
          })
          summaryEvents = store.recordSummaryEvents(
            options.sessionId,
            summaryRunId,
            summary.facts,
            sourceMap(segment),
          )
          console.log(`segment ${segment.index} summary: ${summary.facts.length} facts`)
        } catch (error) {
          store.failRun(summaryRunId, error, typeof error?.rawOutput === 'string' ? error.rawOutput : null)
          throw error
        }
      }
      if (summaryEvents === undefined || summaryEvents.length === 0) {
        summaryEvents = store.summaryEventsForRun(summaryRunId)
      }
      const history = store.activeHistory()
      const mergeRunId = store.beginRun({
        sessionId: options.sessionId,
        segment,
        stage: 'merge',
        model,
        promptVersion: PROMPT_VERSION,
      })
      let merged
      try {
        merged = await llm.merge(history, summaryEvents, AbortSignal.timeout(10 * 60 * 1000))
        store.completeRun(mergeRunId, merged)
        store.applyMergeResults(options.sessionId, mergeRunId, merged.results)
        runs.push({
          segment: segment.index,
          stage: 'merge',
          history: history.length,
          facts: summaryEvents.length,
          results: merged.results.length,
          usage: merged.usage,
        })
        console.log(`segment ${segment.index} merge: ${history.length} history + ${summaryEvents.length} new`)
      } catch (error) {
        store.failRun(mergeRunId, error, typeof error?.rawOutput === 'string' ? error.rawOutput : null)
        throw error
      }
    }

    const snapshot = store.renderActive(TOKEN_BUDGET)
    const outputPath = join(options.outputDir, 'compressed.md')
    writeFileSync(outputPath, `# 架构师压缩记忆\n\n${snapshot.text}`)
    store.saveSnapshot(options.sessionId, outputPath, snapshot)
    writeFileSync(join(options.outputDir, 'report.json'), JSON.stringify({
      plan,
      runs,
      snapshot: {
        path: outputPath,
        tokenCount: snapshot.tokenCount,
        factCount: snapshot.factCount,
        lastEventTime: snapshot.lastEventTime,
      },
    }, null, 2))
    console.log(JSON.stringify({
      output: outputPath,
      database: options.dbPath,
      facts: snapshot.factCount,
      tokens: snapshot.tokenCount,
    }, null, 2))
  } finally {
    store.close()
  }
}

main().catch(error => {
  console.error(error)
  process.exitCode = 1
})
