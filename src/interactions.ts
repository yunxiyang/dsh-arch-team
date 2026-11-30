import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-subagent'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { SessionId, type SessionId as SessionIdType } from '@deepseek-ai/dsh-session'
import { deliveryOwners, specialistRoles } from './state/schema.ts'
import type { DeliveryKind, LedgerChannel, LedgerNode, MemberRole, SpecialistRole } from './state/schema.ts'
import type { LedgerService } from './state/ledger.ts'
import type { StateStore } from './state/store.ts'
import type { TeamService } from './team.ts'

type Team = Awaited<ReturnType<TeamService['contextOf']>>
type Handoff = 'work' | 'supplement' | 'ask' | 'reply' | 'report' | 'blocked'

const deliveryNames: Readonly<Record<DeliveryKind, string>> = {
  document: '文档工作',
  code: '代码与单元测试',
  review: '功能测试与审查',
  operations: '环境操作',
}

const memberBoundaries: Readonly<Record<SpecialistRole, string>> = {
  explorer: '你的工作对象是文档。你与指挥官运行在不同执行环境，指挥官无法读取你写出的文件；必须把事实、结论和修改结果放进 report_msg 或 report_close 的 content，文件路径只能作为附注。任务实际要求可执行代码、功能测试或独立审查结论时，使用 report_close(kind=failure) 退回并说明承接角色。',
  executor: '你的工作对象是可执行代码与单元测试。你与指挥官运行在不同执行环境，指挥官无法读取你修改的文件或命令输出；必须把修改结果、验证结论和证据放进 report_msg 或 report_close 的 content，文件路径只能作为附注。任务实际要求文档工作、功能测试、端到端测试、验收测试或独立审查结论时，使用 report_close(kind=failure) 退回并说明承接角色。',
  reviewer: '你的工作对象是功能测试与审查结论。你与指挥官运行在不同执行环境，指挥官无法读取你编写的测试或运行输出；必须把审查结论、测试结果和证据放进 report_msg 或 report_close 的 content。任务要求修改可执行代码或执行文档工作时，使用 report_close(kind=failure) 退回并说明承接角色。',
  operator: '你的工作对象是运行环境和实际操作现场。你与指挥官运行在不同执行环境，指挥官无法读取机器文件、日志或命令输出；必须把命令、关键输出、环境状态和验证结果放进 report_msg 或 report_close 的 content。任务要求修改仓库源码、仓库配置、部署脚本、执行文档工作、测试或独立审查结论时，使用 report_close(kind=failure) 退回并说明承接角色。',
}

const isSpecialist = (role: string): role is SpecialistRole => (specialistRoles as readonly string[]).includes(role)

export class TeamError extends Error {
  constructor(message: string, readonly code: string) { super(message); this.name = 'TeamError' }
}

export class Interactions {
  private readonly questions = new Map<SessionIdType, PromiseWithResolvers<string>>()
  private readonly stopping = new Map<SessionIdType, SessionIdType>()
  private readonly waiting = new Set<SessionIdType>()
  private disposed = false

  constructor(
    private readonly ctx: Context,
    private readonly store: StateStore,
    private readonly teams: TeamService,
    private readonly ledger: LedgerService,
    private readonly stopTeam: (rootId: SessionIdType) => Promise<void>,
  ) {}

  async handoff(exec: ToolRunContext, input: { kind: Handoff; content: string }) {
    if (!exec.agent) throw new TeamError('Tool call has no Agent', 'ARCH_BAD_CALL')
    const team = await this.teams.contextOf(exec.agent)
    if (team.role === 'architect' && (this.waiting.has(team.rootId) || team.root.waitingUser === true)) {
      throw new TeamError('当前正在等待用户回答。请先结束当前 turn，收到真实用户回复后再继续团队交互。', 'ARCH_WAITING_USER')
    }
    const target = team.role === 'architect' ? this.member(team, 'commander').childId
      : team.role === 'commander' ? team.rootId
      : (() => { throw new TeamError(`Operation unavailable to ${team.role}`, 'ARCH_ROLE_MISMATCH') })()
    if (team.role === 'architect') {
      if (!['work', 'supplement', 'ask', 'reply'].includes(input.kind)) {
        throw new TeamError(`architect cannot send ${input.kind}`, 'ARCH_ROLE_MISMATCH')
      }
    } else if (!['ask', 'reply', 'report', 'blocked'].includes(input.kind)) {
      throw new TeamError(`commander cannot send ${input.kind}`, 'ARCH_ROLE_MISMATCH')
    }
    if (team.role === 'commander' || input.kind !== 'work') this.assertActive(team)
    const from: LedgerNode = team.role
    const to: LedgerNode = team.role === 'architect' ? 'commander' : 'architect'
    if (team.role === 'architect' && input.kind === 'work') {
      const openWork = this.ledger.balance(team.rootId, from, to, 'work') !== 0
      if (openWork) {
        throw new TeamError('当前已有进行中的 work。请使用 supplement 追加要求，或等待这次 work 收口。', 'ARCH_LEDGER_OPEN')
      }
    }
    if (team.role === 'architect' && input.kind === 'supplement') {
      if (team.root.activeTask !== true
        || this.ledger.balance(team.rootId, from, to, 'work') === 0) {
        throw new TeamError('当前没有可以补充的 work。请先发起 work。', 'ARCH_LEDGER_NO_DEBT')
      }
      await this.sendText(exec.agent, SessionId(target), `Team supplement\n\n${input.content}`, exec.signal)
      return { accepted: true as const }
    }
    const channel = this.handoffChannel(team.rootId, from, to, team.role, input.kind)
    await this.sendText(exec.agent, SessionId(target), `Team ${input.kind}\n\n${input.content}`, exec.signal)
    await this.ledger.record(team.rootId, from, to, channel)
    if (team.role === 'architect' && input.kind === 'work') await this.setActiveTask(team.rootId, true)
    return { accepted: true as const }
  }

  async delegate(exec: ToolRunContext, input: { target: MemberRole; delivery: DeliveryKind; work: string }) {
    if (!exec.agent) throw new TeamError('Tool call has no Agent', 'ARCH_BAD_CALL')
    const team = await this.teams.contextOf(exec.agent)
    if (team.role !== 'commander') throw new TeamError(`Operation unavailable to ${team.role}`, 'ARCH_ROLE_MISMATCH')
    this.assertActive(team)
    if (input.target === 'commander') {
      throw new TeamError('delegate 被拒绝：请选择 explorer、executor、reviewer 或 operator 承接这次交付。', 'ARCH_BAD_REFERENCE')
    }
    const owner = deliveryOwners[input.delivery]
    if (input.target !== owner) {
      throw new TeamError(
        `delegate 被拒绝：${deliveryNames[input.delivery]}交付由 ${owner} 承接，当前 target=${input.target}。请改为 delegate(target=${owner}, delivery=${input.delivery})。`,
        'ARCH_DELIVERY_TARGET',
      )
    }
    const target = SessionId(this.member(team, input.target).childId)
    if (this.isMemberStopping(team.rootId, target)) {
      throw new TeamError(`${input.target} 正在停止，请等待停止完成后再分派。`, 'ARCH_MEMBER_STOPPING')
    }
    if (this.ledger.balance(team.rootId, input.target, 'commander', 'task') > 0) {
      throw new TeamError(
        `delegate 被拒绝：${input.target} 当前有未结束的分派。请等待它调用 report_close；如果它正在提问，先完成 member_reply。`,
        'ARCH_LEDGER_OPEN',
      )
    }
    if (this.questions.has(target)
      || this.ledger.balance(team.rootId, 'commander', input.target, 'question') > 0) {
      throw new TeamError(
        `delegate 被拒绝：${input.target} 正在等待 member_reply。请先回答它的问题，再继续当前工作。`,
        'ARCH_QUESTION_OPEN',
      )
    }
    await this.sendText(exec.agent, target, [
      'Team delegate',
      '',
      `交付类型：${input.delivery}`,
      '',
      input.work,
      '',
      '执行前核对交付边界：',
      memberBoundaries[input.target],
      '团队交付只通过消息正文传递。文件、代码、测试、日志和机器现场都是工作对象；文件路径不能替代你发回的信息。',
      '本任务混合了多种交付时，整包退回，请指挥官拆成多次分派。',
      '',
      '需要指挥官决定时使用 ask_commander。',
      '工作中途需要发送中间内容时，可多次使用 report_msg；每次发送一条独立消息，发送后继续当前工作。',
      '本次工作完成时使用 report_close(kind=result)，无法完成时使用 report_close(kind=failure)。每次分派只调用一次 report_close，最终结论或收口信息放在 content，不需要重复前面的 report_msg。',
    ].join('\n'), exec.signal)
    await this.ledger.record(team.rootId, 'commander', input.target, 'task')
    return { accepted: true as const, target: input.target }
  }

  async stopMember(exec: ToolRunContext, input: { target: MemberRole; reason: string }) {
    if (!exec.agent) throw new TeamError('Tool call has no Agent', 'ARCH_BAD_CALL')
    const team = await this.teams.contextOf(exec.agent)
    if (team.role !== 'commander') throw new TeamError(`Operation unavailable to ${team.role}`, 'ARCH_ROLE_MISMATCH')
    this.assertActive(team)
    if (input.target === 'commander') {
      throw new TeamError('member_stop 被拒绝：请选择 explorer、executor、reviewer 或 operator。', 'ARCH_BAD_REFERENCE')
    }
    const member = this.member(team, input.target)
    const target = SessionId(member.childId)
    if (this.isMemberStopping(team.rootId, target)) {
      throw new TeamError(`${input.target} 正在停止，请等待当前停止操作结束。`, 'ARCH_MEMBER_STOPPING')
    }
    if (this.ledger.balance(team.rootId, 'commander', input.target, 'task') === 0) {
      throw new TeamError(`member_stop 被拒绝：commander 当前没有交给 ${input.target} 未结束的分派。`, 'ARCH_LEDGER_NO_DEBT')
    }
    this.stopping.set(target, team.rootId)
    try {
      this.cancelQuestion(target)
      this.ctx.subagents.interrupt(target, { kind: 'ancestor', agent: exec.agent })
      const agent = this.ctx.agents.get(target)
      if (agent) await agent.whenIdle()
      await this.ledger.settleMember(team.rootId, input.target)
      const stoppedAtSeq = agent?.session.seq
      this.ctx.logger.info(`arch-team commander stopped ${input.target} ${target} in ${team.rootId} at seq ${String(stoppedAtSeq)}: ${input.reason}`)
      return {
        accepted: true as const,
        target: input.target,
        reason: input.reason,
        ...stoppedAtSeq === undefined ? {} : { stoppedAtSeq },
      }
    } finally {
      if (this.stopping.get(target) === team.rootId) this.stopping.delete(target)
    }
  }

  async askCommander(exec: ToolRunContext, input: { question: string }) {
    if (!exec.agent) throw new TeamError('Tool call has no Agent', 'ARCH_BAD_CALL')
    const team = await this.teams.contextOf(exec.agent)
    if (!isSpecialist(team.role)) {
      throw new TeamError(`Operation unavailable to ${team.role}`, 'ARCH_ROLE_MISMATCH')
    }
    this.assertActive(team)
    this.assertNotStopping(team.rootId, exec.agent.id)
    const commanderId = SessionId(this.member(team, 'commander').childId)
    if (this.questions.has(exec.agent.id)) {
      throw new TeamError('ask_commander 被拒绝：你已有一个问题在等待回复。请等待 member_reply，或先用 report_msg 发送补充信息。', 'ARCH_BAD_REFERENCE')
    }
    const waiter = Promise.withResolvers<string>()
    void waiter.promise.catch(() => undefined)
    this.questions.set(exec.agent.id, waiter)
    const abort = () => waiter.reject(new TeamError('Question cancelled', 'ARCH_STOPPED'))
    exec.signal.addEventListener('abort', abort, { once: true })
    try {
      await this.sendText(exec.agent, commanderId, `Team question\n\n${input.question}`, exec.signal)
      await this.ledger.record(team.rootId, team.role, 'commander', 'question')
      return { accepted: true as const, content: await waiter.promise }
    } finally {
      this.questions.delete(exec.agent.id)
      exec.signal.removeEventListener('abort', abort)
    }
  }

  async reportMessage(exec: ToolRunContext, input: { content: string }) {
    if (!exec.agent) throw new TeamError('Tool call has no Agent', 'ARCH_BAD_CALL')
    const team = await this.teams.contextOf(exec.agent)
    if (!isSpecialist(team.role)) {
      throw new TeamError(`Operation unavailable to ${team.role}`, 'ARCH_ROLE_MISMATCH')
    }
    this.assertActive(team)
    this.assertNotStopping(team.rootId, exec.agent.id)
    const commanderId = SessionId(this.member(team, 'commander').childId)
    if (this.ledger.balance(team.rootId, team.role, 'commander', 'task') <= 0) {
      throw new TeamError(
        `report_msg 被拒绝：commander 当前没有交给 ${team.role} 未结束的分派。请等待新的 delegate。`,
        'ARCH_LEDGER_NO_DEBT',
      )
    }
    await this.sendText(exec.agent, commanderId, `Team report-msg\n\n${input.content}`, exec.signal)
    return { accepted: true as const }
  }

  async reportClose(exec: ToolRunContext, input: { kind: 'result' | 'failure'; content: string }) {
    if (!exec.agent) throw new TeamError('Tool call has no Agent', 'ARCH_BAD_CALL')
    const team = await this.teams.contextOf(exec.agent)
    if (!isSpecialist(team.role)) {
      throw new TeamError(`Operation unavailable to ${team.role}`, 'ARCH_ROLE_MISMATCH')
    }
    this.assertActive(team)
    this.assertNotStopping(team.rootId, exec.agent.id)
    const commanderId = SessionId(this.member(team, 'commander').childId)
    if (this.ledger.balance(team.rootId, team.role, 'commander', 'task') <= 0) {
      throw new TeamError(
        `report_close 被拒绝：commander 当前没有交给 ${team.role} 未结束的分派。请等待新的 delegate。`,
        'ARCH_LEDGER_NO_DEBT',
      )
    }
    await this.sendText(exec.agent, commanderId, `Team report-close (${input.kind})\n\n${input.content}`, exec.signal)
    await this.ledger.record(team.rootId, team.role, 'commander', 'task')
    return { accepted: true as const }
  }

  async replyToMember(exec: ToolRunContext, input: { target: MemberRole; content: string }) {
    if (!exec.agent) throw new TeamError('Tool call has no Agent', 'ARCH_BAD_CALL')
    const team = await this.teams.contextOf(exec.agent)
    if (team.role !== 'commander') throw new TeamError(`Operation unavailable to ${team.role}`, 'ARCH_ROLE_MISMATCH')
    this.assertActive(team)
    if (input.target === 'commander') {
      throw new TeamError('member_reply 被拒绝：请选择 explorer、executor、reviewer 或 operator。', 'ARCH_BAD_REFERENCE')
    }
    const target = SessionId(this.member(team, input.target).childId)
    const question = this.questions.get(target)
    if (!question) {
      throw new TeamError(
        `member_reply 被拒绝：${input.target} 当前没有等待回复的问题。请继续当前工作，或等待新的 ask_commander。`,
        'ARCH_BAD_REFERENCE',
      )
    }
    await this.ledger.record(team.rootId, 'commander', input.target, 'question')
    this.questions.delete(target)
    question.resolve(input.content)
    return { accepted: true as const }
  }

  async finish(exec: ToolRunContext): Promise<void> {
    if (!exec.agent) throw new TeamError('Tool call has no Agent', 'ARCH_BAD_CALL')
    const team = await this.teams.contextOf(exec.agent)
    if (team.role !== 'architect') throw new TeamError(`Operation unavailable to ${team.role}`, 'ARCH_ROLE_MISMATCH')
    if (this.waiting.has(team.rootId) || team.root.waitingUser === true) {
      throw new TeamError('当前正在等待用户回答，不能结束团队工作。', 'ARCH_WAITING_USER')
    }
    if (team.root.activeTask !== true) throw new TeamError('当前没有可结束的团队工作。', 'ARCH_WORK_NOT_FOUND')
    this.ledger.assertTeamSettled(team.rootId)
    await this.setActiveTask(team.rootId, false)
  }

  async waitingUser(exec: ToolRunContext): Promise<void> {
    if (!exec.agent) throw new TeamError('Tool call has no Agent', 'ARCH_BAD_CALL')
    const team = await this.teams.contextOf(exec.agent)
    if (team.role !== 'architect') throw new TeamError(`Operation unavailable to ${team.role}`, 'ARCH_ROLE_MISMATCH')
    this.waiting.add(team.rootId)
    try {
      await this.setWaitingUser(team.rootId, true)
    } catch (error: unknown) {
      this.waiting.delete(team.rootId)
      throw error
    }
  }

  async stop(exec: ToolRunContext, reason: string) {
    if (!exec.agent) throw new TeamError('Tool call has no Agent', 'ARCH_BAD_CALL')
    const team = await this.teams.contextOf(exec.agent)
    if (team.role !== 'architect') throw new TeamError(`Operation unavailable to ${team.role}`, 'ARCH_ROLE_MISMATCH')
    if (this.waiting.has(team.rootId) || team.root.waitingUser === true) {
      throw new TeamError('当前正在等待用户回答，不能停止团队工作。', 'ARCH_WAITING_USER')
    }
    if (team.root.activeTask !== true) throw new TeamError('当前没有可停止的团队工作。', 'ARCH_WORK_NOT_FOUND')
    await this.setActiveTask(team.rootId, false)
    this.cancelQuestions(team.rootId)
    await this.stopTeam(team.rootId)
    await this.ledger.settleTeam(team.rootId)
    return { accepted: true as const, reason }
  }

  async status(exec: ToolRunContext) {
    if (!exec.agent) throw new TeamError('Tool call has no Agent', 'ARCH_BAD_CALL')
    const team = await this.teams.contextOf(exec.agent)
    this.ledger.assertValid(team.rootId)
    return {
      role: team.role,
      activeTask: team.root.activeTask === true,
      waitingUser: team.root.waitingUser === true,
      total: this.ledger.total(team.rootId),
      entries: this.ledger.entries(team.rootId),
    }
  }

  async clearWaitingUser(agent: Agent): Promise<void> {
    const state = this.store.read(agent.session)
    if (state?.role !== 'architect' || state.waitingUser !== true) return
    this.waiting.delete(SessionId(state.rootSessionId))
    await this.setWaitingUser(SessionId(state.rootSessionId), false)
  }

  cancelQuestions(rootId: SessionIdType): void {
    const state = this.store.read(rootId)
    if (state?.role !== 'architect' || state.team.state !== 'ready') return
    for (const member of Object.values(state.team.members)) {
      if (!member) continue
      const sessionId = SessionId(member.childId)
      this.cancelQuestion(sessionId)
    }
  }

  clearMemberStopping(rootId: SessionIdType): void {
    for (const [memberId, owner] of this.stopping) {
      if (owner === rootId) this.stopping.delete(memberId)
    }
  }

  isMemberStopping(rootId: SessionIdType, memberId: SessionIdType): boolean {
    return this.stopping.get(memberId) === rootId
  }

  async recordUserInput(agent: Agent, count: number): Promise<void> {
    if (count <= 0) return
    const state = this.store.read(agent.session)
    if (state?.role !== 'architect') throw new TeamError(`Session ${agent.id}: user input belongs to the architect`, 'ARCH_ROLE_MISMATCH')
    for (let index = 0; index < count; index += 1) {
      await this.ledger.record(SessionId(state.rootSessionId), 'user', 'architect', 'user')
    }
  }

  async recordUserReply(agent: Agent, turn: number): Promise<void> {
    const state = this.store.read(agent.session)
    if (state?.role !== 'architect') throw new TeamError(`Session ${agent.id}: user reply belongs to the architect`, 'ARCH_ROLE_MISMATCH')
    const rootId = SessionId(state.rootSessionId)
    if (!this.ledger.hasCredit(rootId, 'architect', 'user', 'user')) return
    const reply = agent.session.snapshotEvents().filter(event => event.type === 'assistant/message'
      && event.data.turn === turn
      && event.data.message.content.some(block => block.type === 'text' && block.text.trim().length > 0)
      && !event.data.message.content.some(block => block.type === 'tool-call')).at(-1)
    if (!reply) return
    await this.ledger.record(rootId, 'architect', 'user', 'user')
  }

  dispose(): void {
    this.disposed = true
    this.waiting.clear()
    for (const waiter of this.questions.values()) waiter.reject(new TeamError('Team interactions stopped', 'ARCH_STOPPED'))
    this.questions.clear()
  }

  private async setActiveTask(rootId: SessionIdType, active: boolean): Promise<void> {
    await this.store.withTeamLock(rootId, tx => tx.update(rootId, current => {
      if (current?.role !== 'architect') throw new TeamError(`Missing architect state ${rootId}`, 'ARCH_STATE_MISSING')
      return { ...current, revision: current.revision + 1, activeTask: active, waitingUser: active ? current.waitingUser : false }
    }))
  }

  private async setWaitingUser(rootId: SessionIdType, waiting: boolean): Promise<void> {
    await this.store.withTeamLock(rootId, tx => tx.update(rootId, current => {
      if (current?.role !== 'architect') throw new TeamError(`Missing architect state ${rootId}`, 'ARCH_STATE_MISSING')
      return { ...current, revision: current.revision + 1, waitingUser: waiting }
    }))
  }

  private assertActive(team: Team): void {
    if (team.root.activeTask !== true) {
      throw new TeamError('当前没有进行中的团队工作。请等待架构师发起新的 work。', 'ARCH_WORK_NOT_FOUND')
    }
  }

  private assertNotStopping(rootId: SessionIdType, memberId: SessionIdType): void {
    if (this.isMemberStopping(rootId, memberId)) {
      throw new TeamError('当前分派正在停止，请等待停止操作完成。', 'ARCH_MEMBER_STOPPING')
    }
  }

  private cancelQuestion(memberId: SessionIdType): void {
    const waiter = this.questions.get(memberId)
    if (!waiter) return
    this.questions.delete(memberId)
    waiter.reject(new TeamError('Team task stopped', 'ARCH_STOPPED'))
  }

  private member(team: Team, role: MemberRole): { childId: string; messageId: string } {
    const member = team.members[role]
    if (!member) {
      throw new TeamError(`${role} 当前不在这个固定团队中。请新建团队会话后使用该成员。`, 'ARCH_STATE_MISSING')
    }
    return member
  }

  private async sendText(agent: Agent, target: SessionIdType, text: string, signal: AbortSignal): Promise<void> {
    if (this.disposed) throw new TeamError('Team interactions stopped', 'ARCH_STOPPED')
    const targetState = this.store.read(target)
    if (targetState?.role === 'architect' && targetState.waitingUser === true) {
      const targetAgent = this.ctx.agents.get(target)
      if (targetAgent === undefined) {
        throw new TeamError(`Session ${target}: architect is unavailable while waiting for the user`, 'ARCH_AGENT_UNAVAILABLE')
      }
      const senderRole = this.store.read(agent.session)?.role ?? agent.id
      targetAgent.send(createUserMessage({
        content: [
          { type: 'text', text: `Agent ${senderRole} sent a message: ` },
          { type: 'text', text },
        ],
        source: {
          kind: 'agent-message',
          form: 'relay',
          senderSessionId: agent.id,
        },
      }), 'next-step', false)
      return
    }
    await this.ctx.subagents.sendMessage(agent, target, [{ type: 'text', text }], { signal })
  }

  private handoffChannel(
    rootId: SessionIdType,
    from: LedgerNode,
    to: LedgerNode,
    role: 'architect' | 'commander',
    kind: Handoff,
  ): LedgerChannel {
    if (kind === 'ask') return 'question'
    if (kind === 'work') {
      if (role !== 'architect') throw new TeamError(`${role} cannot account ${kind}`, 'ARCH_ROLE_MISMATCH')
      return 'work'
    }
    if (kind === 'supplement') throw new TeamError('supplement is delivered without ledger accounting', 'ARCH_BAD_CALL')
    if (kind === 'report' || kind === 'blocked') {
      if (role !== 'commander') throw new TeamError(`${role} cannot account ${kind}`, 'ARCH_ROLE_MISMATCH')
      if (this.ledger.balance(rootId, from, to, 'work') <= 0) {
        throw new TeamError('当前没有可以交付或阻塞的 work。请先等待架构师发起 work。', 'ARCH_LEDGER_NO_DEBT')
      }
      return 'work'
    }
    if (kind === 'reply') {
      if (role === 'commander') {
        if (this.ledger.balance(rootId, from, to, 'question') <= 0) {
          throw new TeamError('当前没有需要回复的架构师问题。', 'ARCH_LEDGER_NO_DEBT')
        }
        return 'question'
      }
      if (this.ledger.balance(rootId, from, to, 'question') > 0) return 'question'
      if (this.ledger.balance(rootId, from, to, 'work') > 0) return 'work'
      throw new TeamError('当前没有可以回复的问题或可以收口的 work。', 'ARCH_LEDGER_NO_DEBT')
    }
    throw new TeamError(`${role} cannot account ${kind}`, 'ARCH_ROLE_MISMATCH')
  }
}
