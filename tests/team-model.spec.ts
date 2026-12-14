import type { Agent } from '@deepseek-ai/dsh-agent'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { describe, expect, it, vi } from 'vitest'
import {
  claimDeferredTeamModel,
  syncTeamMemberModel,
  syncTeamMemberModelAtTurnStart,
  teamModelOf,
} from '../src/team-model.ts'
import { presetFollowsCommanderModel } from '../src/team-model-roles.ts'

function agent(status: 'idle' | 'running', provider = 'deepseek-official', model = 'member-model'): {
  agent: Agent
  select: ReturnType<typeof vi.fn>
} {
  const select = vi.fn()
  const agent = {
    id: 'member',
    status,
    model: {
      current: () => ({ provider, model, reasoningEffort: ReasoningEffortId('max') }),
      select,
    },
  } as unknown as Agent
  return { agent, select }
}

describe('team model route', () => {
  const commander = {
    id: 'commander',
    model: {
      current: () => ({ provider: 'deepseek-official', model: 'commander-model', reasoningEffort: ReasoningEffortId('high') }),
    },
  } as unknown as Agent

  it('reads the commander route for new professional members', () => {
    expect(teamModelOf(commander)).toEqual({
      provider: 'deepseek-official',
      model: 'commander-model',
      reasoningEffort: 'high',
    })
  })

  it('limits the follower rule to professional presets', () => {
    expect(presetFollowsCommanderModel('arch-team-explorer')).toBe(true)
    expect(presetFollowsCommanderModel('arch-team-searcher')).toBe(true)
    expect(presetFollowsCommanderModel('arch-team-commander')).toBe(false)
    expect(presetFollowsCommanderModel('arch-team-architect')).toBe(false)
  })

  it('switches an idle member immediately', () => {
    const member = agent('idle')
    expect(syncTeamMemberModel(member.agent, commander)).toBe(true)
    expect(member.select).toHaveBeenCalledWith({
      provider: 'deepseek-official',
      model: 'commander-model',
      reasoningEffort: ReasoningEffortId('high'),
    })
  })

  it('claims a bus-delayed route selection at the next member turn', () => {
    const member = agent('idle')
    expect(claimDeferredTeamModel(member.agent, commander)).toBe(true)
    expect(member.select).toHaveBeenCalledWith({
      provider: 'deepseek-official',
      model: 'commander-model',
      reasoningEffort: ReasoningEffortId('high'),
    })
  })

  it('applies the commander route at a running turn boundary', () => {
    const member = agent('running')
    expect(syncTeamMemberModelAtTurnStart(member.agent, commander)).toBe(true)
    expect(member.select).toHaveBeenCalledWith({
      provider: 'deepseek-official',
      model: 'commander-model',
      reasoningEffort: ReasoningEffortId('high'),
    })
  })

  it('leaves a running member on its current route until its next turn start', () => {
    const member = agent('running')
    expect(syncTeamMemberModel(member.agent, commander)).toBe(false)
    expect(member.select).not.toHaveBeenCalled()
  })

  it('does not append a duplicate notice for the same route', () => {
    const member = agent('running', 'deepseek-official', 'commander-model')
    member.agent.model.current = () => ({
      provider: 'deepseek-official',
      model: 'commander-model',
      reasoningEffort: ReasoningEffortId('high'),
    })
    expect(syncTeamMemberModel(member.agent, commander)).toBe(false)
  })
})
