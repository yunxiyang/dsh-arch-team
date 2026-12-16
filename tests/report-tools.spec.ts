import { describe, expect, it } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { Interactions } from '../src/interactions.ts'
import { roleInstructions, type Role } from '../src/roles.ts'
import { installTeamTools } from '../src/tools.ts'

const memberNames = ['探索者', '检索员', '执行者', '审查官', '操作员'] as const

function toolsFor(role: Role): ToolDefinition[] {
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
  installTeamTools(agent, role, {} as Interactions)
  return tools
}

describe('report tool boundaries', () => {
  it('exposes separate architect report tools to the commander', () => {
    const tools = toolsFor('commander')
    const reports = tools.filter(tool => tool.name.startsWith('report_'))
    const names = tools.map(tool => tool.name)

    expect(reports.map(tool => tool.name)).toEqual([
      'report_architect_msg',
      'report_architect_result',
      'report_architect_failure',
    ])
    expect(names).not.toContain('report_commander_msg')
    expect(names).not.toContain('report_commander_result')
    expect(names).not.toContain('report_commander_failure')
    expect(reports.every(tool => tool.description.includes('## 本轮成员分工'))).toBe(true)
    expect(reports.every(tool => tool.description.includes('未参与'))).toBe(true)
    expect(reports.every(tool => tool.description.includes('不复述'))).toBe(true)
    for (const member of memberNames) {
      expect(reports.every(tool => tool.description.includes(member))).toBe(true)
    }
  })

  it('exposes separate commander report tools to specialists', () => {
    for (const role of ['explorer', 'searcher', 'executor', 'reviewer', 'operator'] as const) {
      const tools = toolsFor(role)
      const reports = tools.filter(tool => tool.name.startsWith('report_'))
      const names = tools.map(tool => tool.name)

      expect(reports.map(tool => tool.name)).toEqual([
        'report_commander_msg',
        'report_commander_result',
        'report_commander_failure',
      ])
      expect(names).not.toContain('report_architect_msg')
      expect(names).not.toContain('report_architect_result')
      expect(names).not.toContain('report_architect_failure')
      expect(names).not.toContain('team_handoff')
      expect(names).not.toContain('delegate')
      expect(reports.every(tool => !tool.description.includes('本轮成员分工'))).toBe(true)
    }
  })

  it('exposes member_supplement only to the commander', () => {
    const commander = toolsFor('commander').find(tool => tool.name === 'member_supplement')
    expect(commander?.description).toContain('当前分派')
    expect(commander?.description).toContain('不改变账本')
    for (const role of ['architect', 'explorer', 'searcher', 'executor', 'reviewer', 'operator'] as const) {
      expect(toolsFor(role).map(tool => tool.name)).not.toContain('member_supplement')
    }
  })

  it('keeps role prompts on the same report tool boundaries', () => {
    expect(roleInstructions.architect).toContain('report_architect_result')
    expect(roleInstructions.commander).toContain('report_architect_result')
    expect(roleInstructions.commander).toContain('report_commander_result')
    expect(roleInstructions.commander).toContain('member_supplement')
    expect(roleInstructions.commander).toContain('## 本轮成员分工')
    expect(roleInstructions.explorer).toContain('report_commander_result')
    expect(roleInstructions.explorer).toContain('supplement')
    expect(roleInstructions.executor).toContain('report_commander_failure')
    expect(roleInstructions.executor).toContain('supplement')
    expect(roleInstructions.reviewer).toContain('report_commander_msg')
    expect(roleInstructions.reviewer).toContain('supplement')
    expect(roleInstructions.operator).toContain('report_commander_failure')
    expect(roleInstructions.operator).toContain('supplement')
  })
})
