import type { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentHandle } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-loop'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { LedgerError, LedgerService } from './state/ledger.ts'
import { LegacyLedgerError } from './state/store.ts'
import type { ArchitectSnapshot, TeamService } from './team.ts'
import { specialistRoles } from './state/schema.ts'
import type { LedgerChannel, LedgerEntry, LedgerNode } from './state/schema.ts'
import type { StateStore } from './state/store.ts'
import { architectWakeAllowed } from './waiting-user.ts'
import { renderPersonalLedger } from './ledger-view.ts'

type WakeRole = Exclude<LedgerNode, 'user'>

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'arch-team-supervisor': {
      kind: 'arch-team-supervisor'
      form: 'notice'
      summary: string
      rootSessionId: SessionId
    }
  }
}

const wakeRoles: readonly WakeRole[] = ['architect', 'commander', ...specialistRoles]
const wakeChannels: readonly LedgerChannel[] = ['work', 'task', 'blocking_question', 'async_question']
const noticeOrigin = '这是插件注入的提醒，不是用户的输入。'
const maxConsecutiveReminders = 3

interface ReminderState {
  revision: number
  counts: Map<WakeRole, number>
}

export class Supervisor {
  private queued = false
  private running = false
  private disposed = false
  private timer: ReturnType<typeof setInterval> | undefined
  private readonly abort = new AbortController()
  private readonly resumed = new Map<SessionId, AgentHandle>()
  private readonly resuming = new Map<SessionId, Promise<Agent>>()
  private readonly reminders = new Map<SessionId, ReminderState>()

  constructor(
    private readonly ctx: Context,
    private readonly store: StateStore,
    private readonly ledger: LedgerService,
    private readonly teams: TeamService,
    private readonly cancelQuestions: (rootId: SessionId) => void,
    private readonly memberStopping: (rootId: SessionId, memberId: SessionId) => boolean,
    private readonly clearMemberStopping: (rootId: SessionId) => void,
    private readonly clearWaitingState: (rootId: SessionId) => Promise<void>,
  ) {}

  start(intervalMs = 1000): void {
    if (this.timer) return
    this.timer = setInterval(() => this.request(), intervalMs)
    this.timer.unref()
  }

  async stop(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    this.queued = false
    this.abort.abort()
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
    const handles = [...this.resumed.values()]
    this.resumed.clear()
    const results = await Promise.allSettled(handles.map(handle => handle.dispose()))
    const failures = results.flatMap(result => result.status === 'rejected' ? [result.reason] : [])
    if (failures.length > 0) throw new AggregateError(failures, 'arch-team supervisor failed to dispose resumed roots')
  }

  async stopSession(sessionId: SessionId): Promise<void> {
    const state = this.store.read(sessionId)
    const rootId = state ? SessionId(state.rootSessionId) : sessionId
    // Session archival stops the team but must not rewrite or clear a ledger
    // that the strict read path currently cannot use.
    this.reminders.delete(rootId)
    await this.markStopped(rootId)
    await this.stopTeam(rootId, true)
  }

  async forceReset(sessionId: SessionId): Promise<void> {
    const state = this.store.read(sessionId)
    if (!state) throw new Error(`Session ${sessionId}: arch-team state is unavailable`)
    const rootId = SessionId(state.rootSessionId)
    const root = this.store.read(rootId)
    if (root?.role !== 'architect') throw new Error(`Session ${rootId}: team root is not architect`)
    await this.clearWaitingState(rootId)
    await this.markStopped(rootId)
    this.cancelQuestions(rootId)
    this.clearMemberStopping(rootId)
    await this.stopAllLoops(rootId)
    await this.ledger.reset(rootId)
    await this.store.withTeamLock(rootId, tx => tx.update(rootId, current => {
      if (current?.role !== 'architect') throw new Error(`Team ${rootId}: missing architect state`)
      return { ...current, revision: current.revision + 1, activeTask: false, waitingUser: false }
    }))
    this.reminders.delete(rootId)
  }

  async stopTeam(rootId: SessionId, disposeRoot = false): Promise<void> {
    const children: Agent[] = []
    for (const agent of this.ctx.agents.list()) {
      if (agent.id === rootId) continue
      try {
        if (this.ctx.subagents.rootOf(agent).id !== rootId) continue
        children.push(agent)
        if (agent.status === 'running') agent.cancel({ kind: 'parent' })
      } catch (error: unknown) {
        this.ctx.logger.warn(`arch-team supervisor could not stop ${agent.id} for ${rootId}: ${String(error)}`)
      }
    }
    const idle = await Promise.allSettled(children.map(agent => agent.whenIdle()))
    const failures = idle.flatMap(result => result.status === 'rejected' ? [result.reason] : [])
    if (failures.length > 0) {
      throw new AggregateError(failures, `Team ${rootId}: failed to stop team agents`)
    }
    if (!disposeRoot) return
    const handle = this.resumed.get(rootId)
    if (!handle) return
    this.resumed.delete(rootId)
    await handle.dispose()
  }

  private async stopAllLoops(rootId: SessionId): Promise<void> {
    const state = this.store.read(rootId)
    const memberIds = new Set(state?.role === 'architect' && state.team.state === 'ready'
      ? Object.values(state.team.members).flatMap(member => member ? [member.childId] : [])
      : [])
    const agents = this.ctx.agents.list().filter(agent => {
      if (agent.id === rootId || memberIds.has(agent.id)) return true
      try {
        return this.ctx.subagents.rootOf(agent).id === rootId
      } catch {
        return false
      }
    })
    const failures: unknown[] = []
    for (const agent of agents) {
      try {
        // Cancel also clears pending inbox items when the agent is already idle.
        agent.cancel({ kind: 'hook', reason: 'arch-team generation stop' })
      } catch (error: unknown) {
        failures.push(error)
      }
    }
    const idle = await Promise.allSettled(agents.map(agent => agent.whenIdle()))
    for (const result of idle) {
      if (result.status === 'rejected') failures.push(result.reason)
    }
    if (failures.length > 0) {
      throw new AggregateError(failures, `Team ${rootId}: failed to stop all active loops`)
    }
  }

  private async markStopped(rootId: SessionId): Promise<void> {
    const state = this.store.read(rootId)
    if (state?.role !== 'architect' || state.activeTask !== true) return
    await this.store.withTeamLock(rootId, tx => tx.update(rootId, current => {
      if (current?.role !== 'architect') throw new Error(`Team ${rootId}: missing architect state`)
      return { ...current, revision: current.revision + 1, activeTask: false, waitingUser: false }
    }))
  }

  private async stopCorruptTeam(rootId: SessionId, error: Error): Promise<void> {
    let snapshot: unknown = null
    try {
      snapshot = this.ledger.read(rootId)
    } catch (readError: unknown) {
      snapshot = { unavailable: String(readError) }
    }
    this.ctx.logger.error(`arch-team corrupt ledger snapshot for ${rootId}: ${JSON.stringify(snapshot)}`)
    this.reminders.delete(rootId)
    try {
      await this.terminateTeam(rootId, () => this.ledger.reset(rootId), [
        'Supervisor 提醒',
        '',
        noticeOrigin,
        '',
        '团队账本完整性校验失败，本次团队工作已经终止。',
        `原因：${error.message}`,
        '所有运行中的团队 Agent 已经停止，团队账本已经恢复到空白状态，旧任务不会重放。',
        '',
        '请基于当前 Session 中已经确认的进度向用户说明：',
        '- 已经完成或确认的内容；',
        '- 尚未完成或无法确认的部分；',
        '- 本次团队工作已经停止。',
        '',
        '然后询问用户下一步要做什么。',
      ].join('\n'), 'Team ledger integrity failure')
    } catch (cleanupError: unknown) {
      this.ctx.logger.error(`arch-team corrupt team ${rootId}: ledger cleanup failed: ${String(cleanupError)}`)
    }
  }

  private async stopRuntimeFailedTeam(
    rootId: SessionId,
    role: WakeRole,
    sessionId: SessionId,
    error: unknown,
  ): Promise<void> {
    const detail = error instanceof Error ? error.message : String(error)
    this.ctx.logger.error(`arch-team member runtime recovery failed for ${role} ${sessionId} in ${rootId}: ${detail}`)
    await this.terminateTeam(rootId, () => this.ledger.settleTeam(rootId), [
      '这是插件注入的提醒，不是用户的输入。',
      `成员 ${role} 的运行时无法恢复，本次团队工作已经停止。`,
      `原因：${detail}`,
      '团队交互已经结清，本次不会自动重试，旧任务不会重放。',
      '',
      '请基于当前 Session 中已经确认的进度向用户说明，并询问用户下一步要做什么。',
    ].join('\n'), 'Team member runtime recovery failure')
  }

  private async stopReminderExhaustedTeam(rootId: SessionId, role: WakeRole): Promise<void> {
    const ledger = this.ledger.read(rootId)
    this.ctx.logger.error(`arch-team reminder limit snapshot for ${role} in ${rootId}: ${JSON.stringify(ledger)}`)
    await this.terminateTeam(rootId, () => this.ledger.settleTeam(rootId), [
      '这是插件注入的提醒，不是用户的输入。',
      `节点 ${role} 的连续提醒已经达到 ${maxConsecutiveReminders} 次，团队账本余额仍没有变化，本次团队工作已经停止。`,
      '团队交互已经结清，本次不会自动重试，旧任务不会重放。',
      '',
      '请基于当前 Session 中已经确认的进度向用户说明，并询问用户下一步要做什么。',
    ].join('\n'), 'Team supervisor reminder limit reached')
  }

  private async terminateTeam(
    rootId: SessionId,
    settleLedger: () => Promise<unknown>,
    text: string,
    summary: string,
  ): Promise<void> {
    await this.clearWaitingState(rootId)
    await this.markStopped(rootId)
    this.cancelQuestions(rootId)
    await this.stopAllLoops(rootId)
    try {
      await settleLedger()
    } finally {
      this.reminders.delete(rootId)
    }
    await this.notifyArchitect(rootId, text, summary)
  }

  private async notifyArchitect(rootId: SessionId, text: string, summary: string): Promise<void> {
    let root = this.ctx.agents.get(rootId)
    if (!root) {
      try {
        root = await this.ensureRoot(rootId)
      } catch (resumeError: unknown) {
        this.ctx.logger.error(`arch-team supervisor could not notify team ${rootId}: ${String(resumeError)}`)
        return
      }
    }
    root.steer(createUserMessage({
      content: [{ type: 'text', text }],
      source: {
        kind: 'arch-team-supervisor',
        form: 'notice',
        summary,
        rootSessionId: rootId,
      },
    }))
  }

  request(): void {
    if (this.disposed) return
    this.queued = true
    if (this.running) return
    queueMicrotask(() => { void this.drain() })
  }

  private async drain(): Promise<void> {
    if (this.running || this.disposed) return
    this.running = true
    try {
      while (this.queued && !this.disposed) {
        this.queued = false
        try {
          await this.patrol()
        } catch (error: unknown) {
          this.ctx.logger.error(`arch-team supervisor patrol failed: ${String(error)}`)
        }
      }
    } finally {
      this.running = false
    }
  }

  private async patrol(): Promise<void> {
    const archived = new Set(this.ctx.workspaceRegistry.archivedSessionIds)
    for (const [id, state] of this.store.entries()) {
      if (this.disposed) return
      if (archived.has(id)) continue
      if (state.role !== 'architect' || state.activeTask !== true || state.team.state !== 'ready') continue
      try {
        const rootId = SessionId(id)
        this.observeLedger(rootId)
        this.ledger.assertValid(rootId)
        await this.inspectTeam(rootId, state)
      } catch (error: unknown) {
        if (error instanceof LegacyLedgerError) {
          this.ctx.logger.error(`arch-team supervisor skipped legacy ledger ${id}: ${error.message}`)
          continue
        }
        if (error instanceof LedgerError) {
          this.ctx.logger.error(`arch-team supervisor stopped for invalid team ledger ${id}: ${error.message}`)
          await this.stopCorruptTeam(SessionId(id), error)
          continue
        }
        this.ctx.logger.error(`arch-team supervisor inspection failed for ${id}: ${String(error)}`)
      }
    }
  }

  private async inspectTeam(rootId: SessionId, state: ArchitectSnapshot): Promise<void> {
    this.ledger.assertValid(rootId)
    if (state.team.state !== 'ready') throw new Error(`Team ${rootId}: supervisor observed an unready team`)
    if (state.activeTask !== true || !this.hasTeamCredits(rootId)) return
    const root = await this.ensureRoot(rootId)
    await this.teams.ensureTeam(root, this.abort.signal)
    for (const role of wakeRoles) {
      if (this.disposed) return
      let sessionId = rootId
      if (role !== 'architect') {
        const member = state.team.members[role]
        if (!member) continue
        sessionId = SessionId(member.childId)
        if (this.memberStopping(rootId, sessionId)) continue
      }
      const agent = this.ctx.agents.get(sessionId)
      if (agent?.status === 'running') continue
      if (this.credits(rootId, role).length === 0) continue
      await this.wake(agent, root, rootId, role)
    }
  }

  private async ensureRoot(rootId: SessionId): Promise<Agent> {
    const live = this.ctx.agents.get(rootId)
    if (live) return live
    if (this.ctx.workspaceRegistry.archivedSessionIds.includes(rootId)) {
      throw new Error(`Team ${rootId}: supervisor cannot resume an archived root`)
    }
    const running = this.resuming.get(rootId)
    if (running) return running
    const resume = this.ctx.agents.resume({ resumeSessionId: rootId, signal: this.abort.signal }).then(async handle => {
      if (this.disposed || this.ctx.workspaceRegistry.archivedSessionIds.includes(rootId)) {
        await handle.dispose()
        throw new Error(`Team ${rootId}: supervisor stopped while resuming the root`)
      }
      this.resumed.set(rootId, handle)
      return handle.agent
    }).catch((error: unknown) => {
      const current = this.ctx.agents.get(rootId)
      if (current) return current
      throw error
    }).finally(() => {
      this.resuming.delete(rootId)
    })
    this.resuming.set(rootId, resume)
    return resume
  }

  private async wake(agent: Agent | undefined, root: Agent, rootId: SessionId, role: WakeRole): Promise<void> {
    const state = this.store.read(rootId)
    if (state?.role !== 'architect' || state.activeTask !== true || state.team.state !== 'ready') return
    if (this.ctx.workspaceRegistry.archivedSessionIds.includes(rootId)) return
    this.ledger.assertValid(rootId)
    const revision = this.ledger.read(rootId)?.balanceRevision ?? 0
    const current = this.credits(rootId, role)
    if (current.length === 0) return
    const prior = this.reminderCount(rootId, role, revision)
    if (role === 'architect') {
      if (!architectWakeAllowed(state)) return
      if (root.status !== 'idle') return
      if (root.inbox.nextTurn.length > 0 || root.inbox.nextStep.length > 0) return
      if (prior >= maxConsecutiveReminders) {
        await this.stopReminderExhaustedTeam(rootId, role)
        return
      }
      const text = this.notice(rootId, role, prior + 1)
      root.steer(createUserMessage({
        content: [{ type: 'text', text }],
        source: {
          kind: 'arch-team-supervisor',
          form: 'notice',
          summary: 'Open team interaction notice',
          rootSessionId: rootId,
        },
      }))
      this.recordReminder(rootId, role, revision)
      this.ctx.logger.info(`arch-team supervisor woke architect ${root.id} for team ${rootId}`)
      return
    }
    const member = state.team.members[role]
    if (!member) return
    const sessionId = SessionId(member.childId)
    // A live Agent object can outlive its host subagent runtime. Route every
    // specialist wake through the host runtime so ownership is restored or rejected.
    if (agent && this.hasRuntimeOwner(agent, root)) {
      if (agent.status !== 'idle') return
      if (agent.inbox.nextTurn.length > 0 || agent.inbox.nextStep.length > 0) return
    }
    if (prior >= maxConsecutiveReminders) {
      await this.stopReminderExhaustedTeam(rootId, role)
      return
    }
    const text = this.notice(rootId, role, prior + 1)
    let messageId: string
    try {
      messageId = await this.ctx.subagents.sendMessage(root, sessionId, [{ type: 'text', text }], {
        signal: this.abort.signal,
      })
    } catch (error: unknown) {
      if (this.abort.signal.aborted || this.disposed) throw error
      await this.stopRuntimeFailedTeam(rootId, role, sessionId, error)
      return
    }
    this.recordReminder(rootId, role, revision)
    this.ctx.logger.info(`arch-team supervisor restored and woke ${role} ${sessionId} for team ${rootId}: ${messageId}`)
  }

  private observeLedger(rootId: SessionId): void {
    const revision = this.ledger.read(rootId)?.balanceRevision ?? 0
    const current = this.reminders.get(rootId)
    if (current?.revision === revision) return
    this.reminders.delete(rootId)
  }

  private reminderCount(rootId: SessionId, role: WakeRole, revision: number): number {
    if ((this.ledger.read(rootId)?.balanceRevision ?? 0) !== revision) return 0
    const current = this.reminders.get(rootId)
    if (current?.revision !== revision) return 0
    return current.counts.get(role) ?? 0
  }

  private recordReminder(rootId: SessionId, role: WakeRole, revision: number): number {
    if ((this.ledger.read(rootId)?.balanceRevision ?? 0) !== revision) return 0
    let state = this.reminders.get(rootId)
    if (state?.revision !== revision) {
      state = { revision, counts: new Map() }
      this.reminders.set(rootId, state)
    }
    const count = (state.counts.get(role) ?? 0) + 1
    state.counts.set(role, count)
    if (count === maxConsecutiveReminders) {
      this.ctx.logger.error(
        `arch-team supervisor reminder limit reached for ${role} in ${rootId}: `
        + `${count} consecutive reminders without a ledger balance revision change`,
      )
    }
    return count
  }

  private hasRuntimeOwner(agent: Agent, root: Agent): boolean {
    try {
      return this.ctx.subagents.rootOf(agent) === root
    } catch {
      return false
    }
  }

  private notice(rootId: SessionId, role: WakeRole, attempt: number): string {
    const state = this.store.read(rootId)
    const ledger = this.ledger.read(rootId)
    const activeTask = state?.role === 'architect' && state.activeTask === true
    const waitingUser = state?.role === 'architect' && state.waitingUser === true
    return [
      'Supervisor 提醒',
      '',
      noticeOrigin,
      '',
      this.reminderTone(attempt),
      '',
      renderPersonalLedger({ role, ledger, activeTask, waitingUser }),
    ].join('\n')
  }

  private reminderTone(attempt: number): string {
    if (attempt <= 1) {
      return '第 1/3 次提醒：请核对下方个人账本中的开放交互，检查是否遗漏了应执行的工具、是否尚未完成应答；按账本与工具结果继续处理。'
    }
    if (attempt === 2) {
      return '第 2/3 次提醒：与上次提醒相比，账本余额没有变化，说明上次提醒后未产生有效结清。可能遗漏了操作、用错了工具，或调用被拒绝。请检查最近工具结果，不要重复无效动作，按个人账本选择正确的结清工具。'
    }
    return '第 3/3 次提醒（最后一次）：账本余额仍无变化。请停下来仔细思考，不要急于做决定；重新梳理谁在等谁、问题与任务的依赖关系、以及你的工具调用是否真正成功。如果下一次仍满足唤醒条件，Supervisor 将停止整个团队。'
  }

  private hasTeamCredits(rootId: SessionId): boolean {
    return this.ledger.entries(rootId).some(entry => entry.balance > 0 && wakeChannels.includes(entry.channel))
  }

  private credits(rootId: SessionId, role: WakeRole): LedgerEntry[] {
    const entries = this.ledger.entries(rootId).filter(entry => entry.node === role
      && wakeChannels.includes(entry.channel))
    // The commander is the team hub: a work credit may already be flowing
    // through an outstanding member task, so only its node net is actionable.
    if (role === 'commander') {
      const total = entries.reduce((sum, entry) => sum + entry.balance, 0)
      if (total <= 0) return []
    }
    return entries.filter(entry => entry.balance > 0)
  }
}
