import { describe, expect, it, vi } from 'vitest'

vi.mock('../src/architect-terminal.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/architect-terminal.ts')>()
  return { ...actual, appendUserDisplay: () => undefined }
})
import type { Agent, ModelSelection, PreStepDecision } from '@deepseek-ai/dsh-agent'
import type { Context } from '@deepseek-ai/cordis'
import { ReasoningEffortId, createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import { CACHE_GUARD_LABEL_COMPACT, CACHE_GUARD_LABEL_STOP, CACHE_GUARD_QUESTION_ID } from '../src/cache-guard-contract.ts'
import { CacheGuard } from '../src/host/cache-guard.ts'
import { gatePreStepUserInput } from '../src/user-input-gate.ts'

const selection: ModelSelection = {
  provider: 'gpt', model: 'gpt-test', reasoningEffort: ReasoningEffortId('high'),
}

function tool(name: string) {
  return { name, description: name, parameters: { type: 'object' as const, properties: {} } }
}

function guardFixture(input: {
  readonly choose: '先压缩' | '停止任务' | '跳过' | undefined
  readonly silentMode?: boolean
  readonly compactError?: boolean
}) {
  const message = createUserMessage({ content: [{ type: 'text', text: '继续' }], source: { kind: 'user' } })
  const baselineTools = [tool('reply_user')]
  const currentTools = [tool('delegate')]
  const send = vi.fn()
  const ask = vi.fn(async () => ({
    answers: [{
      id: CACHE_GUARD_QUESTION_ID,
      selected: input.choose === undefined ? [] : [input.choose],
    }],
  }))
  const execute = vi.fn(async () => input.compactError === true
    ? { commandId: 'compact-1', result: { kind: 'error' as const, text: '压缩失败' } }
    : { commandId: 'compact-1', result: { kind: 'success' as const, text: 'Compacted' } })
  const systemEvent = {
    type: 'system/message' as const, seq: SessionSeq(1), time: 1, surfaceOp: 'append' as const,
    data: {
      turn: 1, step: 1,
      message: { role: 'system' as const, source: { kind: 'system-prompt' as const }, id: 'system',
        content: [{ type: 'text' as const, text: 'architect prompt' }] },
    },
  }
  const toolHistory = { tools: baselineTools, updates: [] }
  const session = {
    requestHeader: () => ({
      config: { provider: selection.provider, model: selection.model, reasoningEffort: selection.reasoningEffort, maxTokens: 128_000 },
      tools: baselineTools,
    }),
    surface: { nodes: [SessionSeq(1)] },
    eventAt: () => systemEvent,
    toolHistory: () => toolHistory,
    snapshotEvents: () => [],
  }
  const agent = {
    id: 'architect',
    session,
    ctx: {
      tools: { getAll: () => currentTools },
      systemPrompt: { assemble: async () => ({ sections: [{ name: 'architect', text: 'architect prompt' }], contexts: [], variables: {}, tools: currentTools }) },
    },
    whenIdle: async () => undefined,
    send,
  } as unknown as Agent
  const ctx = {
    userQuestions: { ask },
    agents: { turnBoundaryOf: () => ({ lastTurn: 1 }) },
    tokenMeter: { contextPressure: () => ({ pressureTokens: 100_000, contextWindow: 786_000 }) },
    agentPresets: { serviceFor: () => ({ previewCompactNow: () => ({ shadowedTokenCount: 96_000 }) }) },
    get: (name: string) => name === 'commands' ? { execute } : undefined,
  } as unknown as Context
  const guard = new CacheGuard(ctx, () => 38_500, () => input.silentMode ?? false)
  return { agent, ask, execute, send, guard, message }
}

async function admit(guard: CacheGuard, agent: Agent, message: ReturnType<typeof createUserMessage>, count: { n: number }) {
  const requested: PreStepDecision = { kind: 'enter', messages: [message] }
  return gatePreStepUserInput({
    role: 'architect',
    userInputCount: 1,
    modelSelection: selection,
    requested,
    guard: decision => guard.guard({
      agent, role: 'architect', step: 1, messages: [message], selection,
      decision, signal: new AbortController().signal,
    }),
    recordAccepted: async () => { count.n += 1 },
  })
}

async function waitForSend(send: ReturnType<typeof vi.fn>) {
  await vi.waitFor(() => expect(send).toHaveBeenCalled())
}

describe('real CacheGuard and pre-step user accounting gate', () => {
  it('does not record a user input when silent compaction rejects and requeues the same message; the re-admitted message records once', async () => {
    const f = guardFixture({ choose: undefined, silentMode: true })
    const count = { n: 0 }
    const first = await admit(f.guard, f.agent, f.message, count)
    expect(first.kind).toBe('reject')
    expect(count.n).toBe(0)
    await waitForSend(f.send)
    // The real CacheGuard handed back the exact same immutable message after /compact.
    expect(f.send).toHaveBeenCalledWith(f.message, 'next-turn', true)
    const second = await admit(f.guard, f.agent, f.message, count)
    expect(second.kind).toBe('enter')
    expect(count.n).toBe(1)
    expect(f.ask).not.toHaveBeenCalled()
  })

  it('does not record on manual compact or stop; compact-success requeue records once on re-admission', async () => {
    const manual = guardFixture({ choose: CACHE_GUARD_LABEL_COMPACT })
    const count = { n: 0 }
    expect((await admit(manual.guard, manual.agent, manual.message, count)).kind).toBe('reject')
    expect(count.n).toBe(0)
    await waitForSend(manual.send)
    expect(manual.send).toHaveBeenCalledWith(manual.message, 'next-turn', true)
    expect((await admit(manual.guard, manual.agent, manual.message, count)).kind).toBe('enter')
    expect(count.n).toBe(1)

    const stop = guardFixture({ choose: CACHE_GUARD_LABEL_STOP })
    const stopped = { n: 0 }
    expect((await admit(stop.guard, stop.agent, stop.message, stopped)).kind).toBe('reject')
    expect(stopped.n).toBe(0)
    expect(stop.send).not.toHaveBeenCalled()
  })

  it('does not record when compaction fails (no requeue occurs)', async () => {
    const f = guardFixture({ choose: undefined, silentMode: true, compactError: true })
    const count = { n: 0 }
    expect((await admit(f.guard, f.agent, f.message, count)).kind).toBe('reject')
    expect(count.n).toBe(0)
    expect(f.send).not.toHaveBeenCalled()
  })

  it('records once on direct enter with no cache guard request and never records on a rejected non-enter decision', async () => {
    const count = { n: 0 }
    const requested: PreStepDecision = { kind: 'enter', messages: [] }
    const guarded = vi.fn(async (decision: PreStepDecision) => decision)
    const decision = await gatePreStepUserInput({
      role: 'architect', userInputCount: 1, modelSelection: selection, requested,
      guard: guarded, recordAccepted: async () => { count.n += 1 },
    })
    expect(decision).toBe(requested)
    expect(count.n).toBe(1)

    const rejected = await gatePreStepUserInput({
      role: 'architect', userInputCount: 1, modelSelection: selection, requested,
      guard: async () => ({ kind: 'reject' }), recordAccepted: async () => { count.n += 1 },
    })
    expect(rejected.kind).toBe('reject')
    expect(count.n).toBe(1)
    // Non-architect roles (and other paths that do not carry user inputs) never record architect user input.
    await gatePreStepUserInput({
      role: 'commander', userInputCount: 1, modelSelection: selection, requested,
      guard: async () => requested, recordAccepted: async () => { count.n += 1 },
    })
    await gatePreStepUserInput({
      role: 'architect', userInputCount: 0, modelSelection: selection, requested,
      guard: async () => requested, recordAccepted: async () => { count.n += 1 },
    })
    expect(count.n).toBe(1)
  })

  it('forwards a two-message batch count only after admission and records one two-message batch', async () => {
    const counts: number[] = []
    const requested: PreStepDecision = { kind: 'enter', messages: [] }
    const result = await gatePreStepUserInput({
      role: 'architect', userInputCount: 2, modelSelection: selection, requested,
      guard: async decision => decision,
      recordAccepted: async () => { counts.push(2) },
    })
    expect(result).toBe(requested)
    expect(counts).toEqual([2])
  })

  it('does not charge user ledger for non-user / waiting reject or terminal empty-enter flows', async () => {
    let records = 0
    const requested: PreStepDecision = { kind: 'enter', messages: [] }
    await gatePreStepUserInput({
      role: 'architect', userInputCount: 0, modelSelection: selection, requested,
      guard: async () => requested, recordAccepted: async () => { records += 1 },
    })
    expect(records).toBe(0)
    const rejected: PreStepDecision = { kind: 'reject' }
    await gatePreStepUserInput({
      role: 'architect', userInputCount: 2, modelSelection: selection, requested,
      guard: async () => rejected, recordAccepted: async () => { records += 1 },
    })
    expect(records).toBe(0)
  })
})
