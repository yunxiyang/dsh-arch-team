import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { ToolCallId, createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { defineTool, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import { AgentToolRegistry, NativeToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'
import { createScope } from '@deepseek-ai/dsh-scope'
import { Interactions } from '../src/interactions.ts'
import { LedgerService } from '../src/state/ledger.ts'
import { ContextCheckpoint, CONTEXT_GROWTH_LIMIT } from '../src/host/context-checkpoint.ts'
import { installTeamTools } from '../src/tools.ts'

const mounted: Context[] = []
afterEach(async () => {
  for (const ctx of mounted.splice(0)) await ctx.fiber.dispose()
})

interface HarnessOptions {
  readonly role?: string
  readonly preset?: string
  readonly sessionId?: string
}

/**
 * Mount a real host tool pipeline (ToolsService + SystemPrompt + NativeToolRegistry)
 * with a real Agent/checkpoint scope. The fake session keeps the test free of the
 * agent-loop runtime while every replay still goes through the production tools
 * executor (policy, guards, argument validation, result projection).
 */
async function harness(options: HarnessOptions = {}) {
  const ctx = new Context()
  mounted.push(ctx)
  const sessionProjectionsPlugin = {
    name: 'sessionProjections',
    apply(inner: Context) {
      inner.provide('sessionProjections' as never, { register: async () => () => undefined } as never)
    },
  }
  await ctx.plugin(sessionProjectionsPlugin as never as Parameters<Context['plugin']>[0], {} as never)
  await ctx.plugin(SystemPrompt, {})
  await ctx.plugin(ToolRuntime)
  ctx.tools.setRoot(new NativeToolRegistry())

  let tokens = 5_000
  const preset = options.preset ?? 'arch-team-executor'
  const sessionId = SessionId(options.sessionId ?? 'executor-1')
  const session = {
    id: sessionId,
    snapshotEvents: () => [
      { type: 'compaction/end', data: {} },
      { type: 'assistant/message', data: { usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 } } },
    ],
  }
  const agent = {
    id: sessionId,
    ctx: undefined as unknown as Context,
    session,
  } as unknown as Agent
  let scope: { ctx: Context; dispose(): Promise<void> } | undefined
  const agentScopePlugin = {
    name: 'test-agent-scope',
    inject: ['tools', 'systemPrompt'],
    apply(inner: Context) { scope = createScope(inner, agent) },
  }
  await ctx.plugin(agentScopePlugin as never as Parameters<Context['plugin']>[0], {} as never)
  ;(agent as { ctx: Context }).ctx = scope!.ctx
  const agentPresets = { composedPreset: () => preset }
  const tokenMeter = { measure: () => ({ totalTokens: tokens }) }
  const store = {
    readCheckpoint: () => null,
    writeCheckpoint: async () => undefined,
  }
  const checkpoint = new ContextCheckpoint({ agentPresets, tokenMeter, tools: ctx.tools } as never, store as never, () => 0)
  checkpoint.observe(agent, 1, 1)
  tokens = 5_000 + CONTEXT_GROWTH_LIMIT
  checkpoint.observe(agent, 1, 2)
  checkpoint.installGuard()
  return {
    ctx,
    agent,
    checkpoint,
    tools: ctx.tools,
  }
}

function executorInteractions() {
  const events: string[] = []
  const interactions = {
    notifyCommander: vi.fn(async () => { events.push('notify') }),
    reportCommanderResult: vi.fn(async () => { events.push('report'); return { accepted: true } }),
    reportCommanderFailure: vi.fn(async () => { events.push('failure'); return { accepted: true } }),
  }
  return { events, interactions }
}


describe('automatic replay through the real host tool pipeline', () => {
  it('replays a blocked report_commander_result after notify success — the 443-Q path — without a model retry', async () => {
    const h = await harness({ role: 'executor' })
    const { interactions } = executorInteractions()
    // Register the true report tool through installTeamTools so replay calls its real implementation.
    installTeamTools(h.agent, 'executor', interactions as unknown as Interactions, h.checkpoint)
    const notify = h.ctx.tools.get('notify_commander', h.agent)!
    const report = h.ctx.tools.get('report_commander_result', h.agent)!
    expect(report).toBeDefined()

    // The checkpoint blocks the report exactly as in production, recording its arguments.
    const blocked = h.ctx.tools.execute({
      calls: [{
        type: 'tool-call', id: ToolCallId('model-report-1'), name: 'report_commander_result',
        arguments: JSON.stringify({ content: '# 443-Q 完成' }),
      }],
      agent: h.agent,
      signal: new AbortController().signal,
    })
    const blockedResult = await blocked
    expect(blockedResult.results[0]!.result.isError).toBe(true)
    expect(blockedResult.results[0]!.result.content).toMatchObject([{ type: 'text' }])
    expect(JSON.stringify(blockedResult.results[0]!.result.content)).toContain('notify_commander')
    expect(h.checkpoint.interruptedOf(h.agent)).toEqual([{ name: 'report_commander_result', arguments: { content: '# 443-Q 完成' } }])
    expect(interactions.reportCommanderResult).not.toHaveBeenCalled()

    // The model calls notify_commander; the host now executes the blocked report itself.
    const notifyValue = await notify.execute({ goal: '交付 443-Q', status: '已完成' }, {
      agent: h.agent,
      signal: new AbortController().signal,
      deferContext: vi.fn(),
      concludeTurn: vi.fn(),
    } as unknown as ToolRunContext) as { replayed: unknown[] }

    expect(interactions.notifyCommander).toHaveBeenCalledOnce()
    expect(interactions.reportCommanderResult).toHaveBeenCalledOnce()
    expect(interactions.reportCommanderResult).toHaveBeenCalledTimes(1)
    expect((interactions.reportCommanderResult.mock.calls[0] as unknown[])[1]).toEqual({ content: '# 443-Q 完成' })
    const firstReportCall = interactions.reportCommanderResult.mock.calls[0] as unknown as [{ agent: Agent }]
    expect(firstReportCall[0].agent).toBe(h.agent)
    expect(h.checkpoint.interruptedOf(h.agent)).toEqual([])
    expect(h.checkpoint.pendingOf(h.agent)).toBe(false)
    expect(notifyValue.replayed).toEqual([{
      name: 'report_commander_result',
      arguments: '{"content":"# 443-Q 完成"}',
      isError: false,
      content: [{ type: 'text', text: '{"accepted":true}' }],
    }])

    // A duplicate notify cannot replay the same blocked call again.
    const duplicate = await notify.execute({ goal: '重复通知', status: '无变化' }, {
      agent: h.agent,
      signal: new AbortController().signal,
      deferContext: vi.fn(),
      concludeTurn: vi.fn(),
    } as unknown as ToolRunContext) as { replayed: unknown[] }
    expect(interactions.reportCommanderResult).toHaveBeenCalledOnce()
    expect(duplicate.replayed).toEqual([])
  })

  it('passes notify_architect replay through the real host output validation', async () => {
    const h = await harness({ preset: 'arch-team-commander', sessionId: 'commander-1' })
    const interactions = {
      notifyArchitect: vi.fn(async () => undefined),
      delegate: vi.fn(async () => ({ accepted: true, target: 'executor' })),
    }
    installTeamTools(h.agent, 'commander', interactions as unknown as Interactions, h.checkpoint)
    await h.ctx.tools.execute({
      calls: [{ type: 'tool-call', id: ToolCallId('cmd-delegate-1'), name: 'delegate',
        arguments: JSON.stringify({ target: 'executor', delivery: 'code', work: 'do x' }) }],
      agent: h.agent,
      signal: new AbortController().signal,
    })
    const result = await h.ctx.tools.execute({
      calls: [{ type: 'tool-call', id: ToolCallId('notify-1'), name: 'notify_architect',
        arguments: JSON.stringify({ goal: '分派前', status: '准备分派' }) }],
      agent: h.agent,
      signal: new AbortController().signal,
    })
    expect(interactions.notifyArchitect).toHaveBeenCalledOnce()
    expect(interactions.delegate).toHaveBeenCalledOnce()
    expect(result.results[0]!.result.isError).toBe(false)
    expect(result.results[0]!.result.value).toEqual({
      replayed: [{
        name: 'delegate',
        arguments: '{"target":"executor","delivery":"code","work":"do x"}',
        isError: false,
        content: [{ type: 'text', text: '{"accepted":true,"target":"executor"}' }],
      }],
    })
    const rendered = JSON.stringify(result.results[0]!.result.content)
    expect(rendered).toContain('已通知。')
    expect(rendered).toContain('delegate')
    // Empty replay queue remains a valid response through the same host output validation.
    const empty = await h.ctx.tools.execute({
      calls: [{ type: 'tool-call', id: ToolCallId('notify-2'), name: 'notify_architect',
        arguments: JSON.stringify({ goal: '完成', status: '已分派' }) }],
      agent: h.agent,
      signal: new AbortController().signal,
    })
    expect(empty.results[0]!.result.isError).toBe(false)
    expect(empty.results[0]!.result.value).toEqual({ replayed: [] })
    expect(interactions.notifyArchitect).toHaveBeenCalledTimes(2)
    expect(interactions.delegate).toHaveBeenCalledOnce()
  })

  it('passes notify_commander replay through the real host output validation', async () => {
    const h = await harness({ role: 'executor' })
    const interactions = {
      notifyCommander: vi.fn(async () => undefined),
      reportCommanderResult: vi.fn(async () => ({ accepted: true })),
    }
    installTeamTools(h.agent, 'executor', interactions as unknown as Interactions, h.checkpoint)
    await h.ctx.tools.execute({
      calls: [{ type: 'tool-call', id: ToolCallId('model-report-1'), name: 'report_commander_result',
        arguments: JSON.stringify({ content: '# 443-Q 完成' }) }],
      agent: h.agent,
      signal: new AbortController().signal,
    })
    const result = await h.ctx.tools.execute({
      calls: [{ type: 'tool-call', id: ToolCallId('notify-1'), name: 'notify_commander',
        arguments: JSON.stringify({ goal: '交付 443-Q', status: '已完成' }) }],
      agent: h.agent,
      signal: new AbortController().signal,
    })
    expect(interactions.notifyCommander).toHaveBeenCalledOnce()
    expect(interactions.reportCommanderResult).toHaveBeenCalledOnce()
    expect(result.results[0]!.result.isError).toBe(false)
    expect(result.results[0]!.result.value).toEqual({
      replayed: [{
        name: 'report_commander_result',
        arguments: '{"content":"# 443-Q 完成"}',
        isError: false,
        content: [{ type: 'text', text: '{"accepted":true}' }],
      }],
    })
    const empty = await h.ctx.tools.execute({
      calls: [{ type: 'tool-call', id: ToolCallId('notify-2'), name: 'notify_commander',
        arguments: JSON.stringify({ goal: '完成', status: '已交付' }) }],
      agent: h.agent,
      signal: new AbortController().signal,
    })
    expect(empty.results[0]!.result.isError).toBe(false)
    expect(empty.results[0]!.result.value).toEqual({ replayed: [] })
    expect(interactions.reportCommanderResult).toHaveBeenCalledOnce()
  })

  it('validates notify output boundaries for failed, cancelled, empty, and unknown content fields', async () => {
    const h = await harness({ role: 'executor' })
    h.ctx.tools.register(defineTool({
      name: 'failing',
      description: 'fails',
      parameters: {},
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
      execute: async () => { throw new Error('boom') },
    }))
    const notifyCommander = vi.fn(async () => undefined)
    installTeamTools(h.agent, 'executor', { notifyCommander } as unknown as Interactions, h.checkpoint)
    await h.ctx.tools.execute({
      calls: [{ type: 'tool-call', id: ToolCallId('fail-1'), name: 'failing', arguments: '{}' }],
      agent: h.agent,
      signal: new AbortController().signal,
    })
    const failed = await h.ctx.tools.execute({
      calls: [{ type: 'tool-call', id: ToolCallId('notify-fail'), name: 'notify_commander',
        arguments: JSON.stringify({ goal: 'g', status: 's' }) }],
      agent: h.agent,
      signal: new AbortController().signal,
    })
    expect(failed.results[0]!.result.isError).toBe(false)
    expect(failed.results[0]!.result.value).toMatchObject({
      replayed: [{
        name: 'failing', isError: true,
        content: [{ type: 'text', text: 'Error: boom' }], error: 'boom',
      }],
    })
    const empty = await h.ctx.tools.execute({
      calls: [{ type: 'tool-call', id: ToolCallId('notify-empty'), name: 'notify_commander',
        arguments: JSON.stringify({ goal: 'g', status: 's2' }) }],
      agent: h.agent,
      signal: new AbortController().signal,
    })
    expect(empty.results[0]!.result.isError).toBe(false)
    expect(empty.results[0]!.result.value).toEqual({ replayed: [] })

    // An aborted replay still produces a valid non-empty text block through the real host validation.
    const originalTake = h.checkpoint.takeInterrupted.bind(h.checkpoint)
    const originalReplay = h.checkpoint.replay.bind(h.checkpoint)
    const controller = new AbortController()
    controller.abort()
    const cancelled = await h.ctx.tools.execute({
      calls: [{ type: 'tool-call', id: ToolCallId('notify-cancel'), name: 'notify_commander',
        arguments: JSON.stringify({ goal: 'g', status: 's3' }) }],
      agent: h.agent,
      signal: controller.signal,
    })
    expect(cancelled.results[0]!.result.isError).toBe(true)
    h.checkpoint.takeInterrupted = () => [{ name: 'echo', arguments: { text: 'x' } }]
    h.checkpoint.replay = async () => ({
      outcomes: [{ name: 'echo', arguments: '{"text":"x"}', isError: true,
        content: [{ type: 'text' as const, text: 'Error: 重放前已取消，未执行' }], error: '重放前已取消，未执行' }],
      concluded: false, additionalContexts: [],
    })
    const cancelledReplay = await h.ctx.tools.execute({
      calls: [{ type: 'tool-call', id: ToolCallId('notify-cancel-2'), name: 'notify_commander',
        arguments: JSON.stringify({ goal: 'g', status: 's3b' }) }],
      agent: h.agent,
      signal: new AbortController().signal,
    })
    expect(cancelledReplay.results[0]!.result.isError).toBe(false)
    expect(cancelledReplay.results[0]!.result.value).toMatchObject({
      replayed: [{ name: 'echo', isError: true,
        content: [{ type: 'text', text: 'Error: 重放前已取消，未执行' }] }],
    })
    h.checkpoint.takeInterrupted = originalTake
    h.checkpoint.replay = originalReplay
    const tool = h.ctx.tools.get('notify_commander', h.agent)!

    // The exact output schema is compiled with the literal type constraint and remains strict.
    const schema = tool.output.schema
    const block = (schema as { properties?: { replayed?: { items?: { properties?: { content?: { items?: unknown } } } } } })
      .properties?.replayed?.items?.properties?.content?.items as {
        type?: string
        additionalProperties?: boolean
        properties?: Record<string, { required?: boolean; const?: string; type?: string }>
      }
    expect(block.type).toBe('object')
    expect(block.additionalProperties).toBe(false)
    expect(block.properties?.type).toEqual({ type: 'string', const: 'text' })
    expect(block.properties?.text).toEqual({ type: 'string' })

    // Unknown extra properties on replayed content blocks are rejected by strict host output validation.
    h.checkpoint.takeInterrupted = () => [{ name: 'x', arguments: {} }]
    h.checkpoint.replay = async () => ({
      outcomes: [{ name: 'x', arguments: '{}', isError: false,
        content: [{ type: 'text' as const, text: 'ok', extra: true } as never] }],
      concluded: false, additionalContexts: [],
    })
    const bad = await h.ctx.tools.execute({
      calls: [{ type: 'tool-call', id: ToolCallId('notify-extra'), name: 'notify_commander',
        arguments: JSON.stringify({ goal: 'g', status: 's4' }) }],
      agent: h.agent,
      signal: new AbortController().signal,
    })
    expect(bad.results[0]!.result.isError).toBe(true)
    expect(JSON.stringify(bad.results[0]!.result.content)).toContain('is not a declared property')
    h.checkpoint.takeInterrupted = originalTake
    h.checkpoint.replay = originalReplay
  })

  it('replays after notify_architect for the commander (delegate route) with real execution', async () => {
    const h = await harness({ preset: 'arch-team-commander', sessionId: 'commander-1' })
    const interactions = {
      notifyArchitect: vi.fn(async () => undefined),
      delegate: vi.fn(async () => ({ accepted: true, target: 'executor' })),
    }
    installTeamTools(h.agent, 'commander', interactions as unknown as Interactions, h.checkpoint)
    // Commander report context checkpoint is 12K; already pending via harness.
    const blocked = await h.ctx.tools.execute({
      calls: [{ type: 'tool-call', id: ToolCallId('cmd-delegate-1'), name: 'delegate',
        arguments: JSON.stringify({ target: 'executor', delivery: 'code', work: 'do x' }) }],
      agent: h.agent,
      signal: new AbortController().signal,
    })
    expect(blocked.results[0]!.result.isError).toBe(true)
    expect(interactions.delegate).not.toHaveBeenCalled()
    const notify = h.ctx.tools.get('notify_architect', h.agent)!
    const value = await notify.execute({ goal: '分派前', status: '准备分派' }, {
      agent: h.agent,
      signal: new AbortController().signal,
      deferContext: vi.fn(),
      concludeTurn: vi.fn(),
    } as unknown as ToolRunContext) as { replayed: { isError: boolean; name: string }[] }
    expect(interactions.notifyArchitect).toHaveBeenCalledOnce()
    expect(interactions.delegate).toHaveBeenCalledOnce()
    expect(value.replayed[0]?.name).toBe('delegate')
    expect(value.replayed[0]?.isError).toBe(false)
  })

  it('executes multiple blocked calls in original model order and returns real results/errors', async () => {
    const h = await harness()
    const order: string[] = []
    for (const name of ['first', 'second', 'third']) {
      h.ctx.tools.register(defineTool({
        name,
        description: name,
        parameters: { arg: { type: 'string', required: true } },
        output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
        execute: async (args: { arg: string }) => { order.push(`${name}:${args.arg}`); return `${name}:${args.arg}` },
      }))
    }
    const interactions = { notifyCommander: vi.fn(async () => undefined) }
    installTeamTools(h.agent, 'executor', interactions as unknown as Interactions, h.checkpoint)
    const batch = await h.ctx.tools.execute({
      calls: [
        { type: 'tool-call', id: ToolCallId('m1'), name: 'first', arguments: JSON.stringify({ arg: 'a' }) },
        { type: 'tool-call', id: ToolCallId('m2'), name: 'second', arguments: JSON.stringify({ arg: 'b' }) },
        { type: 'tool-call', id: ToolCallId('m3'), name: 'third', arguments: JSON.stringify({ arg: 'c' }) },
      ],
      agent: h.agent,
      signal: new AbortController().signal,
    })
    expect(batch.results.every(result => result.result.isError)).toBe(true)
    expect(h.checkpoint.interruptedOf(h.agent).map(call => call.name)).toEqual(['first', 'second', 'third'])
    const notify = h.ctx.tools.get('notify_commander', h.agent)!
    const value = await notify.execute({ goal: 'g', status: 's' }, {
      agent: h.agent,
      signal: new AbortController().signal,
      deferContext: vi.fn(),
      concludeTurn: vi.fn(),
    } as unknown as ToolRunContext) as { replayed: { name: string; isError: boolean; content: { text: string }[] }[] }
    expect(order).toEqual(['first:a', 'second:b', 'third:c'])
    expect(value.replayed).toEqual([
      { name: 'first', arguments: '{"arg":"a"}', isError: false, content: [{ type: 'text', text: 'first:a' }] },
      { name: 'second', arguments: '{"arg":"b"}', isError: false, content: [{ type: 'text', text: 'second:b' }] },
      { name: 'third', arguments: '{"arg":"c"}', isError: false, content: [{ type: 'text', text: 'third:c' }] },
    ])
  })

  it('forwards replay result errors as real tool errors, not exceptions', async () => {
    const h = await harness()
    h.ctx.tools.register(defineTool({
      name: 'failing',
      description: 'fails',
      parameters: {},
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
      execute: async () => { throw new Error('boom') },
    }))
    const interactions = { notifyCommander: vi.fn(async () => undefined) }
    installTeamTools(h.agent, 'executor', interactions as unknown as Interactions, h.checkpoint)
    const blocked = await h.ctx.tools.execute({
      calls: [{ type: 'tool-call', id: ToolCallId('fail-1'), name: 'failing', arguments: '{}' }],
      agent: h.agent,
      signal: new AbortController().signal,
    })
    expect(blocked.results[0]!.result.isError).toBe(true)
    const notify = h.ctx.tools.get('notify_commander', h.agent)!
    const value = await notify.execute({ goal: 'g', status: 's' }, {
      agent: h.agent,
      signal: new AbortController().signal,
      deferContext: vi.fn(),
      concludeTurn: vi.fn(),
    } as unknown as ToolRunContext) as { replayed: { isError: boolean; error?: string }[] }
    expect(value.replayed[0]?.isError).toBe(true)
    expect(value.replayed[0]?.error).toContain('boom')
  })

  it('honors another guard and permission policy during replay without bypassing it', async () => {
    const h = await harness()
    h.ctx.tools.register(defineTool({
      name: 'needs-approval',
      description: 'protected',
      parameters: {},
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
      execute: async () => 'ok',
    }))
    const deny = vi.fn((execution: { name: string }) => execution.name === 'needs-approval' ? '宿主权限拒绝' : undefined)
    h.ctx.tools.guard(deny)
    const interactions = { notifyCommander: vi.fn(async () => undefined) }
    installTeamTools(h.agent, 'executor', interactions as unknown as Interactions, h.checkpoint)
    const blocked = await h.ctx.tools.execute({
      calls: [{ type: 'tool-call', id: ToolCallId('guard-1'), name: 'needs-approval', arguments: '{}' }],
      agent: h.agent,
      signal: new AbortController().signal,
    })
    expect(blocked.results[0]!.result.isError).toBe(true)
    // The blocked call was recorded by this checkpoint's guard, not the foreign guard;
    // the checkpoint guard runs before the other guard in the chain, so the recorded call replays and hits the foreign guard.
    const recorded = h.checkpoint.interruptedOf(h.agent)
    expect(recorded.map(call => call.name)).toContain('needs-approval')
    const notify = h.ctx.tools.get('notify_commander', h.agent)!
    const value = await notify.execute({ goal: 'g', status: 's' }, {
      agent: h.agent,
      signal: new AbortController().signal,
      deferContext: vi.fn(),
      concludeTurn: vi.fn(),
    } as unknown as ToolRunContext) as { replayed: { isError: boolean; content: { text: string }[] }[] }
    expect(deny).toHaveBeenCalled()
    expect(value.replayed[0]?.isError).toBe(true)
    expect(value.replayed[0]?.content[0]?.text).toContain('宿主权限拒绝')
  })

  it('does not replay when notify fails, retaining pending calls for a later successful notify', async () => {
    const h = await harness()
    h.ctx.tools.register(defineTool({
      name: 'echo',
      description: 'echo',
      parameters: { text: { type: 'string', required: true } },
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
      execute: async (args: { text: string }) => `echo:${args.text}`,
    }))
    const notifyCommander = vi.fn()
      .mockRejectedValueOnce(new Error('notify failed'))
      .mockResolvedValueOnce(undefined)
    const interactions = { notifyCommander }
    installTeamTools(h.agent, 'executor', interactions as unknown as Interactions, h.checkpoint)
    await h.ctx.tools.execute({
      calls: [{ type: 'tool-call', id: ToolCallId('m1'), name: 'echo', arguments: JSON.stringify({ text: 'x' }) }],
      agent: h.agent,
      signal: new AbortController().signal,
    })
    const notify = h.ctx.tools.get('notify_commander', h.agent)!
    await expect(notify.execute({ goal: 'g', status: 's' }, {
      agent: h.agent,
      signal: new AbortController().signal,
      deferContext: vi.fn(),
      concludeTurn: vi.fn(),
    } as unknown as ToolRunContext)).rejects.toThrow('notify failed')
    expect(h.checkpoint.interruptedOf(h.agent)).toEqual([{ name: 'echo', arguments: { text: 'x' } }])
    expect(h.checkpoint.pendingOf(h.agent)).toBe(true)
    const value = await notify.execute({ goal: 'g', status: 's' }, {
      agent: h.agent,
      signal: new AbortController().signal,
      deferContext: vi.fn(),
      concludeTurn: vi.fn(),
    } as unknown as ToolRunContext) as { replayed: { isError: boolean; content: { text: string }[] }[] }
    expect(value.replayed[0]?.content).toEqual([{ type: 'text', text: 'echo:x' }])
    expect(h.checkpoint.interruptedOf(h.agent)).toEqual([])
    expect(h.checkpoint.pendingOf(h.agent)).toBe(false)
  })

  it('replays only once under concurrent notify calls', async () => {
    const h = await harness()
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const runs: string[] = []
    h.ctx.tools.register(defineTool({
      name: 'echo',
      description: 'echo',
      parameters: { text: { type: 'string', required: true } },
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
      execute: async (args: { text: string }) => { runs.push(args.text); await gate; return `echo:${args.text}` },
    }))
    const notifyCommander = vi.fn(async () => { await new Promise(resolve => setTimeout(resolve, 5)) })
    installTeamTools(h.agent, 'executor', { notifyCommander } as unknown as Interactions, h.checkpoint)
    await h.ctx.tools.execute({
      calls: [{ type: 'tool-call', id: ToolCallId('m1'), name: 'echo', arguments: JSON.stringify({ text: 'once' }) }],
      agent: h.agent,
      signal: new AbortController().signal,
    })
    const notify = h.ctx.tools.get('notify_commander', h.agent)!
    const exec = (id: string) => notify.execute({ goal: id, status: 's' }, {
      agent: h.agent, signal: new AbortController().signal, deferContext: vi.fn(), concludeTurn: vi.fn(),
    } as unknown as ToolRunContext) as Promise<{ replayed: unknown[] }>
    const first = exec('a')
    const second = exec('b')
    await new Promise(resolve => setTimeout(resolve, 30))
    release()
    const [a, b] = await Promise.all([first, second])
    expect(runs).toEqual(['once'])
    expect([...a.replayed, ...b.replayed]).toHaveLength(1)
    expect(notifyCommander).toHaveBeenCalledTimes(2)
  })

  it('forwards cancellation: an aborted replay is not silently executed and surfaces an error', async () => {
    const h = await harness()
    const controller = new AbortController()
    let called = false
    h.ctx.tools.register(defineTool({
      name: 'echo',
      description: 'echo',
      parameters: { text: { type: 'string', required: true } },
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
      execute: async (args: { text: string }) => { called = true; return `echo:${args.text}` },
    }))
    installTeamTools(h.agent, 'executor', { notifyCommander: vi.fn(async () => undefined) } as unknown as Interactions, h.checkpoint)
    await h.ctx.tools.execute({
      calls: [{ type: 'tool-call', id: ToolCallId('m1'), name: 'echo', arguments: JSON.stringify({ text: 'x' }) }],
      agent: h.agent,
      signal: new AbortController().signal,
    })
    const notify = h.ctx.tools.get('notify_commander', h.agent)!
    controller.abort()
    const value = await notify.execute({ goal: 'g', status: 's' }, {
      agent: h.agent,
      signal: controller.signal,
      deferContext: vi.fn(),
      concludeTurn: vi.fn(),
    } as unknown as ToolRunContext) as { replayed: { isError: boolean; content: { text: string }[] }[] }
    expect(value.replayed[0]?.isError).toBe(true)
    expect(value.replayed[0]?.content[0]?.text).toContain('取消')
    expect(called).toBe(false)
  })

  it('forwards concludeTurn and deferred contexts from replayed results to the notify execution', async () => {
    const h = await harness()
    h.ctx.tools.register(defineTool({
      name: 'terminal',
      description: 'terminal',
      parameters: {},
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
      execute: async (_args, exec) => {
        exec.concludeTurn()
        exec.deferContext(createUserMessage({ content: [{ type: 'text', text: 'deferred' }], source: { kind: 'user' } }))
        return 'done'
      },
    }))
    installTeamTools(h.agent, 'executor', { notifyCommander: vi.fn(async () => undefined) } as unknown as Interactions, h.checkpoint)
    await h.ctx.tools.execute({
      calls: [{ type: 'tool-call', id: ToolCallId('m1'), name: 'terminal', arguments: '{}' }],
      agent: h.agent,
      signal: new AbortController().signal,
    })
    const notify = h.ctx.tools.get('notify_commander', h.agent)!
    const concludeTurn = vi.fn()
    const deferContext = vi.fn()
    await notify.execute({ goal: 'g', status: 's' }, {
      agent: h.agent,
      signal: new AbortController().signal,
      deferContext,
      concludeTurn,
    } as unknown as ToolRunContext)
    expect(concludeTurn).toHaveBeenCalledOnce()
    expect(deferContext).toHaveBeenCalledOnce()
  })


  it('really settles the 443-Q ledger route once through replay using real Interactions and LedgerService', async () => {
    const h = await harness({ role: 'executor' })
    // A real LedgerService over a minimal in-memory state store: the task credit starts open.
    let ledger = {
      schemaVersion: 1 as const,
      revision: 1,
      rootSessionId: SessionId('architect-1'),
      entries: [
        { node: 'commander' as const, peer: 'executor' as const, channel: 'task' as const, balance: -1 },
        { node: 'executor' as const, peer: 'commander' as const, channel: 'task' as const, balance: 1 },
      ],
    }
    const ledgerStore = {
      read: () => ({ role: 'executor', rootSessionId: 'architect-1' }),
      readLedger: () => ledger,
      withTeamLock: async (_root: SessionId, fn: (tx: unknown) => Promise<unknown>) => fn({
        readLedger: () => ledger,
        updateLedger: async (_root: SessionId, update: () => typeof ledger) => { ledger = update() },
      }),
    }
    const ledgerService = new LedgerService(ledgerStore as never)
    const root = {
      role: 'architect' as const,
      rootSessionId: 'architect-1',
      sessionId: 'architect-1',
      schemaVersion: 1 as const,
      revision: 1,
      activeTask: true,
      waitingUser: false,
      team: {
        state: 'ready' as const,
        members: {
          commander: { childId: 'commander-1', messageId: 'm-c' },
          executor: { childId: 'executor-1', messageId: 'm-e' },
        },
      },
    }
    const teams = {
      contextOf: async () => ({ role: 'executor' as const, rootId: SessionId('architect-1'), root, members: root.team.members }),
    }
    const delivered: unknown[] = []
    const ctx = h.ctx as unknown as Record<string, unknown>
    ctx.subagents = {
      sendMessage: async (_from: unknown, to: SessionId, content: unknown, options: unknown) => {
        delivered.push({ to: String(to), content, options })
        return 'msg-replay'
      },
    }
    ctx.agents = { get: () => undefined }
    const interactions = new Interactions(ctx as never, ledgerStore as never, teams as never, ledgerService, async () => undefined)
    installTeamTools(h.agent, 'executor', interactions, h.checkpoint)

    // Model first tries to report 443-Q; checkpoint blocks it and records the call.
    const blocked = await h.ctx.tools.execute({
      calls: [{
        type: 'tool-call', id: ToolCallId('model-443q'), name: 'report_commander_result',
        arguments: JSON.stringify({ content: '# 443-Q 完成' }),
      }],
      agent: h.agent,
      signal: new AbortController().signal,
    })
    expect(blocked.results[0]!.result.isError).toBe(true)
    expect(ledger.entries).toEqual([
      { node: 'commander', peer: 'executor', channel: 'task', balance: -1 },
      { node: 'executor', peer: 'commander', channel: 'task', balance: 1 },
    ])

    // The model sends notify_commander; replay must really route the report and close the ledger.
    const notify = h.ctx.tools.get('notify_commander', h.agent)!
    const value = await notify.execute({ goal: '交付 443-Q', status: '已完成' }, {
      agent: h.agent,
      signal: new AbortController().signal,
      deferContext: vi.fn(),
      concludeTurn: vi.fn(),
    } as unknown as ToolRunContext) as { replayed: { isError: boolean; name: string; content: { text: string }[] }[] }
    expect(value.replayed[0]?.name).toBe('report_commander_result')
    if (value.replayed[0]?.isError !== false) console.log('DEBUG2', JSON.stringify(value.replayed[0]))
    expect(value.replayed[0]?.isError).toBe(false)
    expect(value.replayed[0]?.content).toEqual([{ type: 'text', text: '{"accepted":true}' }])
    expect(delivered).toHaveLength(2)
    expect(delivered.every(item => (item as { to: string }).to === 'commander-1')).toBe(true)
    expect(JSON.stringify(delivered[0])).toContain('阶段通知')
    expect(JSON.stringify(delivered[1])).toContain('Team report-close (result)')
    expect(JSON.stringify(delivered[1])).toContain('# 443-Q 完成')
    expect(ledger.entries).toEqual([
      { node: 'commander', peer: 'executor', channel: 'task', balance: 0 },
      { node: 'executor', peer: 'commander', channel: 'task', balance: 0 },
    ])
    expect(ledger.revision).toBe(2)

    // No second delivery even when the model emits another notify: the blocked call was consumed exactly once.
    await notify.execute({ goal: '最终状态', status: '已交付' }, {
      agent: h.agent,
      signal: new AbortController().signal,
      deferContext: vi.fn(),
      concludeTurn: vi.fn(),
    } as unknown as ToolRunContext)
    expect(delivered).toHaveLength(3)
    expect(ledger.revision).toBe(2)
  })



  it('default execute without toolSet enforces agent restrictions and dynamic AgentToolRegistry availability', async () => {
    const h = await harness()
    h.agent.ctx.tools.restrict({ deny: ['restricted-echo'] })
    h.ctx.tools.register(defineTool({
      name: 'restricted-echo',
      description: 'restricted',
      parameters: {},
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
      execute: async () => 'restricted-ran',
    }))
    const dynamicRegistry = new AgentToolRegistry()
    h.ctx.tools.include(dynamicRegistry)
    dynamicRegistry.register(defineTool({
      name: 'dynamic-echo',
      description: 'dynamic',
      parameters: { text: { type: 'string', required: true } },
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
      execute: async (args: { text: string }) => `dynamic:${args.text}`,
    }))
    dynamicRegistry.set(h.agent, ['dynamic-echo'])
    installTeamTools(h.agent, 'executor', { notifyCommander: vi.fn(async () => undefined) } as unknown as Interactions, h.checkpoint)

    const blocked = await h.ctx.tools.execute({
      calls: [
        { type: 'tool-call', id: ToolCallId('r1'), name: 'restricted-echo', arguments: '{}' },
        { type: 'tool-call', id: ToolCallId('d1'), name: 'dynamic-echo', arguments: JSON.stringify({ text: 'x' }) },
      ],
      agent: h.agent,
      signal: new AbortController().signal,
    })
    expect(blocked.results.every(result => result.result.isError)).toBe(true)
    expect(h.checkpoint.interruptedOf(h.agent).map(call => call.name)).toEqual(['restricted-echo', 'dynamic-echo'])
    const notify = h.ctx.tools.get('notify_commander', h.agent)!
    const value = await notify.execute({ goal: 'g', status: 's' }, {
      agent: h.agent,
      signal: new AbortController().signal,
      deferContext: vi.fn(),
      concludeTurn: vi.fn(),
    } as unknown as ToolRunContext) as { replayed: { name: string; isError: boolean; content: { text: string }[] }[] }
    expect(value.replayed[0]?.name).toBe('restricted-echo')
    expect(value.replayed[0]?.isError).toBe(true)
    expect(value.replayed[0]?.content[0]?.text).toContain('restricted-echo')
    expect(value.replayed[1]?.name).toBe('dynamic-echo')
    expect(value.replayed[1]?.isError).toBe(false)
    expect(value.replayed[1]?.content).toEqual([{ type: 'text', text: 'dynamic:x' }])
  })

  it('replay denies a tool withdrawn after it was blocked', async () => {
    const h = await harness()
    const dynamicRegistry = new AgentToolRegistry()
    h.ctx.tools.include(dynamicRegistry)
    dynamicRegistry.register(defineTool({
      name: 'dynamic-echo',
      description: 'dynamic',
      parameters: {},
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
      execute: async () => 'dynamic-ran',
    }))
    dynamicRegistry.set(h.agent, ['dynamic-echo'])
    installTeamTools(h.agent, 'executor', { notifyCommander: vi.fn(async () => undefined) } as unknown as Interactions, h.checkpoint)
    await h.ctx.tools.execute({
      calls: [{ type: 'tool-call', id: ToolCallId('d1'), name: 'dynamic-echo', arguments: '{}' }],
      agent: h.agent,
      signal: new AbortController().signal,
    })
    dynamicRegistry.set(h.agent, [])
    const notify = h.ctx.tools.get('notify_commander', h.agent)!
    const value = await notify.execute({ goal: 'g', status: 's' }, {
      agent: h.agent,
      signal: new AbortController().signal,
      deferContext: vi.fn(),
      concludeTurn: vi.fn(),
    } as unknown as ToolRunContext) as { replayed: { isError: boolean; content: { text: string }[] }[] }
    expect(value.replayed[0]?.isError).toBe(true)
    expect(value.replayed[0]?.content[0]?.text).toContain('dynamic-echo')
    expect(value.replayed[0]?.content[0]?.text).not.toContain('dynamic-ran')
  })


  it('replay enforces host parameter validation and never runs a tool with invalid arguments', async () => {
    const h = await harness()
    let ran = false
    h.ctx.tools.register(defineTool({
      name: 'needs-text',
      description: 'requires text',
      parameters: { text: { type: 'string', required: true } },
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
      execute: async (args: { text: string }) => { ran = true; return args.text },
    }))
    installTeamTools(h.agent, 'executor', { notifyCommander: vi.fn(async () => undefined) } as unknown as Interactions, h.checkpoint)
    // A blocked model call with valid JSON but missing the required field.
    await h.ctx.tools.execute({
      calls: [{ type: 'tool-call', id: ToolCallId('bad-1'), name: 'needs-text', arguments: '{}' }],
      agent: h.agent,
      signal: new AbortController().signal,
    })
    const notify = h.ctx.tools.get('notify_commander', h.agent)!
    const value = await notify.execute({ goal: 'g', status: 's' }, {
      agent: h.agent,
      signal: new AbortController().signal,
      deferContext: vi.fn(),
      concludeTurn: vi.fn(),
    } as unknown as ToolRunContext) as { replayed: { isError: boolean; error?: string; content: { text: string }[] }[] }
    expect(value.replayed[0]?.isError).toBe(true)
    expect(value.replayed[0]?.content[0]?.text).toContain('text')
    expect(ran).toBe(false)
  })


  it('stops starting later replayed calls when cancellation arrives during an earlier call', async () => {
    const h = await harness()
    const controller = new AbortController()
    const ran: string[] = []
    h.ctx.tools.register(defineTool({
      name: 'first',
      description: 'first',
      parameters: {},
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
      execute: async () => { ran.push('first'); controller.abort(); return 'first-done' },
    }))
    h.ctx.tools.register(defineTool({
      name: 'second',
      description: 'second',
      parameters: {},
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
      execute: async () => { ran.push('second'); return 'second-done' },
    }))
    installTeamTools(h.agent, 'executor', { notifyCommander: vi.fn(async () => undefined) } as unknown as Interactions, h.checkpoint)
    await h.ctx.tools.execute({
      calls: [
        { type: 'tool-call', id: ToolCallId('m1'), name: 'first', arguments: '{}' },
        { type: 'tool-call', id: ToolCallId('m2'), name: 'second', arguments: '{}' },
      ],
      agent: h.agent,
      signal: new AbortController().signal,
    })
    const notify = h.ctx.tools.get('notify_commander', h.agent)!
    const value = await notify.execute({ goal: 'g', status: 's' }, {
      agent: h.agent,
      signal: controller.signal,
      deferContext: vi.fn(),
      concludeTurn: vi.fn(),
    } as unknown as ToolRunContext) as { replayed: { name: string; isError: boolean; error?: string }[] }
    expect(ran).toEqual(['first'])
    // The started call settles under the host's post-abort cancellation result; the later one is never started.
    expect(value.replayed[0]?.name).toBe('first')
    expect(value.replayed[0]?.isError).toBe(true)
    expect(value.replayed[1]?.name).toBe('second')
    expect(value.replayed[1]?.isError).toBe(true)
    expect(value.replayed[1]?.error).toContain('取消')
  })

})
