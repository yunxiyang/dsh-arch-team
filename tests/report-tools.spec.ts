import { describe, expect, it, vi } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { ContextCheckpoint } from '../src/host/context-checkpoint.ts'
import type { Interactions } from '../src/interactions.ts'
import { roleInstructions, type Role } from '../src/roles.ts'
import { installTeamTools } from '../src/tools.ts'

const memberNames = ['探索者', '检索员', '执行者', '审查官', '操作员'] as const

function toolsFor(role: Role, checkpoint?: ContextCheckpoint, interactions?: unknown): ToolDefinition[] {
  const tools: ToolDefinition[] = []
  const agent = {
    ctx: {
      tools: {
        register(tool: ToolDefinition) {
          tools.push(tool)
          return () => undefined
        },
      },
    },
  } as unknown as Agent
  installTeamTools(agent, role, (interactions ?? {}) as Interactions, checkpoint)
  return tools
}

describe('team report and notification tool boundaries', () => {
  it('exposes notify and final report tools to the commander', () => {
    const tools = toolsFor('commander')
    const names = tools.map(tool => tool.name)

    expect(names).toContain('notify_architect')
    const notify = tools.find(tool => tool.name === 'notify_architect')!
    expect(notify.description).toContain('阶段汇报')
    expect(notify.parameters.properties).toHaveProperty('goal')
    expect(notify.parameters.properties).toHaveProperty('status')
    expect(names).toContain('correct_member')
    expect(tools.filter(tool => tool.name.startsWith('report_')).map(tool => tool.name)).toEqual([
      'report_architect_result',
      'report_architect_failure',
    ])
    expect(names).not.toContain('report_architect_msg')
    expect(names).not.toContain('member_supplement')
    expect(names).not.toContain('report_commander_msg')
    const reports = tools.filter(tool => tool.name.startsWith('report_'))
    expect(reports.every(tool => tool.description.includes('## 本轮成员分工'))).toBe(true)
    expect(reports.every(tool => tool.description.includes('未参与'))).toBe(true)
    expect(reports.every(tool => tool.description.includes('不复述'))).toBe(true)
    for (const member of memberNames) {
      expect(reports.every(tool => tool.description.includes(member))).toBe(true)
    }
  })

  it('exposes notify_commander and result/failure to every specialist', () => {
    for (const role of ['explorer', 'searcher', 'executor', 'reviewer', 'operator'] as const) {
      const tools = toolsFor(role)
      const names = tools.map(tool => tool.name)

      expect(names).toContain('notify_commander')
      expect(tools.filter(tool => tool.name.startsWith('report_')).map(tool => tool.name)).toEqual([
        'report_commander_result',
        'report_commander_failure',
      ])
      expect(names).not.toContain('report_commander_msg')
      expect(names).not.toContain('report_architect_msg')
      expect(names).not.toContain('report_architect_result')
      expect(names).not.toContain('report_architect_failure')
      expect(names).not.toContain('team_handoff')
      expect(names).not.toContain('delegate')
    }
  })

  it('gives correction tools only to their sender roles', () => {
    const architect = toolsFor('architect').map(tool => tool.name)
    const commander = toolsFor('commander').map(tool => tool.name)
    expect(architect).toContain('correct_commander')
    expect(architect).not.toContain('correct_member')
    expect(architect).not.toContain('notify_architect')
    expect(commander).toContain('correct_member')
    expect(commander).not.toContain('correct_commander')
    for (const role of ['explorer', 'searcher', 'executor', 'reviewer', 'operator'] as const) {
      const names = toolsFor(role).map(tool => tool.name)
      expect(names).not.toContain('correct_member')
      expect(names).not.toContain('correct_commander')
    }
  })

  it('keeps role prompts on the same notification and report boundaries', () => {
    expect(roleInstructions.architect).toContain('correct_commander')
    expect(roleInstructions.architect).toContain('notify_architect')
    expect(roleInstructions.architect).toContain('最近一次 notify_architect 工具结果')
    expect(roleInstructions.architect).toContain('report_architect_result')
    expect(roleInstructions.architect).not.toContain('report_architect_msg')
    expect(roleInstructions.commander).toContain('notify_architect')
    expect(roleInstructions.commander).toContain('最近一次 notify_architect 工具结果')
    expect(roleInstructions.commander).toContain('correct_member')
    expect(roleInstructions.commander).toContain('notify_commander')
    expect(roleInstructions.commander).toContain('最近一次 notify_commander 工具结果')
    expect(roleInstructions.commander).toContain('report_architect_result')
    expect(roleInstructions.commander).toContain('report_commander_result')
    expect(roleInstructions.commander).toContain('## 本轮成员分工')
    expect(roleInstructions.commander).not.toContain('member_supplement')
    expect(roleInstructions.commander).not.toContain('report_architect_msg')
    expect(roleInstructions.commander).not.toContain('report_commander_msg')
    for (const [role, text] of [
      ['explorer', roleInstructions.explorer],
      ['searcher', roleInstructions.searcher],
      ['executor', roleInstructions.executor],
      ['reviewer', roleInstructions.reviewer],
      ['operator', roleInstructions.operator],
    ] as const) {
      expect(text).toContain('notify_commander')
      expect(text).toContain('最近一次 notify_commander 工具结果')
      expect(text).toContain('report_commander_result')
      expect(text).not.toContain('report_commander_msg')
      expect(text).not.toContain('supplement')
      expect(text).not.toContain('report_architect_msg')
      if (role === 'executor') expect(text).toContain('report_commander_failure')
    }
  })

  it('replays and consumes interrupted calls from notify_commander after success', async () => {
    const tools: ToolDefinition[] = []
    const agent = {
      ctx: {
        tools: {
          register(tool: ToolDefinition) {
            tools.push(tool)
            return () => undefined
          },
        },
      },
    } as unknown as Agent
    const takeInterrupted = vi.fn(() => [{ name: 'bash', arguments: { command: 'pwd' } }])
    const replay = vi.fn(async () => ({
      outcomes: [{
        name: 'bash',
        arguments: '{"command":"pwd"}',
        isError: false,
        content: [{ type: 'text' as const, text: '/tmp' }],
      }],
      concluded: false,
      additionalContexts: [],
    }))
    const notifyCommander = vi.fn(async () => undefined)
    const checkpoint = { takeInterrupted, replay } as unknown as ContextCheckpoint
    installTeamTools(
      agent,
      'executor',
      { notifyCommander } as unknown as Interactions,
      checkpoint,
    )
    const tool = tools.find(candidate => candidate.name === 'notify_commander')!
    const args = { goal: '确认目录', status: '已准备执行 pwd' }
    const value = await tool.execute(args, {
      agent,
      signal: new AbortController().signal,
    } as never)

    expect(notifyCommander).toHaveBeenCalledWith(expect.anything(), args)
    expect(takeInterrupted).toHaveBeenCalledWith(agent)
    expect(replay).toHaveBeenCalledWith(agent, [{ name: 'bash', arguments: { command: 'pwd' } }], expect.any(AbortSignal))
    expect(value).toEqual({
      replayed: [{
        name: 'bash',
        arguments: '{"command":"pwd"}',
        isError: false,
        content: [{ type: 'text', text: '/tmp' }],
      }],
    })
    expect(tool.output.render(args, value as never)).toEqual([{
      type: 'text',
      text: '已通知。\n已自动执行被拦截的工具调用：\n1. bash({"command":"pwd"}) → 成功\n/tmp',
    }])
  })

  it('renders replayed failures with their real error text', async () => {
    const tools: ToolDefinition[] = []
    const agent = { ctx: { tools: { register(tool: ToolDefinition) { tools.push(tool); return () => undefined } } } } as unknown as Agent
    const checkpoint = {
      takeInterrupted: () => [{ name: 'failing', arguments: {} }],
      replay: async () => ({
        outcomes: [{
          name: 'failing', arguments: '{}', isError: true,
          content: [{ type: 'text' as const, text: 'Error: boom' }], error: 'boom',
        }],
        concluded: false, additionalContexts: [],
      }),
    } as unknown as ContextCheckpoint
    installTeamTools(agent, 'executor', { notifyCommander: vi.fn(async () => undefined) } as unknown as Interactions, checkpoint)
    const tool = tools.find(candidate => candidate.name === 'notify_commander')!
    const value = await tool.execute({ goal: 'g', status: 's' }, { agent, signal: new AbortController().signal } as never) as { replayed: { isError: boolean; error?: string }[] }
    expect(value.replayed[0]).toMatchObject({ name: 'failing', isError: true, error: 'boom' })
    expect(tool.output.render({}, value as never)).toEqual([{
      type: 'text',
      text: '已通知。\n已自动执行被拦截的工具调用：\n1. failing({}) → 失败\nError: boom',
    }])
  })

  it('replays and consumes interrupted calls from notify_architect after success', async () => {
    const tools: ToolDefinition[] = []
    const agent = {
      ctx: {
        tools: {
          register(tool: ToolDefinition) {
            tools.push(tool)
            return () => undefined
          },
        },
      },
    } as unknown as Agent
    const takeInterrupted = vi.fn(() => [{ name: 'delegate', arguments: { target: 'executor', delivery: 'code', work: 'x' } }])
    const replay = vi.fn(async () => ({
      outcomes: [{
        name: 'delegate',
        arguments: '{"target":"executor","delivery":"code","work":"x"}',
        isError: false,
        content: [{ type: 'text' as const, text: '{"accepted":true}' }],
      }],
      concluded: false,
      additionalContexts: [],
    }))
    const notifyArchitect = vi.fn(async () => undefined)
    const checkpoint = { takeInterrupted, replay } as unknown as ContextCheckpoint
    installTeamTools(
      agent,
      'commander',
      { notifyArchitect } as unknown as Interactions,
      checkpoint,
    )
    const tool = tools.find(candidate => candidate.name === 'notify_architect')!
    const args = { goal: '确认实现', status: '已看到入口' }
    const value = await tool.execute(args, {
      agent,
      signal: new AbortController().signal,
    } as never)

    expect(notifyArchitect).toHaveBeenCalledWith(expect.anything(), args)
    expect(takeInterrupted).toHaveBeenCalledWith(agent)
    expect(replay).toHaveBeenCalledWith(agent, [{ name: 'delegate', arguments: { target: 'executor', delivery: 'code', work: 'x' } }], expect.any(AbortSignal))
    expect(value).toEqual({
      replayed: [{
        name: 'delegate',
        arguments: '{"target":"executor","delivery":"code","work":"x"}',
        isError: false,
        content: [{ type: 'text', text: '{"accepted":true}' }],
      }],
    })
  })

  it('returns only notification status when no tool call is interrupted', async () => {
    const agent = {
      ctx: {
        tools: { register: () => () => undefined },
      },
    } as unknown as Agent
    const checkpoint = {
      takeInterrupted: () => [],
      replay: vi.fn(),
    } as unknown as ContextCheckpoint

    for (const [role, name, method] of [
      ['executor', 'notify_commander', 'notifyCommander'],
      ['commander', 'notify_architect', 'notifyArchitect'],
    ] as const) {
      const notify = vi.fn(async () => undefined)
      const tools = toolsFor(role, checkpoint, { [method]: notify })
      const tool = tools.find(candidate => candidate.name === name)!
      const args = { goal: '检查结果', status: '已读取文件' }
      const value = await tool.execute(args, {
        agent,
        signal: new AbortController().signal,
      } as never)
      expect(notify).toHaveBeenCalledWith(expect.anything(), args)
      expect(value).toEqual({ replayed: [] })
      expect(tool.output.render(args, value as never)).toEqual([{ type: 'text', text: '已通知。' }])
    }
  })
})
