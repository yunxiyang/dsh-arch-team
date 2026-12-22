import { describe, expect, it, vi } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createAssistantMessage } from '@deepseek-ai/dsh-llm'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import type { CheckpointState } from '../src/state/schema.ts'
import {
  COMMANDER_CONTEXT_GROWTH_LIMIT,
  CONTEXT_GROWTH_LIMIT,
  ContextCheckpoint,
} from '../src/host/context-checkpoint.ts'

function boundaryEvents(anchorTokens: number) {
  return [
    { type: 'compaction/end', data: {} },
    {
      type: 'assistant/message',
      data: {
        usage: {
          inputTokens: anchorTokens,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
        },
      },
    },
  ]
}

function fixture(preset = 'arch-team-executor', anchorTokens = 0) {
  let totalTokens = anchorTokens
  let replayTokens = 0
  const guards: Array<(execution: never) => string | undefined> = []
  const session = { id: 'executor-1', snapshotEvents: () => boundaryEvents(anchorTokens) }
  const agent = {
    id: 'executor-1',
    session,
    ctx: {},
  } as unknown as Agent
  const tokenMeter = {
    measure: vi.fn(() => ({ totalTokens })),
  }
  const tools = {
    guard: vi.fn((guard: (execution: never) => string | undefined) => {
      guards.push(guard)
      return () => undefined
    }),
  }
  const agentPresets = {
    composedPreset: vi.fn(() => preset),
  }
  const checkpoint = new ContextCheckpoint({
    tokenMeter,
    tools,
    agentPresets,
  } as never, undefined, () => replayTokens)
  return {
    agent,
    agentPresets,
    checkpoint,
    guards,
    setReplayTokens: (value: number) => { replayTokens = value },
    setTokens: (value: number) => { totalTokens = value },
    tokenMeter,
    tools,
  }
}


function fixtureWithStore(store: {
  readCheckpoint: (id: string) => CheckpointState | null
  writeCheckpoint: (id: string, state: CheckpointState) => Promise<void>
}, preset = 'arch-team-executor', anchorTokens = 0) {
  let totalTokens = anchorTokens
  const guards: Array<(execution: never) => string | undefined> = []
  const session = { id: 'executor-1', snapshotEvents: () => boundaryEvents(anchorTokens) }
  const agent = { id: 'executor-1', session, ctx: {} } as unknown as Agent
  const checkpoint = new ContextCheckpoint({
    tokenMeter: { measure: () => ({ totalTokens }) },
    tools: { guard: (guard: (execution: never) => string | undefined) => { guards.push(guard); return () => undefined } },
    agentPresets: { composedPreset: () => preset },
  } as never, store as never, () => 0)
  return { agent, checkpoint, guards, setTokens: (value: number) => { totalTokens = value } }
}

describe('member context checkpoint', () => {
  it('triggers once when context growth first reaches 24K', () => {
    const f = fixture('arch-team-executor', 10_000)
    f.checkpoint.observe(f.agent, 1, 1)

    f.setTokens(10_000 + CONTEXT_GROWTH_LIMIT - 1)
    f.checkpoint.observe(f.agent, 1, 2)
    expect(f.checkpoint.pendingOf(f.agent)).toBe(false)

    f.setTokens(10_000 + CONTEXT_GROWTH_LIMIT)
    f.checkpoint.observe(f.agent, 1, 3)
    expect(f.checkpoint.pendingOf(f.agent)).toBe(true)
  })

  it('includes replay reasoning tokens in the 24K growth check', () => {
    const f = fixture('arch-team-executor', 10_000)
    f.checkpoint.observe(f.agent, 1, 1)

    f.setTokens(10_000 + CONTEXT_GROWTH_LIMIT - 1_000)
    f.setReplayTokens(1_000)
    f.checkpoint.observe(f.agent, 1, 2)

    expect(f.checkpoint.pendingOf(f.agent)).toBe(true)
  })

  it('uses 12K for commander while other members keep 24K', () => {
    const commander = fixture('arch-team-commander', 10_000)
    commander.checkpoint.observe(commander.agent, 1, 1)
    commander.setTokens(10_000 + COMMANDER_CONTEXT_GROWTH_LIMIT - 1)
    commander.checkpoint.observe(commander.agent, 1, 2)
    expect(commander.checkpoint.pendingOf(commander.agent)).toBe(false)
    commander.setTokens(10_000 + COMMANDER_CONTEXT_GROWTH_LIMIT)
    commander.checkpoint.observe(commander.agent, 1, 3)
    expect(commander.checkpoint.pendingOf(commander.agent)).toBe(true)

    const executor = fixture('arch-team-executor', 10_000)
    executor.checkpoint.observe(executor.agent, 1, 1)
    executor.setTokens(10_000 + COMMANDER_CONTEXT_GROWTH_LIMIT)
    executor.checkpoint.observe(executor.agent, 1, 2)
    expect(executor.checkpoint.pendingOf(executor.agent)).toBe(false)
    executor.setTokens(10_000 + CONTEXT_GROWTH_LIMIT)
    executor.checkpoint.observe(executor.agent, 1, 3)
    expect(executor.checkpoint.pendingOf(executor.agent)).toBe(true)
  })

  it('reanchors after notify_commander and can trigger again after another 24K', () => {
    const f = fixture('arch-team-executor', 5_000)
    f.checkpoint.observe(f.agent, 1, 1)
    f.setTokens(5_000 + CONTEXT_GROWTH_LIMIT)
    f.checkpoint.observe(f.agent, 1, 2)

    expect(f.checkpoint.pendingOf(f.agent)).toBe(true)
    f.checkpoint.consume(f.agent)
    expect(f.checkpoint.pendingOf(f.agent)).toBe(false)

    f.setTokens(60_000)
    f.checkpoint.observe(f.agent, 1, 3)
    expect(f.checkpoint.pendingOf(f.agent)).toBe(false)

    f.setTokens(60_000 + CONTEXT_GROWTH_LIMIT)
    f.checkpoint.observe(f.agent, 1, 4)
    expect(f.checkpoint.pendingOf(f.agent)).toBe(true)
  })

  it('keeps the checkpoint anchor across turns and resumed Agent instances', () => {
    const f = fixture('arch-team-executor', 5_000)
    f.checkpoint.observe(f.agent, 1, 1)
    f.setTokens(5_000 + CONTEXT_GROWTH_LIMIT)
    f.checkpoint.observe(f.agent, 1, 2)
    expect(f.checkpoint.pendingOf(f.agent)).toBe(true)
    f.checkpoint.consume(f.agent)
    f.setTokens(5_000 + CONTEXT_GROWTH_LIMIT)
    f.checkpoint.observe(f.agent, 1, 3)

    const resumed = { ...f.agent, ctx: {} } as unknown as Agent
    f.setTokens(5_000 + CONTEXT_GROWTH_LIMIT * 2 - 1)
    f.checkpoint.observe(resumed, 2, 1)
    expect(f.checkpoint.pendingOf(resumed)).toBe(false)

    f.setTokens(5_000 + CONTEXT_GROWTH_LIMIT * 2 + 1)
    f.checkpoint.observe(resumed, 2, 2)
    expect(f.checkpoint.pendingOf(resumed)).toBe(true)
  })

  it('bootstraps an old session from the last compaction boundary', async () => {
    const events = [
      { type: 'compaction/end', data: {} },
      {
        type: 'assistant/message',
        data: { usage: { inputTokens: 180_640, outputTokens: 2_475, cacheReadTokens: 4_736, cacheWriteTokens: 0 } },
      },
    ]
    const session = { id: 'executor-1', snapshotEvents: () => events }
    const agent = { id: 'executor-1', session, ctx: {} } as unknown as Agent
    const persisted = new Map<string, CheckpointState>()
    let total = 187_851 + COMMANDER_CONTEXT_GROWTH_LIMIT - 1
    const checkpoint = new ContextCheckpoint({
      tokenMeter: { measure: () => ({ totalTokens: total }) },
      tools: { guard: () => () => undefined },
      agentPresets: { composedPreset: () => 'arch-team-commander' },
    } as never, {
      readCheckpoint: (id: string) => persisted.get(id) ?? null,
      writeCheckpoint: async (id: string, state: CheckpointState) => { persisted.set(id, state) },
    } as never)
    checkpoint.observe(agent, 1, 1)
    await vi.waitFor(() => {
      expect(persisted.get('executor-1')?.anchorTokens).toBe(187_851)
    })
    expect(checkpoint.pendingOf(agent)).toBe(false)
    total = 187_851 + COMMANDER_CONTEXT_GROWTH_LIMIT
    checkpoint.observe(agent, 2, 1)
    expect(checkpoint.pendingOf(agent)).toBe(true)
  })

  it('bootstraps an old session from the last notify_architect result', async () => {
    const events = [
      { type: 'tool/call', data: { callId: 'notify-1', name: 'notify_architect' } },
      {
        type: 'tool/result',
        data: {
          message: {
            source: { kind: 'tool', callId: 'notify-1' },
            content: [{ type: 'text', text: '已通知。' }],
          },
        },
      },
      {
        type: 'assistant/message',
        data: { usage: { inputTokens: 80_600, outputTokens: 2_000, cacheReadTokens: 1_400, cacheWriteTokens: 0 } },
      },
    ]
    const session = { id: 'executor-1', snapshotEvents: () => events }
    const agent = { id: 'executor-1', session, ctx: {} } as unknown as Agent
    const persisted = new Map<string, CheckpointState>()
    let total = 84_000
    const checkpoint = new ContextCheckpoint({
      tokenMeter: { measure: () => ({ totalTokens: total }) },
      tools: { guard: () => () => undefined },
      agentPresets: { composedPreset: () => 'arch-team-commander' },
    } as never, {
      readCheckpoint: (id: string) => persisted.get(id) ?? null,
      writeCheckpoint: async (id: string, state: CheckpointState) => { persisted.set(id, state) },
    } as never)

    checkpoint.observe(agent, 1, 1)
    await vi.waitFor(() => {
      expect(persisted.get('executor-1')?.anchorTokens).toBe(84_000)
    })
    expect(checkpoint.pendingOf(agent)).toBe(false)
  })

  it('includes replay tokens visible at the checkpoint boundary', async () => {
    const replayState = {
      blocks: [{ type: 'reasoning', thinkingSignature: 'x'.repeat(2_000) }],
    }
    const events = [
      { type: 'compaction/end', data: {} },
      {
        type: 'assistant/message',
        seq: SessionSeq(2),
        time: 1,
        surfaceOp: 'append',
        data: {
          turn: 1,
          step: 1,
          message: createAssistantMessage({
            content: [{ type: 'reasoning', text: '' }],
            source: { provider: 'openai', model: 'gpt', replayState },
          }),
          stream: [],
          usage: {
            inputTokens: 10_000,
            outputTokens: 0,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
          },
        },
      },
    ]
    const session = { id: 'executor-1', snapshotEvents: () => events }
    const agent = { id: 'executor-1', session, ctx: {} } as unknown as Agent
    const persisted = new Map<string, CheckpointState>()
    const checkpoint = new ContextCheckpoint({
      tokenMeter: { measure: () => ({ totalTokens: 10_000 }) },
      tools: { guard: () => () => undefined },
      agentPresets: { composedPreset: () => 'arch-team-commander' },
    } as never, {
      readCheckpoint: (id: string) => persisted.get(id) ?? null,
      writeCheckpoint: async (id: string, state: CheckpointState) => { persisted.set(id, state) },
    } as never, () => 0)

    checkpoint.observe(agent, 1, 1)
    await vi.waitFor(() => {
      expect(persisted.get('executor-1')?.anchorTokens).toBe(
        10_000 + Math.ceil(JSON.stringify(replayState).length / 2) + 8,
      )
    })
  })

  it('reanchors from the post-compaction size plus replay tokens', () => {
    const f = fixture('arch-team-executor', 50_000)
    f.checkpoint.observe(f.agent, 1, 1)

    f.setTokens(20_000)
    f.setReplayTokens(1_000)
    f.checkpoint.resetAnchor(f.agent)

    f.setTokens(20_000 + CONTEXT_GROWTH_LIMIT - 1)
    f.checkpoint.observe(f.agent, 1, 2)
    expect(f.checkpoint.pendingOf(f.agent)).toBe(false)

    f.setTokens(20_000 + CONTEXT_GROWTH_LIMIT)
    f.checkpoint.observe(f.agent, 1, 3)
    expect(f.checkpoint.pendingOf(f.agent)).toBe(true)
  })

  it('restores the checkpoint anchor from storage after a process restart', async () => {
    const persisted = new Map<string, CheckpointState>()
    const store = {
      readCheckpoint: (id: string) => persisted.get(id) ?? null,
      writeCheckpoint: async (id: string, state: CheckpointState) => {
        persisted.set(id, state)
      },
    }
    const first = fixtureWithStore(store, 'arch-team-executor', 5_000)
    first.setTokens(5_000)
    first.checkpoint.observe(first.agent, 1, 1)
    first.setTokens(5_000 + CONTEXT_GROWTH_LIMIT)
    first.checkpoint.observe(first.agent, 1, 2)
    expect(first.checkpoint.pendingOf(first.agent)).toBe(true)
    await vi.waitFor(() => {
      expect(persisted.get('executor-1')).toMatchObject({ anchorTokens: 5_000, pending: true })
    })

    const second = fixtureWithStore(store, 'arch-team-executor', 5_000)
    second.setTokens(5_000 + CONTEXT_GROWTH_LIMIT * 2)
    second.checkpoint.observe(second.agent, 2, 1)
    expect(second.checkpoint.pendingOf(second.agent)).toBe(true)
  })

  it('uses a global guard that denies guarded roles except their notify tool', () => {
    const f = fixture('arch-team-executor', 5_000)
    f.checkpoint.observe(f.agent, 1, 1)
    f.setTokens(5_000 + CONTEXT_GROWTH_LIMIT)
    f.checkpoint.observe(f.agent, 1, 2)
    const dispose = f.checkpoint.installGuard()
    const guard = f.guards[0]!

    expect(f.tools.guard).toHaveBeenCalledOnce()
    const denied = { name: 'bash', arguments: { command: 'pwd' }, agent: f.agent }
    const notice = guard(denied as never)
    expect(notice).toContain('notify_commander')
    expect(f.checkpoint.interruptedOf(f.agent)).toEqual([{
      name: 'bash',
      arguments: { command: 'pwd' },
    }])
    expect(guard({ name: 'notify_commander', agent: f.agent } as never)).toBeUndefined()
    f.checkpoint.consume(f.agent)
    expect(f.checkpoint.interruptedOf(f.agent)).toEqual([])
    expect(guard({ name: 'bash', agent: f.agent } as never)).toBeUndefined()
    dispose()
  })

  it('guards the commander with notify_architect and leaves the architect unguarded', () => {
    const commander = fixture('arch-team-commander', 1_000)
    commander.checkpoint.observe(commander.agent, 1, 1)
    commander.setTokens(1_000 + COMMANDER_CONTEXT_GROWTH_LIMIT)
    commander.checkpoint.observe(commander.agent, 1, 2)
    const guard = (() => {
      commander.checkpoint.installGuard()
      return commander.guards[0]!
    })()
    expect(guard({ name: 'delegate', arguments: {}, agent: commander.agent } as never))
      .toContain('notify_architect')
    expect(guard({ name: 'notify_architect', agent: commander.agent } as never)).toBeUndefined()

    const architect = fixture('arch-team-architect', 1_000)
    architect.checkpoint.observe(architect.agent, 1, 1)
    architect.setTokens(1_000 + CONTEXT_GROWTH_LIMIT)
    architect.checkpoint.observe(architect.agent, 1, 2)
    architect.checkpoint.installGuard()
    expect(architect.guards[0]!({ name: 'bash', arguments: {}, agent: architect.agent } as never)).toBeUndefined()
  })

  it('atomically takes pending interrupted calls and clears the checkpoint state', () => {
    const f = fixture('arch-team-executor', 5_000)
    f.checkpoint.observe(f.agent, 1, 1)
    f.setTokens(5_000 + CONTEXT_GROWTH_LIMIT)
    f.checkpoint.observe(f.agent, 1, 2)
    f.checkpoint.installGuard()
    const guard = f.guards[0]!
    guard({ name: 'bash', arguments: { command: 'pwd' }, agent: f.agent, callId: 'model-1' } as never)
    guard({ name: 'write', arguments: { file_path: 'x' }, agent: f.agent, callId: 'model-2' } as never)

    expect(f.checkpoint.takeInterrupted(f.agent)).toEqual([
      { name: 'bash', arguments: { command: 'pwd' } },
      { name: 'write', arguments: { file_path: 'x' } },
    ])
    expect(f.checkpoint.takeInterrupted(f.agent)).toEqual([])
    expect(f.checkpoint.interruptedOf(f.agent)).toEqual([])
    expect(f.checkpoint.pendingOf(f.agent)).toBe(false)
    // Now that the checkpoint is consumed, ordinary calls are not blocked again.
    expect(guard({ name: 'bash', arguments: { command: 'pwd' }, agent: f.agent, callId: 'model-3' } as never)).toBeUndefined()
  })

  it('bypasses only callIds explicitly claimed by this checkpoint instance, never a reserved prefix', () => {
    const f = fixture('arch-team-executor', 5_000)
    f.checkpoint.observe(f.agent, 1, 1)
    f.setTokens(5_000 + CONTEXT_GROWTH_LIMIT)
    f.checkpoint.observe(f.agent, 1, 2)
    f.checkpoint.installGuard()
    const guard = f.guards[0]!
    // A model-chosen id mimicking a replay prefix must not bypass the checkpoint.
    expect(guard({ name: 'bash', arguments: { command: 'pwd' }, agent: f.agent, callId: 'arch-team-replay-fake' } as never)).toContain('notify_commander')
  })

  it('rejects checkpoint initialization when no boundary exists', () => {
    const session = { id: 'executor-1', snapshotEvents: () => [] }
    const agent = { id: 'executor-1', session, ctx: {} } as unknown as Agent
    const checkpoint = new ContextCheckpoint({
      tokenMeter: { measure: () => ({ totalTokens: 5_000 }) },
      tools: { guard: () => () => undefined },
      agentPresets: { composedPreset: () => 'arch-team-executor' },
    } as never)

    expect(() => checkpoint.observe(agent, 1, 1)).toThrow(/no notify_architect result or compaction boundary/)
  })
})
