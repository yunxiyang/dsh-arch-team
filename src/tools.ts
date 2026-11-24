import type { Agent } from '@deepseek-ai/dsh-agent'
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-shell'
import type { Interactions } from './interaction.ts'
import type { Role } from './roles.ts'
import { deliveryKinds, handoffKinds, specialistRoles } from './state/schema.ts'

const text = { type: 'string', required: true } as const
const optionalText = { type: 'string' } as const
const receipt = { type: 'object', properties: { workId: text, interactionId: text }, additionalProperties: false } as const
const json = (value: unknown) => [{ type: 'text' as const, text: JSON.stringify(value) }]

export function installTeamTools(agent: Agent, role: Role, interactions: Interactions): () => void {
  const tools: ToolDefinition[] = []
  if (role === 'architect' || role === 'commander') {
    tools.push(defineTool({
      name: 'team_handoff',
      description: role === 'architect'
        ? '与指挥官异步交接。发起新工作用 kind=work，此时不要填 workId，插件会生成并返回一个；后续补充、追问或回复沿用返回的 workId。可补充要求、提问或回复指定问题。'
        : '向架构师异步提问、回复问题、报告交付或说明阻塞。沿用原 workId。',
      parameters: { kind: { ...text, enum: handoffKinds }, content: text, workId: optionalText,
        replyToInteractionId: optionalText, parentInteractionId: optionalText },
      output: { schema: receipt, render: (_args, value) => json(value) },
      execute: (args, exec) => interactions.handoff(exec, args),
    }), defineTool({
      name: 'wait_for',
      description: '等待指定交接、原问题的回复或指定分派的显式结果。登记后结束当前 turn，匹配输入到达时继续。',
      parameters: { workId: text, interactionId: text, until: { ...text, enum: ['handoff', 'reply', 'member_outcome'] } },
      output: { schema: { type: 'object', additionalProperties: false, properties: {
        state: { ...text, enum: ['ready', 'waiting'] }, interactionId: optionalText, listenerId: optionalText,
        outcome: { type: 'object', properties: { kind: text, content: text }, additionalProperties: false },
      } }, render: (_args, value) => json(value) },
      execute: (args, exec) => interactions.wait(exec, args),
    }))
  }
  if (role === 'architect') {
    tools.push(defineTool({
      name: 'team_finish', description: '你判断工作已结束时，关闭该 workId 的推进与等待。',
      parameters: { workId: text },
      output: { schema: { type: 'object', additionalProperties: false, properties: { accepted: { type: 'boolean', required: true }, workId: text } }, render: (_args, value) => json(value) },
      execute: ({ workId }, exec) => interactions.finish(exec, workId),
    }), defineTool({
      name: 'team_stop', description: '当用户明确要求停止、取消或终止团队工作时，立即结束本次工作：写入终止状态、取消相关监听并停止推进。workId 省略时停止当前全部活动工作。返回被停止的 workIds 和 reason，调用后向用户确认已经停止的内容。',
      parameters: { workId: optionalText, reason: text },
      output: { schema: { type: 'object', additionalProperties: false, properties: {
        accepted: { type: 'boolean', required: true }, workIds: { type: 'array', required: true, items: { type: 'string' } }, reason: text,
      } }, render: (_args, value) => json(value) },
      execute: (args, exec) => interactions.stop(exec, args),
    }), defineTool({
      name: 'wait_for_user', description: '在当前会话向用户提出具体问题，登记待答请求，并结束当前 turn。',
      parameters: { question: text, workId: optionalText, parentInteractionId: optionalText },
      output: { schema: { type: 'object', additionalProperties: false, properties: { state: text, requestId: text, question: text } },
        render: (_args, value) => json(value) },
      execute: (args, exec) => interactions.requestUser(exec, args),
    }), defineTool({
      name: 'record_user_reply', description: '当用户明确回答一个待答问题时，把本轮真实用户输入关联到指定 requestId。',
      parameters: { requestId: text, answer: text, userMessageId: optionalText },
      output: { schema: { type: 'object', additionalProperties: false, properties: { state: text, requestId: text } }, render: (_args, value) => json(value) },
      execute: (args, exec) => interactions.recordUserReply(exec, args),
    }))
  } else if (role === 'commander') {
    tools.push(defineTool({
      name: 'delegate', description: '给一个固定专业成员分派一片交付。delivery 写明这次要交的东西：document 是文档交付，code 是代码与单元测试交付，review 是功能测试与审查交付。正文写明目标、范围、依据和约束。',
      parameters: { workId: text, target: { ...text, enum: specialistRoles }, delivery: { ...text, enum: deliveryKinds }, work: text, parentInteractionId: optionalText },
      output: { schema: receipt, render: (_args, value) => json(value) },
      execute: (args, exec) => interactions.delegate(exec, args),
    }), defineTool({
      name: 'member_reply', description: '按独立的问题 interactionId 回复成员。答复返回成员的原工具调用。',
      parameters: { interactionId: text, content: text },
      output: { schema: { type: 'object', additionalProperties: false, properties: { accepted: { type: 'boolean', required: true }, interactionId: text } },
        render: (_args, value) => json(value) },
      execute: (args, exec) => interactions.replyToMember(exec, args),
    }))
  } else {
    tools.push(defineTool({
      name: 'member_report', description: role === 'explorer'
        ? '按原分派 interactionId 向指挥官同步提问，或提交本次文档交付的完成或失败。'
        : role === 'executor'
        ? '按原分派 interactionId 向指挥官同步提问，或提交本次代码与单元测试交付的完成或失败。'
        : '按原分派 interactionId 向指挥官同步提问，或提交本次功能测试与审查交付的完成或失败。',
      parameters: { interactionId: text, kind: { ...text, enum: ['question', 'result', 'failure'] }, content: text },
      output: { schema: { type: 'object', additionalProperties: false, properties: {
        questionInteractionId: optionalText, content: optionalText, accepted: { type: 'boolean' }, reportInteractionId: optionalText,
      } }, render: (_args, value) => json(value) },
      execute: (args, exec) => interactions.report(exec, args),
    }))
  }
  if (role === 'executor' || role === 'reviewer') {
    tools.push(defineTool({
      name: 'run_checks', description: role === 'executor'
        ? '运行本次代码和单元测试交付的构建检查或单元测试命令，返回退出码和输出。命令验证的是你本次交付的代码与单测。'
        : '运行本次功能测试交付的功能测试命令，返回退出码和输出。命令验证的是你本次交付的功能测试与审查结论。',
      parameters: { command: text },
      output: { schema: { type: 'object', additionalProperties: false, properties: {
        exitCode: { type: 'integer', required: true }, stdout: text, stderr: text,
        truncated: { type: 'boolean', required: true },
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
    name: 'team_status', description: '读取本团队当前工作、交互、待答问题与有效等待。',
    parameters: { workId: optionalText },
    output: { schema: { type: 'object', additionalProperties: true, properties: {} }, render: (_args, value) => json(value) },
    execute: ({ workId }, exec) => interactions.status(exec, workId),
  }))
  const disposers = tools.map(tool => agent.ctx.tools.register(tool))
  return () => { for (const dispose of disposers.reverse()) dispose() }
}
