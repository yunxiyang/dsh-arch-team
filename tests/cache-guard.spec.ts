import { describe, expect, it, vi } from 'vitest'
import type { Agent, ModelSelection, PreStepDecision } from '@deepseek-ai/dsh-agent'
import type { Context } from '@deepseek-ai/cordis'
import { ReasoningEffortId, createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import { CacheGuard } from '../src/host/cache-guard.ts'

const selection: ModelSelection = {
  provider: 'gpt',
  model: 'gpt-test',
  reasoningEffort: ReasoningEffortId('high'),
}

function tool(name: string) {
  return {
    name,
    description: name,
    parameters: { type: 'object' as const, properties: {} },
  }
}

function fixture(input: {
  readonly choose: '先压缩' | '直接继续'
  readonly baselineTools?: ReturnType<typeof tool>[]
  readonly currentTools?: ReturnType<typeof tool>[]
}) {
  const message = createUserMessage({
    content: [{ type: 'text', text: '继续' }],
    source: { kind: 'user' },
  })
  const baselineTools = input.baselineTools ?? [tool('reply_user')]
  const currentTools = input.currentTools ?? baselineTools
  const ask = vi.fn(async () => ({
    answers: [{ id: 'architect-cache-prefix', selected: [input.choose] }],
  }))
  const execute = vi.fn(async () => ({
    commandId: 'architect-cache-compact',
    result: { kind: 'success' as const, text: 'Compacted' },
  }))
  const send = vi.fn()
  const systemEvent = {
    type: 'system/message' as const,
    seq: SessionSeq(1),
    time: 1,
    surfaceOp: 'append' as const,
    data: {
      turn: 1,
      step: 1,
      message: {
        role: 'system' as const,
        source: { kind: 'system-prompt' as const },
        id: 'system',
        content: [{ type: 'text' as const, text: 'architect prompt' }],
      },
    },
  }
  const toolHistory = { tools: baselineTools, updates: [] }
  const session = {
    requestHeader: () => ({
      config: {
        provider: selection.provider,
        model: selection.model,
        reasoningEffort: selection.reasoningEffort,
        maxTokens: 128_000,
      },
      tools: baselineTools,
    }),
    surface: { nodes: [SessionSeq(1)] },
    eventAt: () => systemEvent,
    toolHistory: () => toolHistory,
  }
  const agent = {
    id: 'architect',
    session,
    ctx: {
      tools: {
        resolve: async () => ({ dispose: vi.fn() }),
        schemas: () => currentTools,
      },
      systemPrompt: {
        assemble: async () => ({
          sections: [{ name: 'architect', text: 'architect prompt' }],
          contexts: [],
          variables: {},
          tools: currentTools,
        }),
      },
    },
    whenIdle: async () => undefined,
    send,
  } as unknown as Agent
  const userQuestions = { ask }
  const ctx = {
    userQuestions,
    agents: { turnBoundaryOf: () => ({ lastTurn: 1 }) },
    get: (name: string) => name === 'commands' ? { execute } : undefined,
  } as unknown as Context
  const guard = new CacheGuard(ctx)
  const decision: PreStepDecision = { kind: 'enter', messages: [message] }

  return { agent, ask, execute, send, guard, decision, message, session, systemEvent, toolHistory }
}

describe('architect cache guard', () => {
  it('does nothing for non-architect roles', async () => {
    const f = fixture({
      choose: '直接继续',
      currentTools: [tool('delegate')],
    })

    await expect(f.guard.guard({
      agent: f.agent,
      role: 'commander',
      step: 1,
      messages: [f.message],
      selection,
      decision: f.decision,
      signal: new AbortController().signal,
    })).resolves.toBe(f.decision)
    expect(f.ask).not.toHaveBeenCalled()
  })

  it('asks when the stable prompt prefix changes and can continue directly', async () => {
    const f = fixture({
      choose: '直接继续',
      baselineTools: [tool('reply_user')],
      currentTools: [tool('delegate')],
    })

    await expect(f.guard.guard({
      agent: f.agent,
      role: 'architect',
      step: 1,
      messages: [f.message],
      selection,
      decision: f.decision,
      signal: new AbortController().signal,
    })).resolves.toBe(f.decision)
    expect(f.ask).toHaveBeenCalledWith(expect.objectContaining({
      agent: f.agent,
      questions: [expect.objectContaining({
        question: expect.stringContaining('工具定义'),
      })],
    }))
  })

  it('does not ask when tool schemas differ only by order', async () => {
    const f = fixture({
      choose: '直接继续',
      baselineTools: [tool('reply_user'), tool('delegate')],
      currentTools: [tool('delegate'), tool('reply_user')],
    })

    await expect(f.guard.guard({
      agent: f.agent,
      role: 'architect',
      step: 1,
      messages: [f.message],
      selection,
      decision: f.decision,
      signal: new AbortController().signal,
    })).resolves.toBe(f.decision)
    expect(f.ask).not.toHaveBeenCalled()
  })

  it('rejects the current admission and requeues input after compaction', async () => {
    const f = fixture({
      choose: '先压缩',
      baselineTools: [tool('reply_user')],
      currentTools: [tool('delegate')],
    })

    await expect(f.guard.guard({
      agent: f.agent,
      role: 'architect',
      step: 1,
      messages: [f.message],
      selection,
      decision: f.decision,
      signal: new AbortController().signal,
    })).resolves.toEqual({ kind: 'reject' })
    await vi.waitFor(() => expect(f.execute).toHaveBeenCalledWith(
      f.agent,
      '/compact',
      [],
      expect.any(AbortSignal),
    ))
    await vi.waitFor(() => expect(f.send).toHaveBeenCalledWith(f.message, 'next-turn', true))
  })
})
