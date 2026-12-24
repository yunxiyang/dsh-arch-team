import { describe, expect, it, vi } from 'vitest'

const appendUserDisplaySpy = vi.fn()
vi.mock('../src/architect-terminal.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/architect-terminal.ts')>()
  return { ...actual, appendUserDisplay: (...args: unknown[]) => appendUserDisplaySpy(...args) }
})
import type { Agent, ModelSelection, PreStepDecision } from '@deepseek-ai/dsh-agent'
import type { Context } from '@deepseek-ai/cordis'
import { ReasoningEffortId, createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import {
  CACHE_GUARD_LABEL_COMPACT,
  CACHE_GUARD_LABEL_STOP,
  CACHE_GUARD_QUESTION_ID,
  parseCacheGuardDetail,
} from '../src/cache-guard-contract.ts'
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
  readonly choose: '先压缩' | '停止任务' | undefined
  readonly baselineTools?: ReturnType<typeof tool>[]
  readonly currentTools?: ReturnType<typeof tool>[]
  readonly pressureTokens?: number
  readonly replayTokens?: number
  readonly compactableTokens?: number | null
  readonly silentMode?: boolean
}) {
  const message = createUserMessage({
    content: [{ type: 'text', text: '继续' }],
    source: { kind: 'user' },
  })
  const baselineTools = input.baselineTools ?? [tool('reply_user')]
  const currentTools = input.currentTools ?? baselineTools
  const ask = vi.fn(async (_request: {
    readonly questions: readonly {
      readonly id: string
      readonly question: string
      readonly detail?: string
      readonly options?: readonly { readonly label: string }[]
    }[]
  }) => ({
    answers: [{
      id: CACHE_GUARD_QUESTION_ID,
      selected: input.choose === undefined ? [] : [input.choose],
    }],
  }))
  const execute = vi.fn(async (_agent: unknown, _line: string, _attachments: readonly unknown[], _signal: AbortSignal): Promise<{
    commandId: string
    result: { kind: 'success' | 'error'; text: string; cancelled?: boolean }
  }> => ({
    commandId: 'architect-cache-compact',
    result: { kind: 'success', text: 'Compacted' },
  }))
  const send = vi.fn()
  const contextPressure = vi.fn(() => ({
    pressureTokens: input.pressureTokens ?? 100_000,
    contextWindow: 786_000,
  }))
  const previewCompactNow = vi.fn(() => input.compactableTokens === null
    ? null
    : { shadowedTokenCount: input.compactableTokens ?? 96_000 })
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
        getAll: () => currentTools,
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
  const ctx = {
    userQuestions: { ask },
    agents: { turnBoundaryOf: () => ({ lastTurn: 1 }) },
    tokenMeter: { contextPressure },
    agentPresets: {
      serviceFor: () => ({ previewCompactNow }),
    },
    get: (name: string) => name === 'commands' ? { execute } : undefined,
  } as unknown as Context
  const guard = new CacheGuard(ctx, () => input.replayTokens ?? 38_500, () => input.silentMode ?? false)
  const decision: PreStepDecision = { kind: 'enter', messages: [message] }

  return {
    agent,
    ask,
    contextPressure,
    execute,
    guard,
    decision,
    message,
    previewCompactNow,
    send,
    session,
    systemEvent,
    toolHistory,
  }
}

describe('architect cache guard', () => {
  it('does nothing for non-architect roles', async () => {
    const f = fixture({
      choose: undefined,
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

  it('asks with context sizes and treats skip as direct continue', async () => {
    const f = fixture({
      choose: undefined,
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
        question: expect.stringMatching(
          /工具定义[\s\S]*当前上下文 138\.5K，本次需压缩 96K。是否先压缩当前上下文？/,
        ),
        options: [
          expect.objectContaining({ label: CACHE_GUARD_LABEL_COMPACT }),
          expect.objectContaining({ label: CACHE_GUARD_LABEL_STOP }),
        ],
      })],
    }))
    const request = f.ask.mock.calls[0]?.[0]
    const question = request?.questions[0]
    expect(question?.question).toContain('当前上下文 138.5K')
    expect(question?.question).toContain('本次需压缩 96K')
    expect(question?.options?.map(option => option.label))
      .toEqual([CACHE_GUARD_LABEL_COMPACT, CACHE_GUARD_LABEL_STOP])
    expect(parseCacheGuardDetail(question?.detail)).toBe('继续')
    expect(f.contextPressure).toHaveBeenCalledWith(f.session)
    expect(f.previewCompactNow).toHaveBeenCalledWith(f.agent)
    expect(f.execute).not.toHaveBeenCalled()
    expect(f.send).not.toHaveBeenCalled()
  })

  it('continues directly when there is no complete compaction segment', async () => {
    const f = fixture({
      choose: CACHE_GUARD_LABEL_COMPACT,
      baselineTools: [tool('reply_user')],
      currentTools: [tool('delegate')],
      compactableTokens: null,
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
    expect(f.previewCompactNow).toHaveBeenCalledWith(f.agent)
    expect(f.ask).not.toHaveBeenCalled()
    expect(f.execute).not.toHaveBeenCalled()
  })

  it('does not ask when tool schemas differ only by order', async () => {
    const f = fixture({
      choose: undefined,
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

  it('stops the current turn without compacting or requeueing', async () => {
    const f = fixture({
      choose: CACHE_GUARD_LABEL_STOP,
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
    expect(f.execute).not.toHaveBeenCalled()
    expect(f.send).not.toHaveBeenCalled()
  })

  it('rejects the current admission and requeues input after compaction', async () => {
    const f = fixture({
      choose: CACHE_GUARD_LABEL_COMPACT,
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

  it('silently compacts prefix changes without asking when silent mode is enabled', async () => {
    const f = fixture({
      choose: undefined,
      silentMode: true,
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
    expect(f.ask).not.toHaveBeenCalled()
    await vi.waitFor(() => expect(f.execute).toHaveBeenCalledWith(
      f.agent,
      '/compact',
      [],
      expect.any(AbortSignal),
    ))
    await vi.waitFor(() => expect(f.send).toHaveBeenCalledWith(f.message, 'next-turn', true))
  })
})


describe('cache guard compaction retry', () => {
  it.each([
    ['silent', undefined, true],
    ['manual', CACHE_GUARD_LABEL_COMPACT, false],
  ] as const)('%s succeeds on first attempt without extra attempts', async (_name, choose, silentMode) => {
    const f = fixture({ choose, silentMode, baselineTools: [tool('reply_user')], currentTools: [tool('delegate')] })
    await expect(f.guard.guard({ agent: f.agent, role: 'architect', step: 1, messages: [f.message], selection, decision: f.decision, signal: new AbortController().signal })).resolves.toEqual({ kind: 'reject' })
    await vi.waitFor(() => expect(f.send).toHaveBeenCalledWith(f.message, 'next-turn', true))
    expect(f.execute).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['silent', undefined, true],
    ['manual', CACHE_GUARD_LABEL_COMPACT, false],
  ] as const)('%s retries after 2 failures and succeeds on attempt 3', async (_name, choose, silentMode) => {
    const f = fixture({ choose, silentMode, baselineTools: [tool('reply_user')], currentTools: [tool('delegate')] })
    f.execute.mockReset()
    f.execute.mockResolvedValueOnce({ commandId: '1', result: { kind: 'error', text: 'first error' } })
    f.execute.mockResolvedValueOnce({ commandId: '2', result: { kind: 'error', text: 'second error' } })
    f.execute.mockResolvedValueOnce({ commandId: '3', result: { kind: 'success', text: 'Compacted' } })
    await f.guard.guard({ agent: f.agent, role: 'architect', step: 1, messages: [f.message], selection, decision: f.decision, signal: new AbortController().signal })
    await vi.waitFor(() => expect(f.send).toHaveBeenCalledWith(f.message, 'next-turn', true))
    expect(f.execute).toHaveBeenCalledTimes(3)
  })

  it('retries thrown timeout-like errors and succeeds on after 4 failures', async () => {
    const f = fixture({ choose: undefined, silentMode: true, baselineTools: [tool('reply_user')], currentTools: [tool('delegate')] })
    f.execute.mockReset()
    f.execute.mockRejectedValueOnce(new Error('timeout 1'))
    f.execute.mockRejectedValueOnce(new Error('timeout 2'))
    f.execute.mockRejectedValueOnce(new Error('timeout 3'))
    f.execute.mockRejectedValueOnce(new Error('timeout 4'))
    f.execute.mockResolvedValueOnce({ commandId: '5', result: { kind: 'success', text: 'Compacted' } })
    await f.guard.guard({ agent: f.agent, role: 'architect', step: 1, messages: [f.message], selection, decision: f.decision, signal: new AbortController().signal })
    await vi.waitFor(() => expect(f.send).toHaveBeenCalledWith(f.message, 'next-turn', true))
    expect(f.execute).toHaveBeenCalledTimes(5)
    expect(f.execute.mock.calls.every(call => call[1] === '/compact' && Array.isArray(call[2]) && call[2].length === 0)).toBe(true)
  })
})


describe('cache guard compaction terminal failures and guards', () => {
  it('stops after exactly 5 returned errors and displays one final message with attempt count and last cause', async () => {
    appendUserDisplaySpy.mockClear()
    const f = fixture({ choose: undefined, silentMode: true, baselineTools: [tool('reply_user')], currentTools: [tool('delegate')] })
    f.execute.mockReset()
    for (let i = 1; i <= 5; i += 1) {
      f.execute.mockResolvedValueOnce({ commandId: String(i), result: { kind: 'error', text: `failure-${i}` } })
    }
    await f.guard.guard({ agent: f.agent, role: 'architect', step: 1, messages: [f.message], selection, decision: f.decision, signal: new AbortController().signal })
    await vi.waitFor(() => expect(appendUserDisplaySpy).toHaveBeenCalledTimes(1))
    expect(f.execute).toHaveBeenCalledTimes(5)
    expect(f.send).not.toHaveBeenCalled()
    const message = String(appendUserDisplaySpy.mock.calls[0]?.[2])
    expect(message).toContain('已尝试 5 次')
    expect(message).toContain('failure-5')
    expect(message).not.toContain('failure-1')
  })

  it('stops after exactly 5 thrown errors and does not requeue or display intermediate errors', async () => {
    appendUserDisplaySpy.mockClear()
    const f = fixture({ choose: CACHE_GUARD_LABEL_COMPACT, baselineTools: [tool('reply_user')], currentTools: [tool('delegate')] })
    f.execute.mockReset()
    for (let i = 1; i <= 5; i += 1) {
      f.execute.mockRejectedValueOnce(new Error(`timeout-${i}`))
    }
    await f.guard.guard({ agent: f.agent, role: 'architect', step: 1, messages: [f.message], selection, decision: f.decision, signal: new AbortController().signal })
    await vi.waitFor(() => expect(appendUserDisplaySpy).toHaveBeenCalledTimes(1))
    expect(f.execute).toHaveBeenCalledTimes(5)
    expect(f.send).not.toHaveBeenCalled()
    const message = String(appendUserDisplaySpy.mock.calls[0]?.[2])
    expect(message).toContain('已尝试 5 次')
    expect(message).toContain('timeout-5')
  })

  it('does not compact or requeue when waiting for idle fails', async () => {
    appendUserDisplaySpy.mockClear()
    const f = fixture({ choose: undefined, silentMode: true, baselineTools: [tool('reply_user')], currentTools: [tool('delegate')] })
    ;(f.agent as unknown as { whenIdle: () => Promise<void> }).whenIdle = async () => { throw new Error('idle failed') }
    await f.guard.guard({ agent: f.agent, role: 'architect', step: 1, messages: [f.message], selection, decision: f.decision, signal: new AbortController().signal })
    await vi.waitFor(() => expect(appendUserDisplaySpy).toHaveBeenCalledTimes(1))
    expect(f.execute).not.toHaveBeenCalled()
    expect(f.send).not.toHaveBeenCalled()
    expect(String(appendUserDisplaySpy.mock.calls[0]?.[2])).toContain('idle failed')
  })

  it('does not compact or retry for an explicit stop or skip choice', async () => {
    for (const choice of [CACHE_GUARD_LABEL_STOP, undefined] as const) {
      const f = fixture({ choose: choice, baselineTools: [tool('reply_user')], currentTools: [tool('delegate')] })
      await f.guard.guard({ agent: f.agent, role: 'architect', step: 1, messages: [f.message], selection, decision: f.decision, signal: new AbortController().signal })
      expect(f.execute).not.toHaveBeenCalled()
      expect(f.send).not.toHaveBeenCalled()
    }
  })

  it('shows clear error and does not requeue when commands service is unavailable', async () => {
    appendUserDisplaySpy.mockClear()
    const f = fixture({ choose: undefined, silentMode: true, baselineTools: [tool('reply_user')], currentTools: [tool('delegate')] })
    const ctx = f.guard as unknown as { ctx: { get: (name: string) => unknown } }
    ctx.ctx.get = (name: string) => name === 'commands' ? undefined : undefined
    await f.guard.guard({ agent: f.agent, role: 'architect', step: 1, messages: [f.message], selection, decision: f.decision, signal: new AbortController().signal })
    await vi.waitFor(() => expect(appendUserDisplaySpy).toHaveBeenCalledTimes(1))
    expect(String(appendUserDisplaySpy.mock.calls[0]?.[2])).toContain('没有可用的命令服务')
    expect(f.send).not.toHaveBeenCalled()
  })
  it('requeues all original messages once after success in their original order without extra compaction', async () => {
    const f = fixture({ choose: undefined, silentMode: true, baselineTools: [tool('reply_user')], currentTools: [tool('delegate')] })
    f.execute.mockReset()
    f.execute.mockResolvedValue({ commandId: 'ok', result: { kind: 'success', text: 'Compacted' } })
    const second = createUserMessage({ content: [{ type: 'text', text: 'second' }], source: { kind: 'user' } })
    await f.guard.guard({ agent: f.agent, role: 'architect', step: 1, messages: [f.message, second], selection, decision: { kind: 'enter', messages: [f.message, second] }, signal: new AbortController().signal })
    await vi.waitFor(() => expect(f.send).toHaveBeenCalledTimes(2))
    expect(f.execute).toHaveBeenCalledTimes(1)
    expect(f.send.mock.calls).toEqual([
      [f.message, 'next-turn', true],
      [second, 'next-turn', false],
    ])
  })

  it('does not retry when commands.execute reports undefined and emits a clear error', async () => {
    const f = fixture({ choose: undefined, silentMode: true, baselineTools: [tool('reply_user')], currentTools: [tool('delegate')] })
    f.execute.mockReset()
    f.execute.mockResolvedValueOnce(undefined as never)
    await f.guard.guard({ agent: f.agent, role: 'architect', step: 1, messages: [f.message], selection, decision: f.decision, signal: new AbortController().signal })
    await vi.waitFor(() => expect(f.execute).toHaveBeenCalledTimes(1))
    expect(f.send).not.toHaveBeenCalled()
    expect(f.execute).toHaveBeenCalledTimes(1)
  })

  it('does not retry compaction after a successful compaction whose requeue throws', async () => {
    appendUserDisplaySpy.mockClear()
    const f = fixture({ choose: undefined, silentMode: true, baselineTools: [tool('reply_user')], currentTools: [tool('delegate')] })
    f.execute.mockReset()
    f.execute.mockResolvedValueOnce({ commandId: '1', result: { kind: 'success', text: 'Compacted' } })
    f.send.mockImplementation(() => { throw new Error('send failed') })
    await f.guard.guard({ agent: f.agent, role: 'architect', step: 1, messages: [f.message], selection, decision: f.decision, signal: new AbortController().signal })
    await vi.waitFor(() => expect(f.send).toHaveBeenCalledTimes(1))
    expect(f.execute).toHaveBeenCalledTimes(1)
    expect(appendUserDisplaySpy).toHaveBeenCalledTimes(1)
    expect(String(appendUserDisplaySpy.mock.calls[0]?.[2])).toContain('send failed')
  })
})


describe('cache guard official compaction cancellation', () => {
  for (const entry of [
    ['silent', undefined, true],
    ['manual', CACHE_GUARD_LABEL_COMPACT, false],
  ] as const) {
    it(`${entry[0]} stops retries for official Compaction cancelled result and shows one clear cancellation`, async () => {
      appendUserDisplaySpy.mockClear()
      const f = fixture({ choose: entry[1], silentMode: entry[2], baselineTools: [tool('reply_user')], currentTools: [tool('delegate')] })
      f.execute.mockReset()
      f.execute.mockResolvedValueOnce({ commandId: 'cancel', result: { kind: 'error', text: 'Compaction cancelled.' } })
      await f.guard.guard({ agent: f.agent, role: 'architect', step: 1, messages: [f.message], selection, decision: f.decision, signal: new AbortController().signal })
      await vi.waitFor(() => expect(appendUserDisplaySpy).toHaveBeenCalledTimes(1))
      expect(f.execute).toHaveBeenCalledTimes(1)
      expect(f.send).not.toHaveBeenCalled()
      const message = String(appendUserDisplaySpy.mock.calls[0]?.[2])
      expect(message).toContain('缓存前缀压缩已取消')
      expect(message).not.toContain('已尝试 5 次')
      expect(message).not.toMatch(/timeout|abort/i)
    })
  }

  it('prefers structured cancelled flag and stops retries even with another error text', async () => {
    appendUserDisplaySpy.mockClear()
    const f = fixture({ choose: undefined, silentMode: true, baselineTools: [tool('reply_user')], currentTools: [tool('delegate')] })
    f.execute.mockReset()
    f.execute.mockResolvedValueOnce({ commandId: 'cancel-flag', result: { kind: 'error', text: 'another reason', cancelled: true } })
    await f.guard.guard({ agent: f.agent, role: 'architect', step: 1, messages: [f.message], selection, decision: f.decision, signal: new AbortController().signal })
    await vi.waitFor(() => expect(appendUserDisplaySpy).toHaveBeenCalledTimes(1))
    expect(f.execute).toHaveBeenCalledTimes(1)
    expect(f.send).not.toHaveBeenCalled()
    expect(String(appendUserDisplaySpy.mock.calls[0]?.[2])).toContain('缓存前缀压缩已取消')
  })

  it('does not treat timeout or abort texts as explicit cancellation and still retries no more than 5 times', async () => {
    appendUserDisplaySpy.mockClear()
    const f = fixture({ choose: undefined, silentMode: true, baselineTools: [tool('reply_user')], currentTools: [tool('delegate')] })
    f.execute.mockReset()
    f.execute.mockResolvedValueOnce({ commandId: 'timeout', result: { kind: 'error', text: 'Compaction timeout' } })
    f.execute.mockResolvedValueOnce({ commandId: 'abort', result: { kind: 'error', text: 'command abort' } })
    f.execute.mockResolvedValueOnce({ commandId: 'abort-2', result: { kind: 'error', text: 'Compaction cancelled (timeout)' } })
    f.execute.mockRejectedValueOnce(new Error('aborted timeout'))
    f.execute.mockRejectedValueOnce(new Error('timeout 5'))
    await f.guard.guard({ agent: f.agent, role: 'architect', step: 1, messages: [f.message], selection, decision: f.decision, signal: new AbortController().signal })
    await vi.waitFor(() => expect(appendUserDisplaySpy).toHaveBeenCalledTimes(1))
    expect(f.execute).toHaveBeenCalledTimes(5)
    expect(f.send).not.toHaveBeenCalled()
    const message = String(appendUserDisplaySpy.mock.calls[0]?.[2])
    expect(message).toContain('已尝试 5 次')
    expect(message).toContain('timeout 5')
    expect(message).not.toContain('缓存前缀压缩已取消')
  })
})
