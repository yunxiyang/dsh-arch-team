import { describe, expect, it } from 'vitest'
import { renderPersonalLedger } from '../src/ledger-view.ts'
import type { Ledger, LedgerInteraction } from '../src/state/schema.ts'

const root = 'root-session'

function item(input: Partial<LedgerInteraction> & Pick<LedgerInteraction, 'channel' | 'from' | 'to' | 'body'>): LedgerInteraction {
  return {
    delivery: null,
    createdAt: 1_000,
    corrections: [],
    ...input,
  } as LedgerInteraction
}

function build(entries: Ledger['entries'], interactions: LedgerInteraction[]): Ledger {
  const allEntries = new Map<string, Ledger['entries'][number]>()
  for (const interaction of interactions) {
    const channel = interaction.channel
    allEntries.set(`${interaction.to}:${interaction.from}:${channel}`, {
      node: interaction.to, peer: interaction.from, channel, balance: 1,
    })
    allEntries.set(`${interaction.from}:${interaction.to}:${channel}`, {
      node: interaction.from, peer: interaction.to, channel, balance: -1,
    })
  }
  for (const entry of entries) {
    allEntries.set(`${entry.node}:${entry.peer}:${entry.channel}`, entry)
  }
  return {
    schemaVersion: 1,
    revision: 1,
    balanceRevision: 1,
    rootSessionId: root,
    entries: [...allEntries.values()] as never,
    interactions,
  }
}

describe('personal ledger view', () => {
  it('renders the full original body, corrections, directions, net and closing tools for the commander', () => {
    const longBody = `原文开始\n${'长正文-'.repeat(2_000)}\n原文结束`
    const interaction = item({
      channel: 'blocking_question',
      from: 'executor',
      to: 'commander',
      body: longBody,
      createdAt: 1_700_000_000_000,
      corrections: [],
    })
    const ledger = build([], [interaction])
    const text = renderPersonalLedger({ role: 'commander', ledger, activeTask: true, waitingUser: false })

    expect(text).toContain('个人账本（以 指挥官 / commander 为中心）')
    expect(text).toContain('团队净额')
    expect(text).toContain('你需回应（+1，对方在等你）')
    expect(text).toContain('你的余额 +1 / 对方 -1')
    expect(text).toContain(longBody)
    expect(text).toContain('原文（完整，未改写）')
    expect(text).toContain('member_reply(target="executor"')
    expect(text).toContain('你的工具')
    expect(text).toContain('优先检查问答')
    expect(text).toContain('notify_*、correct_*、team_status')
    expect(text).toContain('不是你的工具：ask_commander / reply_commander / start_work')
    expect(text).toContain('reply_architect')
    expect(text).not.toContain('team_handoff')
  })

  it('distinguishes work/task directions and names the counterpart tools for architect and specialist', () => {
    const work = item({ channel: 'work', from: 'architect', to: 'commander', body: 'WORK-BODY' })
    const task = item({
      channel: 'task', from: 'commander', to: 'executor', body: 'TASK-EXEC-BODY',
      delivery: 'code',
    })
    const blocking = item({ channel: 'blocking_question', from: 'executor', to: 'commander', body: 'Q-EXEC-BODY' })
    const asyncFromArchitect = item({ channel: 'async_question', from: 'architect', to: 'commander', body: 'ASYNC-A2C-BODY' })
    const ledger = build([], [work, task, blocking, asyncFromArchitect])

    const architect = renderPersonalLedger({ role: 'architect', ledger })
    expect(architect).toContain('WORK-BODY')
    expect(architect).toContain('ASYNC-A2C-BODY')
    expect(architect).toContain('由对方（commander）调用 reply_architect 回答并结清（对方工具）')
    expect(architect).toContain('你已发出该交互，正在等待对方')
    expect(architect).toContain('不能自行结清')
    expect(architect).not.toContain('TASK-EXEC-BODY')
    expect(architect).not.toContain('Q-EXEC-BODY')
    expect(architect).toContain('不是你的工具：ask_architect、reply_architect、delegate、member_reply')

    const executor = renderPersonalLedger({ role: 'executor', ledger })
    expect(executor).toContain('TASK-EXEC-BODY')
    expect(executor).toContain('Q-EXEC-BODY')
    expect(executor).toContain('交付类型：code（代码与单元测试）')
    expect(executor).toContain('由你调用 report_commander_result 或 report_commander_failure 正常结清（你的工具）')
    expect(executor).toContain('由对方（commander）调用 member_reply 回答并结清（对方工具）')
    expect(executor).not.toContain('WORK-BODY')
    expect(executor).not.toContain('ASYNC-A2C-BODY')
    expect(executor).toContain('不是你的工具：delegate、member_reply、ask_architect、reply_architect')

    const commander = renderPersonalLedger({ role: 'commander', ledger })
    expect(commander).toContain('WORK-BODY')
    expect(commander).toContain('TASK-EXEC-BODY')
    expect(commander).toContain('Q-EXEC-BODY')
    expect(commander).toContain('ASYNC-A2C-BODY')
    expect(commander).toContain('由你（commander）调用 report_architect_result 或 report_architect_failure 结清（你的工具）')
    expect(commander).toContain('由对方（执行者）调用 report_commander_result 或 report_commander_failure 正常结清（对方工具）')
    expect(commander).toContain('由你（commander）调用 reply_architect(content="...") 回答并结清（你的工具）')
  })

  it('shows the original and appended corrections separately without changing net', () => {
    const work = item({
      channel: 'work',
      from: 'architect',
      to: 'commander',
      body: '原始工作说明',
      corrections: [
        { at: 2_000, by: 'architect', content: '第一处纠正原文' },
        { at: 3_000, by: 'architect', content: '第二处纠正原文' },
      ],
    })
    const ledger = build([], [work])
    const text = renderPersonalLedger({ role: 'commander', ledger })
    expect(text).toContain('原文（完整，未改写）')
    expect(text).toContain('原始工作说明')
    expect(text).toContain('纠正记录（原样追加，不改变余额）')
    expect(text).toContain('第一处纠正原文')
    expect(text).toContain('第二处纠正原文')
    expect(text.indexOf('原始工作说明')).toBeLessThan(text.indexOf('第一处纠正原文'))
    expect(text).toContain('团队净额（你名下 work/task/blocking_question/async_question 余额代数和）：+1')
  })

  it('keeps user channel outside team net and shows the turn-end closing rule', () => {
    const ledger = build([
      { node: 'user', peer: 'architect', channel: 'user', balance: -1 },
      { node: 'architect', peer: 'user', channel: 'user', balance: 1 },
    ], [])
    const text = renderPersonalLedger({ role: 'architect', ledger, waitingUser: true })
    expect(text).toContain('user 余额：+1（不计入团队净额，不触发 Supervisor 唤醒）')
    expect(text).toContain('你需回应用户（+1，用户在等你）')
    expect(text).toContain('user 通道不保存正文')
    expect(text).toContain('waitingUser=true')
    expect(text).toContain('团队净额（你名下 work/task/blocking_question/async_question 余额代数和）：0')
  })

  it('shows the complex net example and no longer wakes on any open question after answer settles net to zero', () => {
    const work = item({ channel: 'work', from: 'architect', to: 'commander', body: 'WORK' })
    const task1 = item({ channel: 'task', from: 'commander', to: 'executor', body: 'TASK-1', delivery: 'code' })
    const task2 = item({ channel: 'task', from: 'commander', to: 'operator', body: 'TASK-2', delivery: 'operations' })
    const q1 = item({ channel: 'blocking_question', from: 'executor', to: 'commander', body: 'Q-1' })
    const q2 = item({ channel: 'blocking_question', from: 'operator', to: 'commander', body: 'Q-2' })
    const full = build([], [work, task1, task2, q1, q2])
    const fullText = renderPersonalLedger({ role: 'commander', ledger: full })
    expect(fullText).toContain('团队净额（你名下 work/task/blocking_question/async_question 余额代数和）：+1')
    expect(fullText).toContain('WORK')
    expect(fullText).toContain('TASK-1')
    expect(fullText).toContain('TASK-2')
    expect(fullText).toContain('Q-1')
    expect(fullText).toContain('Q-2')

    const afterOneAnswer = build([], [work, task1, task2, q2])
    const afterText = renderPersonalLedger({ role: 'commander', ledger: afterOneAnswer })
    expect(afterText).toContain('团队净额（你名下 work/task/blocking_question/async_question 余额代数和）：0')
    expect(afterText).not.toContain('Q-1')
    expect(afterText).toContain('Q-2')
  })

  it('survives a JSON round trip of the persisted ledger (restart read) with bodies and corrections intact', () => {
    const work = item({
      channel: 'work', from: 'architect', to: 'commander', body: 'RESTART-BODY',
      corrections: [{ at: 9_000, by: 'architect', content: 'RESTART-CORRECTION' }],
    })
    const ledger = build([], [work])
    const restored = JSON.parse(JSON.stringify(ledger)) as Ledger
    const text = renderPersonalLedger({ role: 'commander', ledger: restored })
    expect(text).toContain('RESTART-BODY')
    expect(text).toContain('RESTART-CORRECTION')
    expect(restored.balanceRevision).toBe(1)
  })
})
