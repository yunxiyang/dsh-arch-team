import { describe, expect, it } from 'vitest'
import {
  agentNetworkFromSnapshot,
  applyAgentNetworkState,
  type AgentNetworkForest,
} from '../src/client/agent-network/model.ts'
import { sessionStatusOf } from '../src/client/agent-network/status.ts'
import { parseArchitectTaskList } from '../src/client/agent-network/task-list.ts'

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

  it('shows the architect task list separately from the network nodes', () => {
    const current = forest()
    const next = applyAgentNetworkState(current, {
      activeTask: true,
      waitingUser: false,
      taskList: 'tasks',
      entries: [],
      agents: {},
    })
    expect(next?.taskList).toBe('tasks')
    expect(next?.nodes).toEqual(current.nodes)
  })

  it('parses task titles, notes, and active state from JSON or field lines', () => {
    expect(parseArchitectTaskList(JSON.stringify([
      { title: '当前任务', note: '正在推进', active: true },
      { title: '后续任务', note: '等当前任务结束', active: false },
    ]))).toEqual([
      { title: '当前任务', note: '正在推进', active: true },
      { title: '后续任务', note: '等当前任务结束', active: false },
    ])
    expect(parseArchitectTaskList('- title: 当前任务\n  note: 正在推进\n  active: true'))
      .toEqual([{ title: '当前任务', note: '正在推进', active: true }])
    expect(parseArchitectTaskList('```json\n[{"title":"当前任务","active":true}]\n```'))
      .toEqual([{ title: '当前任务', active: true }])
    expect(parseArchitectTaskList('free text')).toEqual([])
  })
})
