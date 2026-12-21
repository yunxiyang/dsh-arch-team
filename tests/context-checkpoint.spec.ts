import { describe, expect, it, vi } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { CheckpointState } from '../src/state/schema.ts'
import { CONTEXT_GROWTH_LIMIT, ContextCheckpoint } from '../src/host/context-checkpoint.ts'

function fixture(preset = 'arch-team-executor') {
  let totalTokens = 0
  const guards: Array<(execution: never) => string | undefined> = []
  const session = { id: 'executor-1', snapshotEvents: () => [] }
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
  } as never)
  return {
    agent,
    agentPresets,
    checkpoint,
    guards,
    setTokens: (value: number) => { totalTokens = value },
    tokenMeter,
    tools,
  }
}


function fixtureWithStore(store: {
  readCheckpoint: (id: string) => CheckpointState | null
  writeCheckpoint: (id: string, state: CheckpointState) => Promise<void>
}, preset = 'arch-team-executor') {
  let totalTokens = 0
  const guards: Array<(execution: never) => string | undefined> = []
  const session = { id: 'executor-1', snapshotEvents: () => [] }
  const agent = { id: 'executor-1', session, ctx: {} } as unknown as Agent
  const checkpoint = new ContextCheckpoint({
    tokenMeter: { measure: () => ({ totalTokens }) },
    tools: { guard: (guard: (execution: never) => string | undefined) => { guards.push(guard); return () => undefined } },
    agentPresets: { composedPreset: () => preset },
  } as never, store as never)
  return { agent, checkpoint, guards, setTokens: (value: number) => { totalTokens = value } }
}

describe('member context checkpoint', () => {
  it('triggers once when context growth first reaches 24K', () => {
    const f = fixture()
    f.setTokens(10_000)
    f.checkpoint.observe(f.agent, 1, 1)

    f.setTokens(10_000 + CONTEXT_GROWTH_LIMIT - 1)
    f.checkpoint.observe(f.agent, 1, 2)
    expect(f.checkpoint.pendingOf(f.agent)).toBe(false)

    f.setTokens(10_000 + CONTEXT_GROWTH_LIMIT)
    f.checkpoint.observe(f.agent, 1, 3)
    expect(f.checkpoint.pendingOf(f.agent)).toBe(true)
  })

  it('reanchors after notify_commander and can trigger again after another 24K', () => {
    const f = fixture()
    f.setTokens(5_000)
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
    const f = fixture()
    f.setTokens(5_000)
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

  it('bootstraps an old session from the last notify_architect or compaction boundary', () => {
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
    let total = 200_981
    const checkpoint = new ContextCheckpoint({
      tokenMeter: { measure: () => ({ totalTokens: total }) },
      tools: { guard: () => () => undefined },
      agentPresets: { composedPreset: () => 'arch-team-commander' },
    } as never, {
      readCheckpoint: (id: string) => persisted.get(id) ?? null,
      writeCheckpoint: async (id: string, state: CheckpointState) => { persisted.set(id, state) },
    } as never)
    checkpoint.observe(agent, 1, 1)
    expect(persisted.get('executor-1')?.anchorTokens).toBe(187_851)
    expect(checkpoint.pendingOf(agent)).toBe(false)
    total = 211_851
    checkpoint.observe(agent, 2, 1)
    expect(checkpoint.pendingOf(agent)).toBe(true)
  })

  it('restores the checkpoint anchor from storage after a process restart', () => {
    const persisted = new Map<string, CheckpointState>()
    const store = {
      readCheckpoint: (id: string) => persisted.get(id) ?? null,
      writeCheckpoint: async (id: string, state: CheckpointState) => {
        persisted.set(id, state)
      },
    }
    const first = fixtureWithStore(store)
    first.setTokens(5_000)
    first.checkpoint.observe(first.agent, 1, 1)
    first.setTokens(5_000 + CONTEXT_GROWTH_LIMIT)
    first.checkpoint.observe(first.agent, 1, 2)
    expect(first.checkpoint.pendingOf(first.agent)).toBe(true)
    expect(persisted.get('executor-1')).toMatchObject({ anchorTokens: 5_000, pending: true })

    const second = fixtureWithStore(store)
    second.setTokens(5_000 + CONTEXT_GROWTH_LIMIT * 2)
    second.checkpoint.observe(second.agent, 2, 1)
    expect(second.checkpoint.pendingOf(second.agent)).toBe(true)
  })

  it('uses a global guard that denies guarded roles except their notify tool', () => {
    const f = fixture('arch-team-executor')
    f.setTokens(5_000)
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
    const commander = fixture('arch-team-commander')
    commander.setTokens(1_000)
    commander.checkpoint.observe(commander.agent, 1, 1)
    commander.setTokens(1_000 + CONTEXT_GROWTH_LIMIT)
    commander.checkpoint.observe(commander.agent, 1, 2)
    const guard = (() => {
      commander.checkpoint.installGuard()
      return commander.guards[0]!
    })()
    expect(guard({ name: 'delegate', arguments: {}, agent: commander.agent } as never))
      .toContain('notify_architect')
    expect(guard({ name: 'notify_architect', agent: commander.agent } as never)).toBeUndefined()

    const architect = fixture('arch-team-architect')
    architect.setTokens(1_000)
    architect.checkpoint.observe(architect.agent, 1, 1)
    architect.setTokens(1_000 + CONTEXT_GROWTH_LIMIT)
    architect.checkpoint.observe(architect.agent, 1, 2)
    architect.checkpoint.installGuard()
    expect(architect.guards[0]!({ name: 'bash', arguments: {}, agent: architect.agent } as never)).toBeUndefined()
  })
})
