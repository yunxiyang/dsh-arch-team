import type {
  DeliveryKind,
  Ledger,
  LedgerEntry,
  LedgerInteraction,
  TeamLedgerChannel,
  TeamRole,
} from './state/schema.ts'
import { interactionKey } from './state/ledger.ts'

export interface PersonalLedgerInput {
  readonly role: TeamRole
  readonly ledger: Ledger | null
  readonly activeTask?: boolean | undefined
  readonly waitingUser?: boolean | undefined
}

const roleNames: Readonly<Record<TeamRole, string>> = {
  architect: '架构师',
  commander: '指挥官',
  explorer: '探索者',
  searcher: '检索员',
  executor: '执行者',
  reviewer: '审查官',
  operator: '操作员',
}

const channelOrder: readonly TeamLedgerChannel[] = [
  'blocking_question',
  'async_question',
  'task',
  'work',
]

const channelPurpose: Readonly<Record<TeamLedgerChannel, string>> = {
  blocking_question: '成员用 ask_commander 发起的阻塞提问；成员的原工具调用挂起，等指挥官用 member_reply 回答后返回。',
  async_question: '架构师与指挥官之间的消息问答；不挂起工具调用，由账本记录谁欠谁。架构师用 ask_commander / reply_commander；指挥官用 ask_architect / reply_architect。',
  task: '指挥官用 delegate 分派的成员 task；成员用 report_commander_result / report_commander_failure 正常结清。task 可以在执行期间持续存在。',
  work: '架构师用 start_work 交给指挥官的 work；指挥官用 report_architect_result / report_architect_failure 正常结清（必须先结清所有成员 task）。',
}

const deliveryNames: Readonly<Record<DeliveryKind, string>> = {
  document: '文档工作',
  research: '网页资料分析',
  code: '代码与单元测试',
  review: '任务实现审查与约定 Git 提交',
  operations: '环境操作',
}

function signed(value: number): string {
  return value > 0 ? `+${value}` : String(value)
}

function interactionOf(ledger: Ledger, entry: LedgerEntry): LedgerInteraction | undefined {
  if (entry.channel === 'user') return undefined
  const channel = entry.channel as TeamLedgerChannel
  // Positive balance on `node` means it received the interaction from `peer`.
  const from = entry.balance > 0 ? entry.peer : entry.node
  const to = entry.balance > 0 ? entry.node : entry.peer
  const key = interactionKey(channel, from, to)
  return ledger.interactions.find(item => interactionKey(item.channel, item.from, item.to) === key)
}

function bodyLines(entry: LedgerEntry, item: LedgerInteraction | undefined): string[] {
  if (entry.channel === 'user') {
    return ['  正文：user 通道不保存正文；它是用户消息与架构师本轮回应的交互记账。']
  }
  if (item === undefined) {
    return ['  原文：账本异常，未找到该开放交互的原文记录。']
  }
  return ['  原文（完整，未改写）：', '  <<<', item.body, '  >>>']
}

function correctionLines(item: LedgerInteraction | undefined): string[] {
  if (item === undefined || item.corrections.length === 0) return []
  const lines = ['  纠正记录（原样追加，不改变余额）：']
  for (const [index, correction] of item.corrections.entries()) {
    lines.push(`  ${index + 1}. [${new Date(correction.at).toISOString()}] ${roleNames[correction.by as TeamRole] ?? correction.by}：`)
    lines.push(`     ${correction.content}`)
  }
  return lines
}

function closingOf(role: TeamRole, entry: LedgerEntry): { owner: 'you' | 'peer'; text: string } {
  const peer = entry.peer
  const peerName = roleNames[peer as TeamRole] ?? peer
  const balance = entry.balance
  switch (entry.channel) {
    case 'work': {
      if (role === 'commander' && balance > 0) {
        return {
          owner: 'you',
          text: '由你（commander）调用 report_architect_result 或 report_architect_failure 结清（你的工具）。前提是所有成员 task 已结清；否则先等成员 report_commander_result/failure，或用 member_stop 处理。',
        }
      }
      return {
        owner: 'peer',
        text: '由对方（commander）调用 report_architect_result 或 report_architect_failure 结清（对方工具）。你在等待最终交付；不能自行结清，work 未结清前不能 start_work，也不能 team_finish。',
      }
    }
    case 'task': {
      if (role === 'commander') {
        return {
          owner: 'peer',
          text: `由对方（${peerName}）调用 report_commander_result 或 report_commander_failure 正常结清（对方工具）。你在等待成员交付；correct_member 只追加纠正，member_stop 是强制结清；任意 task 未结清时不能 report_architect_result/failure。`,
        }
      }
      return {
        owner: 'you',
        text: '由你调用 report_commander_result 或 report_commander_failure 正常结清（你的工具）。notify_commander 不结清 task；task 可在执行期间持续存在，是否完成以成功工具和账本为准。',
      }
    }
    case 'blocking_question': {
      if (role === 'commander') {
        return {
          owner: 'you',
          text: `由你（commander）调用 member_reply(target="${peer}", content="...") 回答并结清（你的工具）。答复会作为该成员 ask_commander 的结果返回。`,
        }
      }
      return {
        owner: 'peer',
        text: '由对方（commander）调用 member_reply 回答并结清（对方工具）。你的 ask_commander 原调用正在等待；你不能自行结清，也不要重复 ask_commander；如需停止由指挥官 member_stop 或团队停止处理。',
      }
    }
    case 'async_question': {
      if (role === 'commander' && balance > 0) {
        return {
          owner: 'you',
          text: '由你（commander）调用 reply_architect(content="...") 回答并结清（你的工具）。这是架构师用 ask_commander 发来的问题；不要误用 reply_commander（那是架构师回答你提问用的）。',
        }
      }
      if (role === 'commander') {
        return {
          owner: 'peer',
          text: '由对方（architect）调用 reply_commander 回答并结清（对方工具）。你在等待架构师回复；不要用 reply_architect 企图结清自己的提问，也不要重复 ask_architect。',
        }
      }
      if (role === 'architect' && balance > 0) {
        return {
          owner: 'you',
          text: '由你（architect）调用 reply_commander(content="...") 回答并结清（你的工具）。这是指挥官用 ask_architect 发来的问题；不要误用 reply_architect（那是指挥官回答你提问用的）。',
        }
      }
      return {
        owner: 'peer',
        text: '由对方（commander）调用 reply_architect 回答并结清（对方工具）。你在等待指挥官回复；不要用 reply_commander 企图结清自己的提问，也不要重复 ask_commander。',
      }
    }
    case 'user': {
      if (role === 'architect') {
        return {
          owner: 'you',
          text: '由你在本轮用终止工具结束（reply_user / waiting_user / start_work / ask_commander / reply_commander / wait_team / team_finish / team_stop 任一），或有纯文本回复；turn 收尾 recordUserReply 自动记 architect→user。user 不计入团队净额，不触发 Supervisor 唤醒；普通文本只可能通过这条 turn 收尾影响 user。',
        }
      }
      return { owner: 'peer', text: 'user 通道只连接用户与架构师，不由当前角色处理。' }
    }
    default:
      return { owner: 'peer', text: '未知通道。' }
  }
}

function entryLines(role: TeamRole, entry: LedgerEntry, item: LedgerInteraction | undefined): string[] {
  const peerName = roleNames[entry.peer as TeamRole] ?? entry.peer
  const balance = entry.balance
  const received = balance > 0
  const lines: string[] = []
  lines.push(`- [${entry.channel}] 对方：${peerName}（${entry.peer}）；你的余额 ${signed(balance)} / 对方 ${signed(-balance)}`)
  lines.push(`  方向与等待：${received
    ? '你收到该交互，待你回应；对方已发出，正在等你。'
    : '你已发出该交互，正在等待对方；对方收到，待对方回应。'}`)
  if (entry.channel !== 'user') {
    lines.push(`  建立时间：${item === undefined ? '账本异常（未找到原文记录）' : new Date(item.createdAt).toISOString()}`)
    if (entry.channel === 'task') {
      const delivery = item?.delivery ?? null
      const deliveryText = delivery === null
        ? '账本异常（未找到交付类型）'
        : `${delivery}（${deliveryNames[delivery]}）`
      lines.push(`  交付类型：${deliveryText}`)
    }
  }
  lines.push(...bodyLines(entry, item))
  lines.push(...correctionLines(item))
  const closing = closingOf(role, entry)
  lines.push(`  正常结清：${closing.text}`)
  return lines
}

function guideLines(role: TeamRole): string[] {
  const common = [
    '处理顺序：优先检查问答（blocking_question / async_question），确认谁欠谁、谁在等；再根据原文和依赖关系处理 task / work。顺序由你结合内容判断，不要求机械地先答后做；缺信息时使用合法提问工具，不猜测业务事实，也不强行回答某个问题。',
    'task / work 在执行期间可以持续存在，不要求立刻强行结清；但只有对应工具成功执行并记账才会关闭。未结清成员 task 时，指挥官不能向架构师最终交付。',
    '普通 assistant 文本、notify_*、correct_*、team_status 以及任务清单/记忆工具都不会改变团队余额，也不能代替应答或交付；以有效工具成功并账本为准。user 通道是例外：它只由架构师 turn 收尾关闭，且不计入团队净额。',
  ]
  if (role === 'architect') {
    return [
      '你（architect）的可用工具：ask_commander（向指挥官异步提问）、reply_commander（回答指挥官的问题）、start_work（发起 work）、correct_commander（只追加纠正）、waiting_user / reply_user / wait_team、team_finish、team_stop、read_task_list / update_task_list。',
      '不是你的工具：ask_architect、reply_architect、delegate、member_reply、report_architect_result / failure（这些是指挥官用的）；report_commander_result / failure（成员用）。',
      '你当前欠的 async_question 用 reply_commander 回答；你发出的 async_question 等指挥官 reply_architect；你发出的 work 等指挥官 report_architect_result / failure。缺信息向指挥官用 ask_commander，向用户用 waiting_user。',
      ...common,
    ]
  }
  if (role === 'commander') {
    return [
      '你（commander）的可用工具：ask_architect（向架构师异步提问）、reply_architect（回答架构师的问题）、member_reply（回答成员 blocking_question）、delegate、report_architect_result / report_architect_failure（仅在无开放 task 时结清 work）、correct_member（只追加纠正）、member_stop（强制停止并结清该成员的 task / blocking_question）、notify_architect / notify_commander。',
      '不是你的工具：ask_commander / reply_commander / start_work（架构师用）；report_commander_result / failure（成员用）。',
      '优先处理你欠的 blocking_question（member_reply）与 async_question（reply_architect）；你发出的 ask_architect 等架构师 reply_commander；你派出的 task 等成员 report_commander_*。缺架构师侧信息用 ask_architect；成员的问题用 member_reply 回答；不要用 notify / correct 冒充提问或回答。',
      ...common,
    ]
  }
  return [
    `你（${role}）的可用工具：ask_commander（阻塞提问，等待指挥官 member_reply）、report_commander_result / report_commander_failure（结清自己的 task）、notify_commander（阶段通知，不结清）、correct_member 是给你纠正用的（指挥官发）。`,
    '不是你的工具：delegate、member_reply、ask_architect、reply_architect、report_architect_result / failure、correct_commander、member_stop（这些是指挥官或架构师用的）。',
    '你欠的 task 用 report_commander_result / failure 正常结清；你发出的 blocking_question 等指挥官用 member_reply 回答，你等待原 ask_commander 返回，不能自行结清；缺信息用 ask_commander，不要重复提问或猜测业务。',
    ...common,
  ]
}

export function renderPersonalLedger(input: PersonalLedgerInput): string {
  const { role } = input
  const ledger = input.ledger
  const entries = ledger?.entries ?? []
  const ownEntries = entries.filter(entry => entry.node === role && entry.balance !== 0)
  const teamNet = ownEntries
    .filter(entry => entry.channel !== 'user')
    .reduce((sum, entry) => sum + entry.balance, 0)
  const userNet = ownEntries
    .filter(entry => entry.channel === 'user')
    .reduce((sum, entry) => sum + entry.balance, 0)
  const lines: string[] = []
  lines.push(`## 个人账本（以 ${roleNames[role]} / ${role} 为中心）`)
  lines.push(`- 团队净额（你名下 work/task/blocking_question/async_question 余额代数和）：${signed(teamNet)}`)
  if (role === 'architect') lines.push(`- user 余额：${signed(userNet)}（不计入团队净额，不触发 Supervisor 唤醒）`)
  lines.push(`- activeTask=${input.activeTask === true ? 'true' : 'false'}；waitingUser=${input.waitingUser === true ? 'true' : 'false'}；账本 total 恒为 0`)
  if (ownEntries.length === 0) {
    lines.push('', '当前没有以你为中心的开放交互（已关闭的历史不展示）。')
  }
  for (const channel of channelOrder) {
    const matches = ownEntries.filter(entry => entry.channel === channel)
    if (matches.length === 0) continue
    lines.push('', `### ${channel} — ${channelPurpose[channel]}`)
    const owed = matches.filter(entry => entry.balance > 0)
    const waiting = matches.filter(entry => entry.balance < 0)
    if (owed.length > 0) {
      lines.push('你需回应（+1，对方在等你）：')
      for (const entry of owed) lines.push(...entryLines(role, entry, interactionOf(ledger as Ledger, entry)))
    }
    if (waiting.length > 0) {
      lines.push('你在等待（-1，等对方回应）：')
      for (const entry of waiting) lines.push(...entryLines(role, entry, interactionOf(ledger as Ledger, entry)))
    }
  }
  const userEntries = ownEntries.filter(entry => entry.channel === 'user')
  if (userEntries.length > 0) {
    lines.push('', '### user — 用户与架构师的对话记账；不参与团队净额与 Supervisor 唤醒。')
    const owed = userEntries.filter(entry => entry.balance > 0)
    const waiting = userEntries.filter(entry => entry.balance < 0)
    if (owed.length > 0) {
      lines.push('你需回应用户（+1，用户在等你）：')
      for (const entry of owed) lines.push(...entryLines(role, entry, undefined))
    }
    if (waiting.length > 0) {
      lines.push('你在等待用户（-1）：')
      for (const entry of waiting) lines.push(...entryLines(role, entry, undefined))
    }
  }
  lines.push('', '### 处理指引', ...guideLines(role).map(line => `- ${line}`))
  return lines.join('\n')
}
