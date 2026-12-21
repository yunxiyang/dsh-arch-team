import { describe, expect, it, vi } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createSystemMessage } from '@deepseek-ai/dsh-llm'
import { checkSessionLog, SessionId, type Session } from '@deepseek-ai/dsh-session'
import { ArraySessionData, type SessionDataService } from '@deepseek-ai/dsh-session-data'
import { Session as SessionImpl } from '@deepseek-ai/dsh-session-store'
import { MemberBoundary } from '../src/host/member-boundary.ts'
import type { ContextCheckpoint } from '../src/host/context-checkpoint.ts'

interface RequestConfig {
  readonly provider: string
  readonly model: string
}

type RequestHandler = (
  payload: {
    readonly agent: Agent
    readonly turn: number
    readonly step: number
    readonly signal: AbortSignal
  },
  next: () => Promise<RequestConfig>,
) => Promise<RequestConfig>

type EventHandler = (session: Session, event: { readonly type: string; readonly data: unknown }) => void

function createSession(id: string): Session {
  const sessionId = SessionId(id)
  const data = new ArraySessionData(
    checkSessionLog(sessionId, undefined, undefined, undefined, 'snapshot'),
    {} as SessionDataService,
  )
  return SessionImpl.fromData(data, { mode: 'create' })
}

function fixture(preset = 'arch-team-executor', options: { freshSession?: boolean } = { freshSession: true }) {
  const session = createSession('member-1')
  let requestHandler: RequestHandler | undefined
  let eventHandler: EventHandler | undefined
  const systemUpdates = vi.fn(() => session.surface.systemNodes.length === 0
    ? [{
        message: createSystemMessage('mock system prompt'),
        intent: { surfaceOp: 'append' as const },
      }]
    : [])
  const assemble = vi.fn(async () => ({
    systemUpdates,
  }))
  const agent = {
    id: 'member-1',
    session,
    model: {
      current: () => ({ provider: 'mock', model: 'member-model' }),
    },
    ctx: {
      tools: { getAll: () => [] },
      systemPrompt: { assemble },
      on(name: string, callback: unknown) {
        if (name === 'agent/request') requestHandler = callback as RequestHandler
        if (name === 'session/event') eventHandler = callback as EventHandler
        return () => undefined
      },
    },
  } as unknown as Agent
  const resetAnchor = vi.fn()
  const checkpoint = { resetAnchor } as unknown as ContextCheckpoint
  const logger = { info: vi.fn() }
  const agentPresets = { composedPreset: vi.fn(() => preset) }
  const boundary = new MemberBoundary({ logger, agentPresets } as never, checkpoint)
  const dispose = boundary.install(agent, { freshSession: options.freshSession === true })

  const runRequest = async (turn: number, step: number) => {
    const handler = requestHandler
    if (handler === undefined) throw new Error('missing agent/request handler')
    return handler(
      { agent, turn, step, signal: new AbortController().signal },
      async () => ({ provider: 'mock', model: 'member-model' }),
    )
  }

  return {
    agent,
    boundary,
    dispose,
    assemble,
    emitEvent: (event: { readonly type: string; readonly data: unknown }) => {
      const handler = eventHandler
      if (handler === undefined) throw new Error('missing session/event handler')
      handler(session, event)
    },
    logger,
    resetAnchor,
    runRequest,
    session,
    systemUpdates,
  }
}

function openStep(session: Session, turn: number, step: number): void {
  session.append('turn/start', { turn })
  session.append('step/start', { turn, step })
}

function closeStep(session: Session, turn: number, step: number): void {
  session.append('step/end', { turn, step })
  session.append('turn/end', { turn, reason: { kind: 'completed' } })
}

function boundaryEvents(session: Session) {
  return session.snapshotEvents().filter(event =>
    event.type === 'assistant/message' || event.type === 'tool/call' || event.type === 'tool/result')
}

describe('member notify boundary', () => {
  it('injects one fake notify_commander call pair at specialist startup', async () => {
    const f = fixture('arch-team-executor')
    openStep(f.session, 1, 1)

    await f.runRequest(1, 1)

    const surface = f.session.snapshotEvents().filter(event => event.surfaceOp !== undefined)
    expect(surface.map(event => event.type)).toEqual([
      'system/message',
      'assistant/message',
      'tool/result',
    ])
    const events = boundaryEvents(f.session)
    expect(events.map(event => event.type)).toEqual(['assistant/message', 'tool/call', 'tool/result'])
    const assistant = events[0]
    if (assistant?.type !== 'assistant/message') throw new Error('missing boundary assistant message')
    expect(assistant.data.message.content).toContainEqual(expect.objectContaining({
      type: 'tool-call',
      name: 'notify_commander',
    }))
    expect(f.session.deriveMessages().map(message => message.role)).toEqual(['system', 'assistant', 'tool'])
    expect(f.resetAnchor).toHaveBeenCalledWith(f.agent)
    expect(f.logger.info).toHaveBeenCalledWith(expect.stringContaining('injected notify_commander boundary'))
    expect(f.assemble).toHaveBeenCalledTimes(1)
    expect(f.systemUpdates).toHaveBeenCalledWith(false)

    await f.runRequest(1, 1)
    expect(boundaryEvents(f.session)).toHaveLength(3)
  })

  it('injects notify_architect for the commander', async () => {
    const f = fixture('arch-team-commander')
    openStep(f.session, 1, 1)

    await f.runRequest(1, 1)

    const assistant = boundaryEvents(f.session).find(event => event.type === 'assistant/message')
    if (assistant?.type !== 'assistant/message') throw new Error('missing boundary assistant message')
    expect(assistant.data.message.content).toContainEqual(expect.objectContaining({
      type: 'tool-call',
      name: 'notify_architect',
    }))
    expect(f.logger.info).toHaveBeenCalledWith(expect.stringContaining('injected notify_architect boundary'))
  })

  it('injects a new boundary after a successful compaction and not after a failed one', async () => {
    const f = fixture('arch-team-reviewer')
    openStep(f.session, 1, 1)
    await f.runRequest(1, 1)
    closeStep(f.session, 1, 1)

    f.emitEvent({
      type: 'compaction/end',
      data: { compactionId: 'failed', turn: null, error: 'boom' },
    })
    openStep(f.session, 2, 1)
    await f.runRequest(2, 1)
    expect(boundaryEvents(f.session)).toHaveLength(3)
    closeStep(f.session, 2, 1)

    f.emitEvent({
      type: 'compaction/end',
      data: { compactionId: 'ok', turn: null },
    })
    openStep(f.session, 3, 1)
    await f.runRequest(3, 1)
    expect(boundaryEvents(f.session)).toHaveLength(6)
    expect(f.resetAnchor).toHaveBeenCalledTimes(2)
    expect(f.assemble).toHaveBeenCalledTimes(1)
  })

  it('does not inject for the architect preset', async () => {
    const f = fixture('arch-team-architect')
    openStep(f.session, 1, 1)

    await f.runRequest(1, 1)

    expect(boundaryEvents(f.session)).toHaveLength(0)
    expect(f.resetAnchor).not.toHaveBeenCalled()
  })

  it('does not inject on resumed or existing session activation without compaction', async () => {
    const f = fixture('arch-team-executor', { freshSession: false })
    openStep(f.session, 1, 1)

    await f.runRequest(1, 1)
    await f.runRequest(1, 2)
    await f.runRequest(2, 1)

    expect(boundaryEvents(f.session)).toHaveLength(0)
    expect(f.resetAnchor).not.toHaveBeenCalled()
  })

  it('injects only once across ordinary requests and repeated requests', async () => {
    const f = fixture('arch-team-executor')
    openStep(f.session, 1, 1)

    await f.runRequest(1, 1)
    await f.runRequest(1, 2)
    await f.runRequest(2, 1)

    expect(boundaryEvents(f.session)).toHaveLength(3)
    expect(f.resetAnchor).toHaveBeenCalledTimes(1)
  })

  it('still injects after successful compaction on a resumed session and not after failed compaction', async () => {
    const f = fixture('arch-team-executor', { freshSession: false })
    openStep(f.session, 1, 1)
    await f.runRequest(1, 1)
    expect(boundaryEvents(f.session)).toHaveLength(0)

    f.emitEvent({
      type: 'compaction/end',
      data: { compactionId: 'failed', turn: null, error: 'boom' },
    })
    openStep(f.session, 2, 1)
    await f.runRequest(2, 1)
    expect(boundaryEvents(f.session)).toHaveLength(0)

    f.emitEvent({
      type: 'compaction/end',
      data: { compactionId: 'ok', turn: null },
    })
    openStep(f.session, 3, 1)
    await f.runRequest(3, 1)
    expect(boundaryEvents(f.session)).toHaveLength(3)
    expect(f.resetAnchor).toHaveBeenCalledTimes(1)

    await f.runRequest(3, 2)
    expect(boundaryEvents(f.session)).toHaveLength(3)
  })
})
