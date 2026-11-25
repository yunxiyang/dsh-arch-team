import type { Agent } from '@deepseek-ai/dsh-agent'
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-shell'
import type { Interactions } from './interactions.ts'
import type { Role } from './roles.ts'
import { deliveryKinds, handoffKinds, specialistRoles } from './state/schema.ts'

const text = { type: 'string' } as const
const json = (value: unknown) => [{ type: 'text' as const, text: JSON.stringify(value) }]
const accepted = { type: 'object', additionalProperties: false, properties: { accepted: { type: 'boolean' } } } as const

export function installTeamTools(agent: Agent, role: Role, interactions: Interactions): () => void {
  const tools: ToolDefinition[] = []

  if (role === 'architect' || role === 'commander') {
    tools.push(defineTool({
      name: 'team_handoff',
      description: role === 'architect'
        ? '把当前任务交给指挥官，或继续与指挥官交接。发起新任务用 kind=work。'
        : '向架构师提问、回复问题、报告交付或说明阻塞。',
      parameters: { kind: { ...text, enum: handoffKinds, required: true }, content: { ...text, required: true } },
      output: { schema: accepted, render: (_args, value) => json(value) },
      execute: (args, exec) => interactions.handoff(exec, args),
    }))
  }

  if (role === 'architect') {
    tools.push(defineTool({
      name: 'team_finish',
      description: '架构师确认当前团队任务结束后调用。',
      parameters: {},
      output: { schema: accepted, render: (_args, value) => json(value) },
      async execute(_args, exec) {
        await interactions.finish(exec)
        return { accepted: true }
      },
    }), defineTool({
      name: 'team_stop',
      description: '用户明确停止当前团队任务时调用。',
      parameters: { reason: { ...text, required: true } },
      output: { schema: { type: 'object', additionalProperties: false, properties: {
        accepted: { type: 'boolean' }, reason: text,
      } }, render: (_args, value) => json(value) },
      execute: ({ reason }, exec) => interactions.stop(exec, reason),
    }))
  }

  if (role === 'commander') {
    tools.push(defineTool({
      name: 'delegate',
      description: '把一片工作分派给一个专业成员。delivery 说明交付类型，work 写清目标、范围、依据和约束。',
      parameters: { target: { ...text, enum: specialistRoles, required: true },
        delivery: { ...text, enum: deliveryKinds, required: true }, work: { ...text, required: true } },
      output: { schema: { type: 'object', additionalProperties: false, properties: { accepted: { type: 'boolean' }, target: text } },
        render: (_args, value) => json(value) },
      execute: (args, exec) => interactions.delegate(exec, args),
    }), defineTool({
      name: 'wait_for',
      description: '结束当前 turn，等待指定成员交回 result 或 failure。',
      parameters: { target: { ...text, enum: specialistRoles, required: true } },
      output: { schema: { type: 'object', additionalProperties: false, properties: { state: { ...text, enum: ['waiting'] } } },
        render: (_args, value) => json(value) },
      execute: (args, exec) => interactions.waitFor(exec, args),
    }), defineTool({
      name: 'member_reply',
      description: '回复指定成员正在等待的问题，答复直接完成该成员的原工具调用。',
      parameters: { target: { ...text, enum: specialistRoles, required: true }, content: { ...text, required: true } },
      output: { schema: accepted, render: (_args, value) => json(value) },
      execute: (args, exec) => interactions.replyToMember(exec, args),
    }))
  }

  if (role === 'explorer' || role === 'executor' || role === 'reviewer') {
    tools.push(defineTool({
      name: 'ask_commander',
      description: '工作中途遇到需要指挥官决定的问题时提问。工具等待指挥官回答，返回后在原工作继续。',
      parameters: { question: { ...text, required: true } },
      output: { schema: { type: 'object', additionalProperties: false, properties: { accepted: { type: 'boolean' }, content: text } },
        render: (_args, value) => json(value) },
      execute: ({ question }, exec) => interactions.askCommander(exec, { question }),
    }), defineTool({
      name: 'report_commander',
      description: '结束本次成员工作时向指挥官汇报。result 是完成交付，failure 是明确无法完成。',
      parameters: { kind: { ...text, enum: ['result', 'failure'], required: true }, content: { ...text, required: true } },
      output: { schema: accepted, render: (_args, value) => json(value) },
      execute: (args, exec) => interactions.reportCommander(exec, args),
    }))
  }

  if (role === 'executor' || role === 'reviewer') {
    tools.push(defineTool({
      name: 'run_checks', description: role === 'executor'
        ? '运行本次代码和单元测试交付的构建检查或单元测试命令。'
        : '运行本次功能测试交付的功能测试命令。',
      parameters: { command: { ...text, required: true } },
      output: { schema: { type: 'object', additionalProperties: false, properties: {
        exitCode: { type: 'integer' }, stdout: text, stderr: text, truncated: { type: 'boolean' },
      } }, render: (_args, value) => json(value) },
      async execute({ command }, exec) {
        const shell = agent.ctx.get('shell')
        const workspaceRoot = agent.session.header.cwd
        if (exec.agent !== agent || !shell?.sandboxMode || !workspaceRoot) {
          throw new HarnessError('Checks require a sandboxed workspace shell', 'ARCH_CHECKS_UNAVAILABLE')
        }
        if (!command.trim()) throw new HarnessError('Check command is empty', 'ARCH_BAD_CALL')
        const process = await shell.execute(shell.resolve({ command, workdir: workspaceRoot, signal: exec.signal,
          sandboxPolicy: { mode: 'read-only', workspaceRoot, sessionId: agent.id } }))
        const result = await process.result()
        if (result.sandbox?.mode !== 'read-only' || result.sandbox.enforcement !== 'full'
          || result.sandbox.runnerFailed || result.sandbox.denied || result.timedOut || result.aborted || result.exitCode === null) {
          throw new HarnessError(`Check did not complete under the read-only workspace policy: ${result.stderr.text}`, 'ARCH_CHECK_FAILED')
        }
        return { exitCode: result.exitCode, stdout: result.stdout.text, stderr: result.stderr.text,
          truncated: result.stdout.truncated || result.stderr.truncated }
      },
    }))
  }

  tools.push(defineTool({
    name: 'team_status', description: '读取当前角色和架构师的当前任务状态。',
    parameters: {},
    output: { schema: { type: 'object', additionalProperties: true, properties: {} }, render: (_args, value) => json(value) },
    execute: (_args, exec) => interactions.status(exec),
  }))

  const disposers = tools.map(tool => agent.ctx.tools.register(tool))
  return () => { for (const dispose of disposers.reverse()) dispose() }
}
