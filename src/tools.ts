import type { Agent } from '@deepseek-ai/dsh-agent'
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-shell'
import type { Interactions } from './interactions.ts'
import type { Role } from './roles.ts'
import { architectHandoffKinds, commanderHandoffKinds, deliveryKinds, specialistRoles } from './state/schema.ts'

const text = { type: 'string' } as const
const json = (value: unknown) => [{ type: 'text' as const, text: JSON.stringify(value) }]
const accepted = { type: 'object', additionalProperties: false, properties: { accepted: { type: 'boolean' } } } as const

export function installTeamTools(agent: Agent, role: Role, interactions: Interactions): () => void {
  const tools: ToolDefinition[] = []

  if (role === 'architect' || role === 'commander') {
    tools.push(defineTool({
      name: 'team_handoff',
      description: role === 'architect'
        ? '向指挥官发起工作、补充、提问或回复。你与指挥官运行在不同执行环境，content 是跨 Agent 交付的唯一载体；需要提交正文时把完整信息放在 content，文件路径不能替代正文。work 只在没有开放 work 时发起；supplement 只在当前 work 开放时追加要求；ask 发起问题；reply 回答开放问题，当前没有开放 question 时用于回应并结清当前 work。'
        : '向架构师提问、回复、交付或说明阻塞。你与架构师运行在不同执行环境，content 是跨 Agent 交付的唯一载体，架构师无法读取成员文件或运行现场。交付正文放进 content；ask 发起问题，reply 回答开放问题，report 或 blocked 终结当前工作。',
      parameters: { kind: { ...text, enum: role === 'architect' ? architectHandoffKinds : commanderHandoffKinds, required: true },
        content: { ...text, required: true } },
      output: { schema: accepted, render: (_args, value) => json(value) },
      execute: (args, exec) => interactions.handoff(exec, args),
    }))
  }

  if (role === 'architect') {
    tools.push(defineTool({
      name: 'team_finish',
      description: '当前团队任务已经正常完成，且所有团队交互都已结清时调用。它不是停止或取消任务的工具。',
      parameters: {},
      output: { schema: accepted, render: (_args, value) => json(value) },
      async execute(_args, exec) {
        await interactions.finish(exec)
        return { accepted: true }
      },
    }), defineTool({
      name: 'waiting_user',
      description: '登记正在等待真实用户输入，并立即结束当前 turn。等待期间指挥官消息可以继续到达，但不会解除等待或启动架构师 turn；只有真实用户输入到达后才恢复。',
      parameters: {},
      output: { schema: accepted, render: (_args, value) => json(value) },
      async execute(_args, exec) {
        await interactions.waitingUser(exec)
        exec.concludeTurn()
        return { accepted: true }
      },
    }), defineTool({
      name: 'team_stop',
      description: '用户要求终止当前团队任务，或任务需要中途停止时调用。它会停止团队 Agent、结清当前团队的 work、question、task 交互，并停止后续巡检；用户通道不受影响。',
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
      description: '把一片工作分派给一个专业成员。document 表示文档工作并交给 explorer，code 交给 executor，review 交给 reviewer，operations 交给 operator；混合交付拆成多次分派。work 写清目标、范围、依据和约束。成员可以读写或操作自己环境里的文件，但成员结果必须通过 report_msg / report_close 的消息正文交回；文件路径不能替代信息。目标成员没有开放 task、没有等待中的 question 时才分派。',
      parameters: { target: { ...text, enum: specialistRoles, required: true },
        delivery: { ...text, enum: deliveryKinds, required: true }, work: { ...text, required: true } },
      output: { schema: { type: 'object', additionalProperties: false, properties: { accepted: { type: 'boolean' }, target: text } },
        render: (_args, value) => json(value) },
      execute: (args, exec) => interactions.delegate(exec, args),
    }), defineTool({
      name: 'member_reply',
      description: '回复指定成员正在等待的问题，答复直接完成该成员的原工具调用。',
      parameters: { target: { ...text, enum: specialistRoles, required: true }, content: { ...text, required: true } },
      output: { schema: accepted, render: (_args, value) => json(value) },
      execute: (args, exec) => interactions.replyToMember(exec, args),
    }), defineTool({
      name: 'member_stop',
      description: '停止一个正在执行的直属成员，并结束这次分派。它会取消成员当前 loop、取消等待中的问题并结清该成员的 task/question；其他成员和架构师的 work 不受影响。',
      parameters: {
        target: { ...text, enum: specialistRoles, required: true },
        reason: { ...text, required: true },
      },
      output: {
        schema: { type: 'object', additionalProperties: false, properties: {
          accepted: { type: 'boolean' }, target: text, reason: text, stoppedAtSeq: { type: 'integer' },
        } },
        render: (_args, value) => json(value),
      },
      execute: (args, exec) => interactions.stopMember(exec, args),
    }))
  }

  if (role !== 'architect' && role !== 'commander') {
    tools.push(defineTool({
      name: 'ask_commander',
      description: '工作中途遇到需要指挥官决定的问题时发起同步提问，问题正文放在 content，工具等待 member_reply 后返回，原工作继续。进度和中间信息使用 report_msg 的 content 发送。',
      parameters: { question: { ...text, required: true } },
      output: { schema: { type: 'object', additionalProperties: false, properties: { accepted: { type: 'boolean' }, content: text } },
        render: (_args, value) => json(value) },
      execute: ({ question }, exec) => interactions.askCommander(exec, { question }),
    }), defineTool({
      name: 'report_msg',
      description: '向指挥官发送一条独立的部分信息。你与指挥官运行在不同执行环境，content 是指挥官唯一能收到的信息；发送后继续当前工作，需要结束本次工作时使用 report_close。',
      parameters: { content: { ...text, required: true } },
      output: { schema: accepted, render: (_args, value) => json(value) },
      execute: (args, exec) => interactions.reportMessage(exec, args),
    }), defineTool({
      name: 'report_close',
      description: '结束本次成员工作并交回最终信息。每次分派只调用一次；result 表示完成，failure 表示无法完成。你与指挥官运行在不同执行环境，最终结论、修改结果、证据和收口信息必须放在 content；文件路径不能替代正文。收到与角色职责不符的任务、混合交付或无法继续的任务时，用 failure 退回并说明原因和正确的承接角色。',
      parameters: { kind: { ...text, enum: ['result', 'failure'], required: true }, content: { ...text, required: true } },
      output: { schema: accepted, render: (_args, value) => json(value) },
      execute: (args, exec) => interactions.reportClose(exec, args),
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
    name: 'team_status',
    description: '读取当前角色和团队账本。activeTask 表示团队活动期，waitingUser 表示架构师已登记等待用户输入。entries 按 node、peer、channel 展示余额：+1 表示 node 收到交互、待处理或待回应；-1 表示 node 已发出交互、等待 peer；0 表示已结清。total 是全团队总和，账本完整时恒为 0。channel 中 work 是架构师与指挥官的工作交接，question 是提问与答复，task 是委派与终结交付，user 是用户与架构师对话。',
    parameters: {},
    output: { schema: { type: 'object', additionalProperties: true, properties: {} }, render: (_args, value) => json(value) },
    execute: (_args, exec) => interactions.status(exec),
  }))

  const disposers = tools.map(tool => agent.ctx.tools.register(tool))
  return () => { for (const dispose of disposers.reverse()) dispose() }
}
