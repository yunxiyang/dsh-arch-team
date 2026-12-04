import { describe, expect, it } from 'vitest'
import {
  agentNetworkFromSnapshot,
  applyAgentNetworkState,
  type AgentNetworkForest,
} from '../src/client/agent-network/model.ts'
import { sessionStatusOf } from '../src/client/agent-network/status.ts'

function forest(): AgentNetworkForest {
  return {
    activeTask: true,
    waitingUser: false,
    edges: [],
    nodes: [{
      id: 'architect',
      label: 'architect',
      depth: 0,
      family: 0,
      running: false,
      runtimeState: 'idle',
      completed: true,
      current: true,
      tokens: 0,
      percent: null,
      parts: [],
      billed: 0,
      ledgerBalance: 0,
      durationMs: 0,
      steps: 1,
    }],
  }
}

describe('agent network working state', () => {
  it('keeps a running Agent visible while activeTask is false', () => {
    const current = forest()
    current.activeTask = false
    current.nodes[0]!.running = true

    const next = applyAgentNetworkState(current, {
      activeTask: false,
      waitingUser: false,
      entries: [],
      agents: {
        architect: { sessionId: 'architect', role: 'architect', running: true },
      },
    })

    expect(next?.nodes[0]).toMatchObject({ running: true, runtimeState: 'running' })
    expect(sessionStatusOf(false, true)).toBe('working')
  })

  it('does not report working for an idle team activity', () => {
    expect(sessionStatusOf(false, false)).toBe('idle')
    expect(sessionStatusOf(true, false)).toBe('waiting-user')
  })

  it('labels team members with English role ids when live role state is unavailable', () => {
    const snapshot = agentNetworkFromSnapshot({
      byId: {
        architect: {
          running: false,
          updatedAt: 0,
          displayTitle: '主会话',
          projectionValues: { agentPreset: 'arch-team-architect' },
        },
        commander: {
          running: false,
          updatedAt: 0,
          origin: 'subagent',
          parentId: 'architect',
          displayTitle: '指挥官',
          projectionValues: { agentPreset: 'arch-team-commander' },
        },
        searcher: {
          running: false,
          updatedAt: 0,
          origin: 'subagent',
          parentId: 'commander',
          displayTitle: '检索员',
          projectionValues: { agentPreset: 'arch-team-searcher' },
        },
      },
    }, 'architect')

    expect(snapshot?.nodes.map(node => node.label)).toEqual(['architect', 'commander', 'searcher'])
  })
})
