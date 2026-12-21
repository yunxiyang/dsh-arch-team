import { describe, expect, it } from 'vitest'
import {
  architectTurnSource,
  architectWakeAllowed,
  filterIgnoredSettlements,
  hasBusinessInput,
  partitionWaitingInput,
} from '../src/waiting-user.ts'

function message(kind: string, senderSessionId?: string) {
  return { source: { kind, ...senderSessionId === undefined ? {} : { senderSessionId } } }
}

describe('waiting-user input partition', () => {
  it('blocks architect wakes while a user question is pending', () => {
    expect(architectWakeAllowed({ activeTask: true, waitingUser: true })).toBe(false)
    expect(architectWakeAllowed({ activeTask: true, waitingUser: false })).toBe(true)
    expect(architectWakeAllowed({ activeTask: false, waitingUser: false })).toBe(false)
  })

  it('separates real user input from team traffic', () => {
    const user = message('user')
    const agent = message('agent-message')
    const settlement = message('subagent-settled')
    const supervisor = message('arch-team-supervisor')
    const runtime = message('working-directory')

    const result = partitionWaitingInput([supervisor, agent, runtime, user, settlement])

    expect(result.user).toEqual([user])
    expect(result.deferred).toEqual([supervisor, agent, settlement])
    expect(result.ignored).toEqual([])
    expect(result.immediate).toEqual([runtime])
  })

  it('keeps an internal-only wake as deferred input', () => {
    const agent = message('agent-message')
    const result = partitionWaitingInput([agent])

    expect(result.user).toEqual([])
    expect(result.deferred).toEqual([agent])
    expect(result.ignored).toEqual([])
    expect(result.immediate).toEqual([])
  })

  it('ignores only fixed-team settlement senders', () => {
    const fixed = message('subagent-settled', 'fixed-member')
    const other = message('subagent-settled', 'other-child')
    const result = partitionWaitingInput([fixed, other], new Set(['fixed-member']))

    expect(result.ignored).toEqual([fixed])
    expect(result.deferred).toEqual([other])
  })

  it('treats runtime snapshots without business input as an empty step', () => {
    const settlement = message('subagent-settled', 'fixed-member')
    const runtime = message('runtime-context')
    const filtered = filterIgnoredSettlements([settlement, runtime], [settlement])

    expect(filtered).toEqual([runtime])
    expect(hasBusinessInput(filtered)).toBe(false)
    expect(hasBusinessInput([message('agent-message')])).toBe(true)
  })

  it('classifies architect turns from their admitted input', () => {
    expect(architectTurnSource([message('arch-team-notify')])).toBe('notification')
    expect(architectTurnSource([message('user')])).toBe('user')
    expect(architectTurnSource([message('arch-team-notify'), message('user')])).toBe('user')
    expect(architectTurnSource([message('working-directory')])).toBe('other')
  })
})
