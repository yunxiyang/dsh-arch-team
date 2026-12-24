import type { Agent } from '@deepseek-ai/dsh-agent'
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-shell'
import type { Interactions } from './interactions.ts'
import type { ContextCheckpoint } from './host/context-checkpoint.ts'
import type { Role } from './roles.ts'
import { deliveryKinds, specialistRoles } from './state/schema.ts'

const text = { type: 'string' } as const
const json = (value: unknown) => [{ type: 'text' as const, text: JSON.stringify(value) }]
const accepted = { type: 'object', additionalProperties: false, properties: { accepted: { type: 'boolean' } } } as const
const replayedResult = {
  type: 'object',
  additionalProperties: false,
  properties: {
    name: { ...text, required: true },
    arguments: { ...text, required: true },
    isError: { type: 'boolean', required: true },
    content: {
      type: 'array',
      required: true,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          type: { type: 'string', const: 'text', required: true },
          text: { ...text, required: true },
        },
      },
    },
    error: text,
  },
} as const
const notifyOutput = {
  type: 'object',
  additionalProperties: false,
  properties: {
    replayed: {
      type: 'array',
      required: true,
      items: replayedResult,
    },
  },
} as const
type ReplayOutcomeView = {
  readonly name: string
  readonly arguments: string
  readonly isError: boolean
  readonly content: readonly { readonly type: 'text'; readonly text: string }[]
  readonly error?: string
}
function notifyRender(_args: unknown, value: {
  replayed: readonly ReplayOutcomeView[]
}) {
  if (value.replayed.length === 0) {
    return [{ type: 'text' as const, text: '已通知。' }]
  }
  const lines = ['已通知。', '已自动执行被拦截的工具调用：']
  value.replayed.forEach((call, index) => {
    lines.push(`${index + 1}. ${call.name}(${call.arguments}) → ${call.isError ? '失败' : '成功'}`)
    const resultText = call.content.map(block => block.text).join('')
    if (resultText.length > 0) lines.push(resultText)
    else if (call.error !== undefined) lines.push(call.error)
  })
  return [{ type: 'text' as const, text: lines.join('\n') }]
}
const terminalOutput = {
  type: 'object',
  additionalProperties: false,
  properties: {
    accepted: { type: 'boolean' },
    display: { type: 'string' },
  },
} as const
const terminalRender = (_args: unknown, value: { display: string }) => [
  { type: 'text' as const, text: value.display || '已结束当前 turn。' },
]
const taskListOutput = {
  type: 'object',
  additionalProperties: false,
  properties: { content: text },
} as const
const taskListRender = (_args: unknown, value: { content: string }) => [
  { type: 'text' as const, text: value.content || '任务列表为空。' },
]
const architectReportGuide = 'content 由交付正文和“## 本轮成员分工”组成。交付正文只写一次事实、结论、证据和问题；“本轮成员分工”逐行列出探索者、检索员、执行者、审查官、操作员，每行一句话，只写本轮承接内容和结果状态，未参与写“未参与”。分派与职责不匹配时，在对应成员行写清下一次正确承接的角色；已经交回的有效结果继续使用，只修正后续分派。成员分工不复述正文、命令、证据或成员报告。'

function interruptibleOutput() {
  return {
    schema: notifyOutput,
    render: notifyRender,
  }
}

export function installTeamTools(
  agent: Agent,
  role: Role,
  interactions: Interactions,
  checkpoint?: ContextCheckpoint,
): () => void {
  const tools: ToolDefinition[] = []

  async function replayAfterNotify(exec: Parameters<ToolDefinition['execute']>[1]) {
    const calls = checkpoint?.takeInterrupted(exec.agent) ?? []
    if (calls.length === 0 || checkpoint === undefined) return { replayed: [] }
    const replay = await checkpoint.replay(exec.agent!, calls, exec.signal)
    if (replay.concluded) exec.concludeTurn()
    for (const context of replay.additionalContexts) exec.deferContext(context)
    return { replayed: replay.outcomes.map(call => ({
      name: call.name,
      arguments: call.arguments,
      isError: call.isError,
      content: [...call.content],
      ...call.error === undefined ? {} : { error: call.error },
    })) }
  }

  if (role === 'commander') {
    tools.push(defineTool({
      name: 'ask_architect',
      description: '向架构师提出一个需要它回答的问题（async_question 消息问答）。发送并记入账本后立即返回，不结束当前 turn，也不挂起工具调用；之后架构师用 reply_commander 回答。需要架构师判断或补充信息时使用；中间报告和最终交付使用 notify_architect / report_architect_*，不要用本工具代替。content 是问题正文，完整写清问题、背景和已知信息。',
      parameters: { content: { ...text, required: true } },
      output: { schema: accepted, render: (_args, value) => json(value) },
      async execute(args, exec) {
        await interactions.askArchitect(exec, args)
        return { accepted: true as const }
      },
    }), defineTool({
      name: 'reply_architect',
      description: '回答架构师当前等待的问题（结清架构师用 ask_commander 发来的 async_question）。content 是完整答复；调用成功后账本中这笔 async_question 关闭。不要用它回复架构师对你提问的 reply_commander，也不要把它当作自己的提问工具。',
      parameters: { content: { ...text, required: true } },
      output: { schema: accepted, render: (_args, value) => json(value) },
      async execute(args, exec) {
        await interactions.replyArchitect(exec, args)
        return { accepted: true as const }
      },
    }), defineTool({
      name: 'notify_architect',
      description: '向架构师发送阶段汇报，不结束当前 work，不改变任务清单或账本。goal 写这段时间原本要完成什么，status 写实际完成了什么、还剩什么和有哪些限制。通知不要求包含“本轮成员分工”。',
      parameters: {
        goal: { ...text, required: true, description: '自最近一次 notify_architect 工具结果之后，这段时间原本要完成什么。' },
        status: { ...text, required: true, description: '这段时间实际完成了什么、还剩什么和有哪些限制。' },
      },
      output: interruptibleOutput(),
      async execute(args, exec) {
        await interactions.notifyArchitect(exec, args)
        return replayAfterNotify(exec)
      },
    }), defineTool({
      name: 'report_architect_result',
      description: `向架构师提交最终结果并结清当前 work。每次 work 调用一次；调用前所有成员 task 必须已经通过成员 report_commander_result 或 report_commander_failure 结清。${architectReportGuide}`,
      parameters: { content: { ...text, required: true } },
      output: { schema: accepted, render: (_args, value) => json(value) },
      async execute(args, exec) {
        await interactions.reportArchitectResult(exec, args)
        return { accepted: true as const }
      },
    }), defineTool({
      name: 'report_architect_failure',
      description: `向架构师提交无法继续的最终结论并结清当前 work。每次 work 调用一次；调用前所有成员 task 必须已经通过成员 report_commander_result 或 report_commander_failure 结清。${architectReportGuide}`,
      parameters: { content: { ...text, required: true } },
      output: { schema: accepted, render: (_args, value) => json(value) },
      async execute(args, exec) {
        await interactions.reportArchitectFailure(exec, args)
        return { accepted: true as const }
      },
    }))
  }

  if (role === 'architect') {
    tools.push(defineTool({
      name: 'read_task_list',
      description: '读取架构师当前维护的任务清单。清单只包含尚未完成或放弃的任务，内容是自然语言文本。',
      parameters: {},
      output: { schema: taskListOutput, render: taskListRender },
      execute: (_args, exec) => interactions.readTaskList(exec),
    }), defineTool({
      name: 'update_task_list',
      description: '用 content 整体替换当前任务清单。每项写 title、note、active；只保留当前还需要推进的任务，完成或放弃的立即删除。active: true 最多一个。',
      parameters: { content: { ...text, required: true } },
      output: { schema: taskListOutput, render: taskListRender },
      execute: ({ content }, exec) => interactions.updateTaskList(exec, { content }),
    }), defineTool({
      name: 'correct_commander',
      description: '向当前正在执行的指挥官发送方向纠正。纠正会直接插入指挥官的下一步，并原样追加到当前开放 work 的纠正记录（不改变余额、不结清 work），不结束架构师当前 turn；只在团队工作活动期使用。content 写清指挥官当前哪里偏离了目标以及应该修正到的方向。',
      parameters: { content: { ...text, required: true } },
      output: { schema: accepted, render: (_args, value) => json(value) },
      async execute(args, exec) {
        await interactions.correctCommander(exec, args)
        return { accepted: true as const }
      },
    }), defineTool({
      name: 'reply_user',
      description: '回复用户并结束当前 turn。content 是用户会看到的正文。用于本轮不需要继续等待团队或用户输入的情况。',
      parameters: { content: { ...text, required: true } },
      output: { schema: terminalOutput, render: terminalRender },
      execute: ({ content }, exec) => interactions.architectTool(exec, { kind: 'reply_user', content }, content),
    }), defineTool({
      name: 'waiting_user',
      description: '向用户提出需要回答的问题，登记等待真实用户输入，并结束当前 turn。display 是用户会看到的提问；省略时使用 question 正文。等待期间指挥官消息会保留，只有真实用户输入会恢复架构师。',
      parameters: { question: { ...text, required: true }, display: text },
      output: { schema: terminalOutput, render: terminalRender },
      execute: ({ question, display }, exec) =>
        interactions.architectTool(exec, { kind: 'waiting_user', question }, display ?? question),
    }), defineTool({
      name: 'wait_team',
      description: '本轮已经处理完现有团队消息，接下来等待团队继续执行或回报。调用后结束当前 turn；display 用于本轮需要展示给用户的简短说明。',
      parameters: { display: text },
      output: { schema: terminalOutput, render: terminalRender },
      execute: ({ display }, exec) => interactions.architectTool(exec, { kind: 'wait_team' }, display),
    }), defineTool({
      name: 'start_work',
      description: '把一片新的团队工作交给指挥官并结束当前 turn。任务清单必须恰有一个 active: true。content 是指挥官收到的完整工作说明；display 是需要展示给用户的说明。',
      parameters: { content: { ...text, required: true }, display: text },
      output: { schema: terminalOutput, render: terminalRender },
      execute: ({ content, display }, exec) =>
        interactions.architectTool(exec, { kind: 'start_work', content }, display),
    }), defineTool({
      name: 'ask_commander',
      description: '向指挥官提出一个需要它回答的问题并结束当前 turn。content 是问题正文；display 是需要展示给用户的说明。',
      parameters: { content: { ...text, required: true }, display: text },
      output: { schema: terminalOutput, render: terminalRender },
      execute: ({ content, display }, exec) =>
        interactions.architectTool(exec, { kind: 'ask_commander', content }, display),
    }), defineTool({
      name: 'reply_commander',
      description: '回答指挥官当前等待的问题（结清指挥官用 ask_architect 发来的 async_question）并结束当前 turn。content 是完整答复；display 是需要展示给用户的说明。',
      parameters: { content: { ...text, required: true }, display: text },
      output: { schema: terminalOutput, render: terminalRender },
      execute: ({ content, display }, exec) =>
        interactions.architectTool(exec, { kind: 'reply_commander', content }, display),
    }), defineTool({
      name: 'team_finish',
      description: '团队交互已经全部结清、当前团队任务正常完成时调用，并结束当前 turn。display 是给用户的完成说明。',
      parameters: { display: text },
      output: { schema: terminalOutput, render: terminalRender },
      execute: ({ display }, exec) => interactions.architectTool(exec, { kind: 'team_finish' }, display),
    }), defineTool({
      name: 'team_stop',
      description: '用户要求终止当前团队任务，或任务需要中途停止时调用。它会停止团队、结清团队交互并结束当前 turn。reason 记录停止原因；display 是给用户的停止说明。',
      parameters: { reason: { ...text, required: true }, display: text },
      output: { schema: terminalOutput, render: terminalRender },
      execute: ({ reason, display }, exec) =>
        interactions.architectTool(exec, { kind: 'team_stop', reason }, display),
    }))
  }

  if (role === 'commander') {
    tools.push(defineTool({
      name: 'delegate',
      description: '把一片工作分派给一个专业成员。document 表示文档工作并交给 explorer，research 表示基于给定 URL 分析网页资料并交给 searcher，code 交给 executor，review 表示任务实现审查及约定的本地 Git 提交并交给 reviewer，operations 交给 operator；混合交付拆成多次分派。research 的 work 必须列出完整公开 URL、待回答问题、分析范围和期望结论，searcher 不负责搜索或发现来源。review 的 work 需写清任务要求；审查通常只做任务实现审查，不重复执行单元测试，团队不做实机功能测试/验收，简单修改除非你明确要求否则不提交。work 写清目标、范围、依据和约束。成员结果必须通过 report_commander_result 或 report_commander_failure 的消息正文交回；文件路径不能替代信息；阶段通知使用 notify_commander。目标成员没有开放 task、没有等待中的 blocking_question 时才分派。',
      parameters: { target: { ...text, enum: specialistRoles, required: true },
        delivery: { ...text, enum: deliveryKinds, required: true }, work: { ...text, required: true } },
      output: { schema: { type: 'object', additionalProperties: false, properties: { accepted: { type: 'boolean' }, target: text } },
        render: (_args, value) => json(value) },
      execute: (args, exec) => interactions.delegate(exec, args),
    }), defineTool({
      name: 'correct_member',
      description: '向当前正在执行分派的直属专业成员发送方向纠正。纠正会直接插入该成员的下一步，并原样追加到当前开放 task 的纠正记录（不改变余额、不结清 task）。只有该成员当前存在开放 task 且团队工作处于活动期时才能纠正；content 写清成员当前哪里偏离了目标以及应该修正到的方向。',
      parameters: { target: { ...text, enum: specialistRoles, required: true },
        content: { ...text, required: true } },
      output: { schema: accepted, render: (_args, value) => json(value) },
      execute: async (args, exec) => {
        await interactions.correctMember(exec, args)
        return { accepted: true as const }
      },
    }), defineTool({
      name: 'member_reply',
      description: '回复指定成员正在等待的 blocking_question（成员 ask_commander 的阻塞提问）；答复直接完成该成员的原工具调用并结清账本。',
      parameters: { target: { ...text, enum: specialistRoles, required: true }, content: { ...text, required: true } },
      output: { schema: accepted, render: (_args, value) => json(value) },
      execute: (args, exec) => interactions.replyToMember(exec, args),
    }), defineTool({
      name: 'member_stop',
      description: '停止一个正在执行的直属成员，并结束这次分派。它会取消成员当前 loop、取消等待中的问题并强制结清该成员的 task/blocking_question；其他成员和架构师的 work 不受影响。',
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
      description: '工作中途遇到需要指挥官决定的问题时发起阻塞提问（blocking_question），问题正文放在 question；工具会等待指挥官 member_reply 后返回，原工作继续。进度和阶段信息使用 notify_commander 的 goal/status 发送，它不结清问题。',
      parameters: { question: { ...text, required: true } },
      output: { schema: { type: 'object', additionalProperties: false, properties: { accepted: { type: 'boolean' }, content: text } },
        render: (_args, value) => json(value) },
      execute: ({ question }, exec) => interactions.askCommander(exec, { question }),
    }), defineTool({
      name: 'notify_commander',
      description: '向指挥官发送阶段汇报，不结束当前 task，不改变任务清单或账本。goal 写这段时间原本要完成什么，status 写实际完成了什么、还剩什么和有哪些限制。',
      parameters: {
        goal: { ...text, required: true, description: '自最近一次 notify_commander 工具结果之后，这段时间原本要完成什么。' },
        status: { ...text, required: true, description: '这段时间实际完成了什么、还剩什么和有哪些限制。' },
      },
      output: interruptibleOutput(),
      async execute(args, exec) {
        await interactions.notifyCommander(exec, args)
        return replayAfterNotify(exec)
      },
    }), defineTool({
      name: 'report_commander_result',
      description: '结束本次成员工作并交回最终结果。每次分派调用一次。你与指挥官运行在不同执行环境，最终结论、修改结果、证据和收口信息必须放在 content；文件路径不能替代正文。',
      parameters: { content: { ...text, required: true } },
      output: { schema: accepted, render: (_args, value) => json(value) },
      execute: (args, exec) => interactions.reportCommanderResult(exec, args),
    }), defineTool({
      name: 'report_commander_failure',
      description: '结束本次成员工作并交回无法完成的最终结论。每次分派调用一次，说明失败原因和正确的承接角色；最终信息必须放在 content，文件路径不能替代正文。',
      parameters: { content: { ...text, required: true } },
      output: { schema: accepted, render: (_args, value) => json(value) },
      execute: (args, exec) => interactions.reportCommanderFailure(exec, args),
    }))
  }

  if (role === 'executor' || role === 'reviewer') {
    tools.push(defineTool({
      name: 'run_checks', description: role === 'executor'
        ? '运行本次代码和单元测试交付的构建检查或单元测试命令。'
        : '运行当前审查任务所需的受限构建或测试命令检查，返回退出码、输出和截断状态。它不是任意只读文件或代码查询工具；仅在当前审查任务需要、且实际权限允许时使用，不给默认流程增加重复单元测试或实机验收要求。',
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
    description: '读取以当前角色为中心的完整个人账本（可随时自愿调用，不要求每轮调用）。personalLedger 文本包含：你的团队净额；你名下所有开放 work/task/blocking_question/async_question 的完整原文、建立时间、任务交付类型、原样纠正记录；谁欠谁、谁在等、由你还是对方用哪个工具正常结清；以及按角色区分的处理指引。已关闭历史不重复展示。entries 保留全团队余额视图用于兼容：+1 表示 node 收到交互、待回应；-1 表示 node 已发出、等待对方；0 表示已结清；total 恒为 0。channel：work（架构师↔指挥官工作交接）、task（指挥官↔成员委派）、blocking_question（成员 ask_commander 阻塞提问）、async_question（架构师↔指挥官消息问答）、user（用户↔架构师，不含团队净额）。普通文本、notify、correct 和本工具都不改变团队余额，也不能代替应答或交付。',
    parameters: {},
    output: { schema: { type: 'object', additionalProperties: true, properties: {} }, render: (_args, value) => json(value) },
    execute: (_args, exec) => interactions.status(exec),
  }))

  const disposers = tools.map(tool => agent.ctx.tools.register(tool))
  return () => { for (const dispose of disposers.reverse()) dispose() }
}
