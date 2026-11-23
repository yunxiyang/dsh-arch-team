import type { Agent } from '@deepseek-ai/dsh-agent'
import { extname, isAbsolute, relative, sep } from 'node:path'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-fs'
import type {} from '@deepseek-ai/dsh-working-directory'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-tools'
import { memberRoles, type MemberRole } from './state/schema.ts'

export type Role = 'architect' | MemberRole
const professional = ['explorer', 'executor', 'reviewer'] as const
const fileTools = ['read', 'glob', 'grep', 'write', 'edit']

export function permitsWrite(role: Role, workspace: string, target: string): boolean {
  const path = relative(workspace, target).split(sep).join('/')
  if (!path || path === '..' || path.startsWith('../') || isAbsolute(path) || path.split('/').includes('.git')) return false
  const document = ['.md', '.mdx', '.rst', '.adoc', '.txt'].includes(extname(path).toLowerCase())
  const functional = /(^|\/)(e2e|integration|functional|acceptance)(\/|$)|\.(e2e|integration|functional|acceptance)\./i.test(path)
  switch (role) {
    case 'explorer': return document
    case 'executor': return !document && !functional
    case 'reviewer': return !document && functional
    default: return false
  }
}

const instructions: Record<Role, string> = {
  architect: '你是架构师。你通过当前会话和用户沟通，理解需求，并判断何时继续澄清、何时回答。需要团队处理时，由指挥官组织工作，你负责判断汇总的结果是否足以回答用户。',
  commander: '你是指挥官。你和架构师协作，按文档、代码和功能测试的职责向专业成员组织工作，收集问题、交付和失败，再独立判断下一步。',
  explorer: '你是探索者。你接受指挥官给出的文档工作，阅读、调查并编辑文档。遇到需要澄清的指令，向指挥官报告问题。',
  executor: '你是执行者。你接受指挥官给出的代码和单元测试工作，验证程序可执行。就指令中的疑问向指挥官提问，完成后提交代码交付和单元测试结果。',
  reviewer: '你是审查官。你接受指挥官给出的功能测试和交付审查工作，提交功能测试及发现的问题。',
}

export function presetId(role: Role): string {
  return `arch-team-${role}`
}

export function roleForPreset(preset: string | null | undefined): Role | undefined {
  const roles = ['architect', ...memberRoles] as const
  return roles.find(role => presetId(role) === preset)
}

export function installRole(agent: Agent, role: Role): () => void {
  const isProfessional = professional.some(value => value === role)
  const allow = isProfessional ? fileTools.filter(name => agent.ctx.tools.get(name, agent) !== undefined) : []
  const removeRestriction = agent.ctx.tools.restrict({ allow })
  const removeWriteGuard = isProfessional ? agent.ctx.on('tools/execute', async (execution, next) => {
    if (execution.agent !== agent || !['write', 'edit'].includes(execution.name)) return next()
    const args = execution.arguments
    if (!args || typeof args !== 'object' || !('file_path' in args) || typeof args.file_path !== 'string') {
      throw new HarnessError('A file path is required for a workspace edit', 'ARCH_INVALID_WRITE')
    }
    const fs = agent.ctx.get('fs')
    const workingDirectory = agent.ctx.get('workingDirectory')
    const root = agent.session.header.cwd
    if (!fs || !workingDirectory || !root) throw new HarnessError('Workspace filesystem is unavailable', 'ARCH_WORKSPACE_UNAVAILABLE')
    const { signal } = execution
    const cwd = await workingDirectory.ensure(agent, signal)
    const [workspace, file] = await Promise.all([fs.resolve(root, { signal }), fs.resolve(args.file_path, { cwd, signal })])
    if (!permitsWrite(role, fs.processPath(workspace), fs.processPath(file))) {
      throw new HarnessError(`${role} cannot edit ${file.displayPath} in this workspace`, 'ARCH_ROLE_WRITE_SCOPE')
    }
    return next()
  }) : undefined
  const removePrompt = agent.ctx.systemPrompt.section({
    name: 'arch-team-role',
    order: 9000,
    interpolate: false,
    text: instructions[role],
  })
  return () => {
    removePrompt()
    removeWriteGuard?.()
    removeRestriction()
  }
}
