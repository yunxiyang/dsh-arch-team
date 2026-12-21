import { describe, expect, it, vi } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { CONTEXT_GROWTH_LIMIT, ContextCheckpoint } from '../src/host/context-checkpoint.ts'

function fixture(preset = 'arch-team-executor') {
  let totalTokens = 0
  const guards: Array<(execution: never) => string | undefined> = []
  const agent = {
    id: 'executor-1',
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

  it('reanchors on a new turn', () => {
    const f = fixture()
    f.setTokens(5_000)
    f.checkpoint.observe(f.agent, 1, 1)
    f.setTokens(5_000 + CONTEXT_GROWTH_LIMIT)
    f.checkpoint.observe(f.agent, 1, 2)
    f.checkpoint.consume(f.agent)

    f.checkpoint.observe(f.agent, 2, 1)
    f.setTokens(5_000 + CONTEXT_GROWTH_LIMIT * 2)
    f.checkpoint.observe(f.agent, 2, 2)
    expect(f.checkpoint.pendingOf(f.agent)).toBe(true)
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
