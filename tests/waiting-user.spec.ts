import { describe, expect, it } from 'vitest'
import { architectWakeAllowed, partitionWaitingInput } from '../src/waiting-user.ts'

function message(kind: string) {
  return { source: { kind } }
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
    expect(result.immediate).toEqual([runtime])
  })

  it('keeps an internal-only wake as deferred input', () => {
    const agent = message('agent-message')
    const result = partitionWaitingInput([agent])

    expect(result.user).toEqual([])
    expect(result.deferred).toEqual([agent])
    expect(result.immediate).toEqual([])
  })
})
