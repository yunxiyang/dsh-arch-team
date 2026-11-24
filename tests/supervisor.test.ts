import { expect, it } from 'vitest'
import { recoveryFor, triggeredListeners } from '../src/supervisor.ts'
import { snapshotSchema } from '../src/state/schema.ts'

it('only returns listeners that have been durably triggered', () => {
  const base = { sessionId: 'commander', workId: 'work',
    interactionId: 'delegation', peerSessionId: 'commander', until: 'member_outcome',
    registeredTurn: 2, registeredAfter: 1 }
  const commander = snapshotSchema.parse({ schemaVersion: 1, revision: 1, rootSessionId: 'architect', sessionId: 'commander', role: 'commander',
    listeners: [
      { ...base, listenerId: 'sleeping', status: 'active' },
      { ...base, listenerId: 'ready', status: 'triggered', triggerReason: 'Matched result', triggeredAt: 2 },
      { ...base, listenerId: 'closed', status: 'cancelled', cancelledAt: 3 },
    ] })
  const views = [{ snapshot: commander, events: [] }]

  expect(triggeredListeners(views, 'work')).toEqual([
    expect.objectContaining({ targetId: 'commander', listener: expect.objectContaining({ listenerId: 'ready' }) }),
  ])
})

it('never recovers a delegate merely because the member stopped without reporting', () => {
  const delegation = { interactionId: 'delegation', workId: 'work', senderSessionId: 'commander', targetSessionId: 'executor',
    kind: 'delegate' as const, content: 'Run checks', createdAt: 1, callId: 'delegate-call', attemptId: 'attempt', deliveryState: 'accepted' as const }
  const base = { schemaVersion: 1 as const, revision: 1, rootSessionId: 'architect' }
  const commander = snapshotSchema.parse({ ...base, sessionId: 'commander', role: 'commander', interactions: [delegation],
    listeners: [{ listenerId: 'waiting', sessionId: 'commander', workId: 'work', interactionId: 'delegation', peerSessionId: 'executor',
      until: 'member_outcome', registeredTurn: 2, registeredAfter: 1, status: 'active' }] })
  const executor = snapshotSchema.parse({ ...base, sessionId: 'executor', role: 'executor' })

  expect(triggeredListeners([{ snapshot: commander, events: [] }, { snapshot: executor, events: [] }], 'work')).toEqual([])
})

it('records how a work ended and stops waking cancelled listeners', () => {
  const base = { schemaVersion: 1 as const, revision: 1, rootSessionId: 'architect' }
  const architect = snapshotSchema.parse({ ...base, sessionId: 'architect', role: 'architect',
    team: { state: 'ready', members: {
      commander: { childId: 'commander', messageId: 'm' }, explorer: { childId: 'explorer', messageId: 'm' },
      executor: { childId: 'executor', messageId: 'm' }, reviewer: { childId: 'reviewer', messageId: 'm' } } },
    works: [{ workId: 'work', startedAt: 1, endedAt: 2, stopReason: 'stopped' }],
    recoveries: [] })
  const commander = snapshotSchema.parse({ ...base, sessionId: 'commander', role: 'commander',
    listeners: [{ listenerId: 'closed', sessionId: 'commander', workId: 'work', interactionId: 'delegation',
      peerSessionId: 'executor', until: 'member_outcome', registeredTurn: 2, registeredAfter: 1,
      status: 'cancelled', cancelledAt: 2 }] })

  expect(architect.role === 'architect' && architect.works?.[0]?.stopReason).toBe('stopped')
  expect(triggeredListeners([{ snapshot: commander, events: [] }], 'work')).toEqual([])
})

it('addresses the recovery to the session that owns the waited interaction', () => {
  // The commander creates the delegate, so that record lives in the commander
  // session. The listener's own sessionId is the commander; peerSessionId is
  // the member that produces the outcome.
  const listener = { listenerId: 'l', sessionId: 'commander', workId: 'work', interactionId: 'delegate',
    peerSessionId: 'explorer', until: 'member_outcome' as const, registeredTurn: 2, registeredAfter: 1, status: 'triggered' as const }
  const recovery = recoveryFor(listener, 'Matched result', 3)

  expect(recovery.ownerSessionId).toBe('commander')
  expect(recovery.targetSessionId).toBe('commander')
  expect(recovery.interactionId).toBe('delegate')
})
