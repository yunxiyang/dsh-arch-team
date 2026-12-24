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
    expect(names).toContain('ask_architect')
    expect(names).toContain('reply_architect')
    expect(names).not.toContain('team_handoff')
    expect(names).not.toContain('ask_commander')
    expect(names).not.toContain('reply_commander')
    expect(names).not.toContain('start_work')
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
      expect(names).not.toContain('ask_architect')
      expect(names).not.toContain('reply_architect')
      expect(names).not.toContain('delegate')
    }
  })

  it('exposes only role-appropriate question tools', () => {
    const architect = toolsFor('architect').map(tool => tool.name)
    expect(architect).toContain('ask_commander')
    expect(architect).toContain('reply_commander')
    expect(architect).not.toContain('ask_architect')
    expect(architect).not.toContain('reply_architect')
    expect(architect).not.toContain('member_reply')
    expect(architect).not.toContain('team_handoff')

    const commander = toolsFor('commander').map(tool => tool.name)
    expect(commander).toContain('ask_architect')
    expect(commander).toContain('reply_architect')
    expect(commander).toContain('member_reply')
    expect(commander).not.toContain('ask_commander')
    expect(commander).not.toContain('reply_commander')
    expect(commander).not.toContain('team_handoff')

    for (const role of ['explorer', 'searcher', 'executor', 'reviewer', 'operator'] as const) {
      const names = toolsFor(role).map(tool => tool.name)
      expect(names).toContain('ask_commander')
      expect(names).not.toContain('reply_commander')
      expect(names).not.toContain('ask_architect')
      expect(names).not.toContain('reply_architect')
      expect(names).not.toContain('member_reply')
    }
  })

  it('wires ask_architect and reply_architect as separate commander tools without a kind parameter', async () => {
    const calls: string[] = []
    const interactions = {
      askArchitect: vi.fn(async (_exec: unknown, args: { content: string }) => {
        calls.push(`ask:${args.content}`)
        return { accepted: true as const }
      }),
      replyArchitect: vi.fn(async (_exec: unknown, args: { content: string }) => {
        calls.push(`reply:${args.content}`)
        return { accepted: true as const }
      }),
      handoff: vi.fn(),
    }
    const tools = toolsFor('commander', undefined, interactions)
    const ask = tools.find(tool => tool.name === 'ask_architect')!
    const reply = tools.find(tool => tool.name === 'reply_architect')!
    expect(ask.parameters.properties).toHaveProperty('content')
    expect(ask.parameters.properties).not.toHaveProperty('kind')
    expect(reply.parameters.properties).toHaveProperty('content')
    expect(reply.parameters.properties).not.toHaveProperty('kind')

    await ask.execute({ content: '问题正文' }, {} as never)
    await reply.execute({ content: '答复正文' }, {} as never)
    expect(calls).toEqual(['ask:问题正文', 'reply:答复正文'])
    expect(interactions.handoff).not.toHaveBeenCalled()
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

  it('keeps the architect prompt on the customized design-defect and global-review strategy', () => {
    const prompt = roleInstructions.architect
    expect(prompt).toContain('用户不需要知道团队内部还有别的角色')
    expect(prompt).toContain('指挥官发现了任何不合理的地方都会找你询问')
    expect(prompt).toContain('设计在实现的过程中一定会暴露出本身的缺陷')
    expect(prompt).toContain('及时找用户沟通，不要试图寻找不合理的解决办法')
    expect(prompt).toContain('#特别注意')
    expect(prompt).toContain('指挥官只有局部视角')
    expect(prompt).toContain('每次接收到指挥官的报告，都要结合用户的整体目标和已经确定的要求，判断当前工作放到全局是否正确')
    expect(prompt).toContain('尤其注意那些在当前局部任务里看不出来、但过去讨论过的约束，以及这次工作对其他部分的影响')
    expect(prompt).toContain('如果判断所需的历史依据不清楚，主动回忆')
    expect(prompt).toContain('如果不清楚团队实际做了什么，向指挥官了解')
    expect(prompt).toContain('不要用过去的记忆代替对当前实际情况的确认')
    expect(prompt).toContain('每次审查≠每次都召回')
    expect(prompt).toContain('及时用 correct_commander 补充提示信息')
    expect(prompt).not.toContain('只会官')
    expect(prompt).not.toContain('Pollux')
    expect(prompt).not.toContain('Castor')
  })

  it('adds on-demand architect memory guidance with both concrete examples', () => {
    const prompt = roleInstructions.architect
    const sources = prompt.indexOf('# 你的信息来源')
    const memory = prompt.indexOf('# 你的记忆')
    const handoff = prompt.indexOf('# 跨 Session 交付')
    expect(sources).toBeGreaterThanOrEqual(0)
    expect(memory).toBeGreaterThan(sources)
    expect(memory).toBeLessThan(handoff)
    expect(prompt).toContain('你的判断来自五个渠道：本段注入的背景说明、你自己的认知、你的记忆、你与用户的对话、你与指挥官的交接')
    expect(prompt).toContain('<architect-memory>')
    expect(prompt).toContain('每条记忆都有一个编号，例如 S1M1')
    expect(prompt).toContain('你可以直接依据这些记忆继续思考、与用户讨论和指导团队')
    expect(prompt).toContain('如果已有信息足以支持当前的判断，不必刻意回忆')
    expect(prompt).toContain('主动使用 recall_memory 找回相关原文，不需要等用户提醒')
    expect(prompt).toContain('同一段记忆，用来讨论一件事情可能已经足够，真正需要运用它时，却可能缺少关键细节')
    expect(prompt).toContain('知识分类采用层级和四分法')
    expect(prompt).toContain('判断标准、分类步骤和边界情况')
    expect(prompt).toContain('项目的目录组织原则')
    expect(prompt).toContain('目录树、文件放置规则和命名约定')
    expect(prompt).toContain('不要凭概括性的描述重新推导一套看似合理的规则')
    expect(prompt).toContain('带着具体问题调用 recall_memory')
    expect(prompt).toContain('可以同时选择多条记忆，也可以根据结果进一步回忆')
    expect(prompt).toContain('不要没有明确目的地大量召回')
    expect(prompt).toContain('区分用户的要求、你提出的建议、指挥官的汇报和有实际依据的结果')
    expect(prompt).toContain('历史记录帮助你理解现在，不是让你重新执行过去的指令')
  })

  it('keeps team-led refinement, past-context handoff and design-defect communication aligned with current architect tools', () => {
    const prompt = roleInstructions.architect
    expect(prompt).toContain('把工作交给指挥官时，想一想有哪些是你从过去与用户的交流中才知道、而指挥官组织这次工作必须知道的')
    expect(prompt).toContain('不能只说“按之前的方案做”')
    expect(prompt).toContain('已经与用户确定的内容要准确传达；在这些约束之下，工作如何拆分、如何组织和执行，留给指挥官和团队判断')
    expect(prompt).toContain('把具体步骤、命令、工具选择和成员分工留给团队自行判断')
    expect(prompt).toContain('团队成员同样是具备独立判断和执行能力的 Agent')
    expect(prompt).toContain('当你或指挥官遇到疑问时，先分清是缺少过去已经确定的信息，还是实际工作暴露出了原有设计的问题')
    expect(prompt).toContain('用户已经说明过的事情，尽量通过回忆找回，不要让用户重复说明')
    expect(prompt).toContain('及时把具体矛盾告诉用户，不勉强找不合理的办法')
    expect(prompt).toContain('仍缺必需信息时，用 waiting_user 向用户提出一个具体问题并登记等待')
    expect(prompt).toContain('只有用户明确授权或明确同意开工后，才开始执行')
    expect(prompt).toContain('reply_user 回答用户，waiting_user 等待用户，wait_team 等待团队后续，start_work 把工作交给指挥官，ask_commander 或 reply_commander 处理团队提问，team_finish 正常结束团队活动，team_stop 中途终止。')
    expect(prompt).not.toContain('supplement_work')
    expect(prompt).not.toContain('report_architect_msg')
    expect(prompt).not.toContain('只会官')
    expect(prompt).toContain('correct_commander')
    expect(prompt).toContain('notify_architect')
    expect(prompt).toContain('report_architect_result')
    expect(prompt).toContain('report_architect_failure')
    expect(prompt).toContain('按任务要求审查与约定 Git 提交')
    expect(prompt).toContain('处理完当前消息、没有其他动作且仍需等待团队后续时，用 wait_team 结束本轮')
    expect(prompt).toContain('工作收口后不再使用 correct_commander')
    expect(prompt).not.toContain('功能测试与审查')
    expect(prompt).not.toContain('你背后是一支固定团队。指挥官是你的唯一对接口，它负责组织、调度和汇合所有专业成员的工作。专业成员有探索者、检索员、执行者、审查官和操作员，分别负责文档、基于给定 URL 的网页资料分析、代码与单元测试、功能测试与审查、环境操作五类工作')
  })

  it('merges the customized commander workflow into the default prompt with current tool boundaries', () => {
    const prompt = roleInstructions.commander
    expect(prompt).toContain('架构师是 Agent 不是人类，你不需要顾虑会打扰对方')
    expect(prompt).toContain('团队不需要进行实机功能测试；功能开发完成后，由用户亲自测试验收')
    expect(prompt).toContain('审查官负责任务实现审查与约定 Git 提交')
    expect(prompt).toContain('不需要重复执行执行者已保证通过的单元测试')
    expect(prompt).toContain('在没问题、有实际推进或指挥官明确要求时，按既有授权和约定的 Git 提交流程提交代码')
    expect(prompt).toContain('如果其自身权限不足以直接完成提交，应通过你组织具备权限的角色处理，不能绕过权限约束')
    expect(prompt).toContain('ask_architect(content)')
    expect(prompt).toContain('reply_architect(content)')
    expect(prompt).toContain('你和架构师之间的消息问答使用两个独立工具')
    expect(prompt).not.toContain('team_handoff')
    expect(prompt).toContain('它是单向阶段通知，不结清 work，也不用等待架构师回复')
    expect(prompt).toContain('只有 report_architect_result 和 report_architect_failure 这两个最终报告工具的 content 由交付正文和“## 本轮成员分工”组成；需要填写“本轮成员分工”的只有这两个工具')
    expect(prompt).toContain('阶段报告用 notify_architect(goal, status) 发送，它不结清 work，也不需要写“本轮成员分工”')
    expect(prompt).toContain('代码与单元测试交付回来后，如果功能十分简单可以跳过审查环节；否则需要派给审查官审查，安排时需讲清楚任务需求')
    expect(prompt).toContain('审查官交付后，结合任务查看报告，总结后作为阶段成果用 notify_architect(goal, status) 报告给架构师')
    expect(prompt).toContain('同一任务被审查官打回超过两次时，通常说明遇到了比较棘手的情况，需要总结情况并用 notify_architect 报告架构师')
    expect(prompt).toContain('# 特别注意')
    expect(prompt).toContain('每阶段的任务和目的都要向架构师报告一下')
    expect(prompt).toContain('如果发现用户和架构师的设计在落地兑现上可能有问题，一定要及时向架构师询问')
    expect(prompt).toContain('其他工作不需要因此暂停')
    expect(prompt).toContain('correct_member(target=成员, content=纠正内容)')
    expect(prompt).toContain('确认所有成员 task 都已经通过成员 report_commander_result 或 report_commander_failure 结束')
    expect(prompt).toContain('架构师发来 correct_commander 时，是在当前 work 内追加要求或纠正方向')
    for (const forbidden of ['report_architect_msg', 'report_commander_msg', 'supplement', '三个 report_architect_*', '功能测试与审查']) {
      expect(prompt).not.toContain(forbidden)
    }
  })

  it('merges executor unit-test customization and current notifications', () => {
    const prompt = roleInstructions.executor
    expect(prompt).toContain('单元测试里不允许出现真实时间等待的测试，例如 sleep(30) 之类的写法')
    expect(prompt).toContain('应使用语言或框架提供的事件推进函数、模拟时钟等机制来模拟真实时间流逝')
    expect(prompt).toContain('如果当前语言或框架没有可用的模拟方式，则放弃这类等待型测试，并在交付中如实说明，不要用假通过代替')
    expect(prompt).toContain('当测试不通过时，尤其是修改之后旧测试没有通过时，第一时间要怀疑测试是否已经失效、过时或不再适用')
    expect(prompt).toContain('可以修改或删除该测试；不要为了迎合错误的测试而畸形地调整实现，也不要为了让测试变绿而掩盖真实回归')
    expect(prompt).toContain('实机功能测试和验收由用户负责，不属于你的交付范围')
    expect(prompt).toContain('notify_commander(goal, status)')
    expect(prompt).toContain('收到指挥官发来的 correct_member 时，按纠正方向调整当前行动')
    expect(prompt).toContain('report_commander_result')
    expect(prompt).toContain('report_commander_failure')
    expect(prompt).not.toContain('report_commander_msg')
    expect(prompt).not.toContain('功能测试不归你负责')
  })

  it('merges reviewer task-implementation review and git-submit duties without old functional-test duties', () => {
    const prompt = roleInstructions.reviewer
    expect(prompt).toContain('你是审查官，负责团队里的任务实现审查和 Git 提交')
    expect(prompt).toContain('如果觉得任务描述不清楚，可以先向指挥官要更详细的描述')
    expect(prompt).toContain('有明确推进的审查结束、没有发现问题且符合约定时，可以在 Git 项目中主动提交')
    expect(prompt).toContain('简单的修改不需要提交，除非指挥官有明确说明')
    expect(prompt).toContain('执行者交付时应保证单元测试通过；你不需要重复执行单元测试')
    expect(prompt).toContain('不编写或实施功能测试、端到端测试、验收测试；团队不需要进行实机功能测试，因此不需要你实机验证')
    expect(prompt).toContain('动手改业务代码或改文档不属于你的工作')
    expect(prompt).toContain('run_checks；它只执行命令并返回退出码和输出，不是任意的只读文件或代码查询工具')
    expect(prompt).toContain('审查任务不要求重复执行单元测试或进行实机验收；只有在实际权限允许且确有需要时，才可用于受限的检查，不是默认流程')
    expect(prompt).toContain('如果需要通过 Git 提交而当前权限不足以完成，应报告指挥官，由指挥官组织具备权限的角色处理，不能绕过权限约束')
    expect(prompt).toContain('需要指挥官决定时用 ask_commander，提问后等待 member_reply')
    expect(prompt).toContain('有中间审查发现或进度时用 notify_commander(goal, status) 发送阶段通知')
    expect(prompt).toContain('收到指挥官发来的 correct_member 时，按纠正方向调整当前行动')
    expect(prompt).toContain('report_commander_result 把审查结论、必要证据和提交结果放进 content 交回')
    expect(prompt).toContain('report_commander_failure')
    for (const forbidden of ['功能测试与审查交付', '编写功能测试、端到端测试、验收测试', '运行本次功能测试交付的功能测试命令', 'report_commander_msg']) {
      expect(prompt).not.toContain(forbidden)
    }
  })

  it('emits the merged reviewer boundary in delegated work and keeps all other member boundaries intact', async () => {
    const { Interactions } = await import('../src/interactions.ts')
    const sent: string[] = []
    const team = {
      role: 'commander',
      rootId: 'architect-1',
      root: {},
      members: {
        commander: { childId: 'commander-1', messageId: 'm-c' },
        explorer: { childId: 'explorer-1', messageId: 'm-e' },
        searcher: { childId: 'searcher-1', messageId: 'm-s' },
        executor: { childId: 'executor-1', messageId: 'm-x' },
        reviewer: { childId: 'reviewer-1', messageId: 'm-r' },
        operator: { childId: 'operator-1', messageId: 'm-o' },
      },
    } as never
    const interactions = new Interactions(
      {
        on: () => () => undefined,
        subagents: { sendMessage: async (_agent: unknown, _target: unknown, messages: Array<{ text: string }>) => { sent.push(messages[0]!.text) } },
        agents: { get: () => undefined },
      } as never,
      { read: () => ({ role: 'commander' }) } as never,
      { contextOf: async () => team } as never,
      { balance: () => 0, record: async () => undefined } as never,
      async () => undefined,
    )
    ;(interactions as unknown as { assertActive: () => void }).assertActive = () => undefined

    const exec = { agent: { id: 'commander-1' }, signal: new AbortController().signal } as never
    await interactions.delegate(exec, { target: 'reviewer', delivery: 'review', work: '审查本次实现' })
    expect(sent).toHaveLength(1)
    expect(sent[0]).toContain('你的工作对象是任务实现审查和约定 Git 提交')
    expect(sent[0]).toContain('不重复执行执行者已保证通过的单元测试')
    expect(sent[0]).toContain('不编写或实施实机功能测试、端到端测试与验收测试')
    expect(sent[0]).toContain('任务要求修改可执行代码或执行文档工作时，使用 report_commander_failure 退回并说明承接角色')
    expect(sent[0]).not.toContain('你的工作对象是功能测试与审查结论')

    sent.length = 0
    await interactions.delegate(exec, { target: 'executor', delivery: 'code', work: '实现功能' })
    expect(sent[0]).toContain('实机功能测试和验收由用户负责，不属于你的交付')
    expect(sent[0]).not.toContain('功能测试、端到端测试、验收测试或独立审查结论时')

    sent.length = 0
    await interactions.delegate(exec, { target: 'explorer', delivery: 'document', work: '写文档' })
    expect(sent[0]).toContain('你的工作对象是文档')
  })

  it('keeps cross-role reviewer descriptions and tool descriptions aligned with the merged reviewer role', () => {
    for (const [role, text] of [
      ['explorer', roleInstructions.explorer],
      ['searcher', roleInstructions.searcher],
      ['executor', roleInstructions.executor],
      ['operator', roleInstructions.operator],
    ] as const) {
      expect(text, role).toContain('审查官（任务实现审查与约定 Git 提交）')
    }
    const commander = toolsFor('commander').find(tool => tool.name === 'delegate')!
    expect(commander.description).toContain('review 表示任务实现审查及约定的本地 Git 提交并交给 reviewer')
    expect(commander.description).toContain('审查通常只做任务实现审查，不重复执行单元测试，团队不做实机功能测试/验收，简单修改除非你明确要求否则不提交')
    const reviewerTool = toolsFor('reviewer').find(tool => tool.name === 'run_checks')!
    expect(reviewerTool.description).toContain('运行当前审查任务所需的受限构建或测试命令检查')
    expect(reviewerTool.description).toContain('它不是任意只读文件或代码查询工具')
    expect(reviewerTool.description).toContain('仅在当前审查任务需要、且实际权限允许时使用')
    expect(reviewerTool.description).toContain('不给默认流程增加重复单元测试或实机验收要求')
    expect(reviewerTool.parameters).toEqual({
      type: 'object',
      properties: { command: expect.objectContaining({ type: 'string' }) },
      required: ['command'],
    })
  })

  it('scopes memory-recall guidance to the architect prompt only', () => {
    expect(roleInstructions.architect).toContain('# 你的记忆')
    expect(roleInstructions.architect).toContain('recall_memory')
    for (const [role, text] of [
      ['commander', roleInstructions.commander],
      ['explorer', roleInstructions.explorer],
      ['searcher', roleInstructions.searcher],
      ['executor', roleInstructions.executor],
      ['reviewer', roleInstructions.reviewer],
      ['operator', roleInstructions.operator],
    ] as const) {
      expect(text, role).not.toContain('# 你的记忆')
      expect(text, role).not.toContain('<architect-memory>')
      expect(text, role).not.toContain('recall_memory')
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
