/** Scratch prototype probe; run through DSH's test matrix, not as plugin code. */
import { mkdtempSync, rmSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import type { Agent } from '@deepseek-ai/dsh-agent'
import {
  createUserMessage,
  LlmAdapter,
  ReasoningEffortId,
  type GenerateOptions,
  type LlmResolvedModelInfo,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import * as SubagentSpawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { mountWorkingDirectoryFixture } from './working-directory-fixture.ts'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    'arch-team-probe/state': {
      schemaVersion: 1
      interactionId: string
      state: 'accepted' | 'working' | 'result_ready' | 'delivered'
      result?: string
    }
  }
}

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  const errors: unknown[] = []
  for (const cleanup of cleanups.splice(0).reverse()) {
    try { await cleanup() } catch (error: unknown) { errors.push(error) }
  }
  if (errors.length === 1) throw errors[0]
  if (errors.length > 1) throw new AggregateError(errors, 'probe cleanup failed')
})

function textChunks(text: string): StreamChunk[] {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

class ProbeAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({
      provider, id: model, name: model,
      reasoning: { efforts: [{ id: ReasoningEffortId('off'), name: 'Off' }] },
    })
  }

  async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    const input = options.messages.flatMap(message => message.role === 'user'
      ? message.content.flatMap(block => block.type === 'text' ? [block.text] : [])
      : []).join('\n')
    if (input.includes('PROBE_COMMANDER')) yield* textChunks('commander result')
    else if (input.includes('PROBE_ARCHITECT')) yield* textChunks('architect acknowledged result')
    else throw new Error(`probe unexpected input: ${input}`)
  }
}

function waitForNextIdle(ctx: Context, agent: Agent): Promise<void> {
  return new Promise((resolve) => {
    const dispose = ctx.on('agent/status', ({ agent: actual, status }) => {
      if (actual !== agent || status !== 'idle') return
      dispose()
      resolve()
    })
  })
}

type ProbeState = {
  schemaVersion: 1
  interactionId: string
  state: 'accepted' | 'working' | 'result_ready' | 'delivered'
  result?: string
}

const probeStateSchema = z.object({
  schemaVersion: z.literal(1), interactionId: z.string(),
  state: z.enum(['accepted', 'working', 'result_ready', 'delivered']), result: z.string().optional(),
})

function appendProbeState(session: import('@deepseek-ai/dsh-session').Session, data: ProbeState): void {
  session.append({
    type: 'arch-team-probe/state', seq: session.seq, time: Date.now(), data, ignorable: true,
  } as never, data as never)
}

describe('interaction handoff probe', () => {
  async function bootExternalAgent(ctx: Context): Promise<void> {
    await mountAgentLoopTestDependencies(ctx)
    await mountWorkingDirectoryFixture(ctx)
    const root = mkdtempSync(join(tmpdir(), 'dsh-interaction-probe-'))
    const persistenceFiber = await ctx.plugin(JsonlSessionPersistence, { root, compression: 'none' })
    cleanups.push(async () => {
      await persistenceFiber.dispose()
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    })
    await ctx.plugin(AgentLoop, { agents: [] })
    await ctx.plugin(SubagentRuntime)
    await ctx.plugin(SubagentSpawn, { providerName: 'spawn' })
  }

  it('pairs an activation result, then wakes the original root after persisting result-ready', async () => {
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await bootExternalAgent(ctx)
    const adapter = new ProbeAdapter()
    ctx.llm.registerAdapter(['probe'], adapter)

    const architect = await ctx.agentLoop.create('architect', { provider: 'probe', model: 'probe' })
    const interactionId = 'probe-interaction-1'
    let committed: 'accepted' | 'working' | 'result_ready' | 'delivered' = 'accepted'
    ctx.on('session/event', (session, event) => {
      if (session === architect.session && event.type === 'arch-team-probe/state') committed = event.data.state
    })
    appendProbeState(architect.session, { schemaVersion: 1, interactionId, state: committed })
    expect(await ctx.sessions.flush(architect.session)).toBe(true)

    const started = await ctx.subagents.startActivation({
      provider: 'spawn',
      childId: `commander-${randomUUID()}`,
      label: 'probe commander',
      prompt: [{ type: 'text', text: 'PROBE_COMMANDER' }],
      parent: architect,
      delivery: 'caller',
      signal: new AbortController().signal,
    })
    const result = await started.result
    expect(result.stopReason).toBe('completed')
    expect(result.output).toEqual([{ type: 'text', text: 'commander result' }])

    committed = 'result_ready'
    appendProbeState(architect.session, {
      schemaVersion: 1, interactionId, state: committed, result: 'commander result',
    })
    expect(await ctx.sessions.flush(architect.session)).toBe(true)
    const idle = waitForNextIdle(ctx, architect)
    architect.followup(createUserMessage({
      content: [{ type: 'text', text: `PROBE_ARCHITECT result for ${interactionId}` }],
      source: { kind: 'user' },
    }))
    await idle
    await ctx.sessions.flush(architect.session)
    expect(adapter.requests.at(-1)?.messages.some(message => message.role === 'assistant'
      && message.content.some(block => block.type === 'text' && block.text === 'commander result'))).toBe(false)
    expect(adapter.requests.at(-1)?.messages.some(message => message.role === 'user'
      && message.content.some(block => block.type === 'text'
        && block.text.includes(`result for ${interactionId}`)))).toBe(true)
    appendProbeState(architect.session, {
      schemaVersion: 1, interactionId, state: 'delivered', result: 'commander result',
    })
    committed = 'delivered'
    expect(await ctx.sessions.flush(architect.session)).toBe(true)
    expect(committed).toBe('delivered')
  })

  it('cold-resumes a released architect and delivers the persisted interaction result', async () => {
    const harness = new Context()
    await mountAgentLoopTestDependencies(harness)
    const root = mkdtempSync(join(tmpdir(), 'dsh-interaction-cold-probe-'))
    const persistenceFiber = await harness.plugin(JsonlSessionPersistence, { root, compression: 'none' })
    await harness.plugin(AgentLoop, { agents: [] })
    const adapter = new ProbeAdapter()
    harness.llm.registerAdapter(['probe'], adapter)
    const create = await harness.agentLoop.create('architect-cold', { provider: 'probe', model: 'probe' }, { cwd: root })
    appendProbeState(create.session, {
      schemaVersion: 1, interactionId: 'cold-interaction-1', state: 'working',
    })
    expect(await harness.sessions.flush(create.session)).toBe(true)
    await harness.fiber.dispose()

    const fresh = new Context()
    cleanups.push(() => fresh.fiber.dispose())
    await mountAgentLoopTestDependencies(fresh)
    await fresh.plugin(JsonlSessionPersistence, { root, compression: 'none' })
    await fresh.plugin(AgentLoop, { agents: [] })
    const coldAdapter = new ProbeAdapter()
    fresh.llm.registerAdapter(['probe'], coldAdapter)
    const resumed = await fresh.agents.resume({
      resumeSessionId: 'architect-cold', agentOptions: { provider: 'probe', model: 'probe' },
    })
    appendProbeState(resumed.agent.session, {
      schemaVersion: 1, interactionId: 'cold-interaction-1', state: 'result_ready', result: 'cold result',
    })
    expect(await fresh.sessions.flush(resumed.agent.session)).toBe(true)
    const idle = waitForNextIdle(fresh, resumed.agent)
    resumed.agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'PROBE_ARCHITECT cold result for cold-interaction-1' }],
      source: { kind: 'user' },
    }))
    await idle
    expect(coldAdapter.requests.at(-1)?.messages.some(message => message.role === 'user'
      && message.content.some(block => block.type === 'text'
        && block.text.includes('cold result for cold-interaction-1')))).toBe(true)
    await resumed.dispose()
    await fresh.fiber.dispose()
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })
})
