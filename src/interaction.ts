import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import { SessionId, type UserMessage } from '@deepseek-ai/dsh-session'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { DeliveryKind, Interaction, Listener, Snapshot, UserRequest } from './state/schema.ts'
import type { StateStore } from './state/store.ts'
import type { TeamService } from './team.ts'
import { readRecovery, readReference, readyWaitResults, receivedMessageIds, renderInteraction, TeamDeliveryReceiptError, Transport } from './transport.ts'

type Team = Awaited<ReturnType<TeamService['contextOf']>>
type Handoff = 'work' | 'supplement' | 'ask' | 'reply' | 'report' | 'blocked'
type Caller = { agent: Agent; team: Team; exec: ToolRunContext }
type Answer = { questionInteractionId: string; content: string }
type Draft = Pick<Interaction, 'workId' | 'targetSessionId' | 'kind' | 'content' | 'parentInteractionId' | 'replyToInteractionId'>
  & { delivery?: DeliveryKind | undefined }

export class TeamError extends HarnessError {}

function requireWork(team: Team, workId: string | undefined, active = true) {
  const work = team.root.works?.find(work => work.workId === workId)
  if (!work) throw new TeamError(`Unknown team work ${workId ?? '(missing workId)'}`, 'ARCH_WORK_NOT_FOUND')
  if (active && work.endedAt !== undefined) throw new TeamError(`Team work ${work.workId} has ended`, 'ARCH_WORK_ENDED')
  return work
}

function requireRole(caller: Caller, ...roles: Team['role'][]): void {
  if (!roles.includes(caller.team.role)) throw new TeamError(`Operation is unavailable to ${caller.team.role}`, 'ARCH_ROLE_MISMATCH')
}

function requiredState(state: Snapshot | null): Snapshot {
  if (!state) throw new TeamError('Missing team Session state', 'ARCH_STATE_MISSING')
  return state
}

const isReport = (record: Interaction) => record.kind === 'result' || record.kind === 'failure'

export class Interactions {
  private readonly transport: Transport
  private readonly questions = new Map<string, { workId: string; waiter: PromiseWithResolvers<Answer> }>()

  constructor(private readonly ctx: Context, private readonly store: StateStore, private readonly teams: TeamService) {
    this.transport = new Transport(ctx)
  }

  async handoff(exec: ToolRunContext, input: { kind: Handoff; content: string; workId?: string | undefined;
    replyToInteractionId?: string | undefined; parentInteractionId?: string | undefined }) {
    const receipt = await this.sendAfterCommit(exec, async caller => {
      const { role, rootId, members } = caller.team
      requireRole(caller, 'architect', 'commander')
      const kinds = role === 'architect' ? ['work', 'supplement', 'ask', 'reply'] : ['ask', 'reply', 'report', 'blocked']
      if (!kinds.includes(input.kind)) throw new TeamError(`${role} cannot send ${input.kind}`, 'ARCH_ROLE_MISMATCH')
      const targetSessionId = role === 'architect' ? members.commander.childId : rootId
      const workId = input.kind === 'work' ? randomUUID() : requireWork(caller.team, input.workId).workId
      if (input.kind === 'work' && input.workId !== undefined) throw new TeamError('New work receives a new workId', 'ARCH_BAD_REFERENCE')
      const draft: Draft = { workId, targetSessionId, kind: input.kind, content: input.content }
      await this.validateParent(caller, workId, input.parentInteractionId)
      if (input.parentInteractionId !== undefined) draft.parentInteractionId = input.parentInteractionId
      if (input.kind === 'reply') {
        const ask = await this.find(targetSessionId, input.replyToInteractionId)
        if (ask.kind !== 'ask' || ask.targetSessionId !== caller.agent.id || ask.workId !== workId) {
          throw new TeamError(`Question ${ask.interactionId} does not belong to this handoff`, 'ARCH_BAD_REFERENCE')
        }
        this.assertOutstanding(caller, ask.interactionId)
        draft.replyToInteractionId = ask.interactionId
      } else if (input.replyToInteractionId !== undefined) {
        throw new TeamError('replyToInteractionId identifies a question being answered', 'ARCH_BAD_REFERENCE')
      }
      return draft
    })
    await this.triggerListeners(exec, receipt.workId, receipt.interactionId)
    return receipt
  }

  async delegate(exec: ToolRunContext, input: { workId: string; target: 'explorer' | 'executor' | 'reviewer'; delivery: DeliveryKind; work: string; parentInteractionId?: string | undefined }) {
    const receipt = await this.sendAfterCommit(exec, async caller => {
      requireRole(caller, 'commander')
      const workId = requireWork(caller.team, input.workId).workId
      await this.validateParent(caller, workId, input.parentInteractionId)
      return { workId, kind: 'delegate', delivery: input.delivery, targetSessionId: caller.team.members[input.target].childId,
        content: input.work, parentInteractionId: input.parentInteractionId }
    })
    await this.triggerListeners(exec, receipt.workId, receipt.interactionId)
    return receipt
  }

  async report(exec: ToolRunContext, input: { interactionId: string; kind: 'question' | 'result' | 'failure'; content: string }) {
    const questionId = randomUUID()
    const waiter = input.kind === 'question' ? Promise.withResolvers<Answer>() : undefined
    if (waiter) void waiter.promise.catch(() => undefined)
    const abort = () => waiter?.reject(exec.signal.reason)
    exec.signal.addEventListener('abort', abort, { once: true })
    try {
      const receipt = await this.sendAfterCommit(exec, async caller => {
        requireRole(caller, 'explorer', 'executor', 'reviewer')
        const targetSessionId = caller.team.members.commander.childId
        const original = await this.find(targetSessionId, input.interactionId)
        if (original.kind !== 'delegate' || original.targetSessionId !== caller.agent.id) {
          throw new TeamError(`Delegation ${input.interactionId} belongs to a different member`, 'ARCH_BAD_REFERENCE')
        }
        const work = requireWork(caller.team, original.workId, input.kind === 'question')
        const prior = caller.team.role === 'architect' ? [] : this.store.read(caller.agent.session)?.interactions ?? []
        if (prior.some(record => isReport(record) && record.parentInteractionId === original.interactionId)) {
          throw new TeamError(`Delegation ${input.interactionId} already has a report`, 'ARCH_DUPLICATE_RESULT')
        }
        if (waiter) this.questions.set(questionId, { workId: work.workId, waiter })
        return { workId: work.workId, kind: input.kind, targetSessionId, content: input.content, parentInteractionId: original.interactionId }
      }, questionId)
      await this.triggerListeners(exec, receipt.workId, receipt.interactionId)
      if (!waiter) return { accepted: true as const, reportInteractionId: receipt.interactionId }
      exec.signal.throwIfAborted()
      return await waiter.promise
    } finally {
      this.questions.delete(questionId)
      exec.signal.removeEventListener('abort', abort)
    }
  }

  async replyToMember(exec: ToolRunContext, input: { interactionId: string; content: string }) {
    const { value } = await this.locked(exec, async (caller, tx) => {
      requireRole(caller, 'commander')
      const question = (await this.peerRecords(caller)).find(record => record.interactionId === input.interactionId)
      if (question?.kind !== 'question') throw new TeamError(`Unknown member question ${input.interactionId}`, 'ARCH_BAD_REFERENCE')
      const work = requireWork(caller.team, question.workId, false)
      this.assertOutstanding(caller, question.interactionId)
      const record = this.build(caller, { workId: question.workId, targetSessionId: question.senderSessionId,
        kind: 'member_reply', content: input.content, replyToInteractionId: question.interactionId }, randomUUID(), 'recorded')
      await tx.update(caller.agent.session, state => this.append(requiredState(state), record))
      return { record, active: work.endedAt === undefined }
    })
    if (value.active) {
      const question = this.questions.get(input.interactionId)
      if (question) question.waiter.resolve({ questionInteractionId: input.interactionId, content: input.content })
    }
    await this.triggerListeners(exec, value.record.workId, value.record.interactionId)
    return { accepted: true as const, interactionId: value.record.interactionId }
  }

  async wait(exec: ToolRunContext, input: { workId: string; interactionId: string; until: Listener['until'] }) {
    const { value } = await this.locked(exec, async (caller, tx) => {
      requireRole(caller, 'architect', 'commander')
      requireWork(caller.team, input.workId)
      const state = requiredState(tx.read(caller.agent.session))
      const original = state.interactions?.find(record => record.interactionId === input.interactionId && record.workId === input.workId)
      if (!original || (input.until === 'reply' && original.kind !== 'ask')
        || ((input.until === 'member_outcome') !== (original.kind === 'delegate'))) {
        throw new TeamError(`Invalid wait for ${input.interactionId}`, 'ARCH_BAD_REFERENCE')
      }
      if (original.deliveryState === 'failed' || original.deliveryState === 'unknown') {
        throw new TeamError(`Delivery for ${original.interactionId}: ${original.error}`, 'ARCH_DELIVERY_UNCONFIRMED')
      }
      const existing = state.listeners?.find(listener => listener.interactionId === original.interactionId
        && listener.until === input.until && listener.status === 'active')
      const listener: Listener = existing ?? { ...input, listenerId: randomUUID(), sessionId: caller.agent.id, peerSessionId: original.targetSessionId,
        registeredTurn: this.currentTurn(caller.agent), registeredAfter: original.createdAt, status: 'active' }
      const peer = await this.teams.read(SessionId(listener.peerSessionId))
      if (!peer) throw new TeamError(`Missing team peer ${listener.peerSessionId}`, 'ARCH_STATE_MISSING')
      const outcome = peer.interactions?.find(record => this.matches(listener, record, caller.agent.id)
        && (!state.received?.includes(record.interactionId) || listener.until !== 'handoff'))
      if (outcome) {
        if (!existing) await tx.update(caller.agent.session, () => ({ ...state, revision: state.revision + 1,
          listeners: [...state.listeners ?? [], { ...listener, status: 'triggered' as const,
            triggerReason: `Matched existing ${outcome.kind} ${outcome.interactionId}`, triggeredAt: Date.now(),
            ...(outcome.messageId === undefined ? {} : { messageId: outcome.messageId }) }] }))
        return { state: 'ready' as const, interactionId: outcome.interactionId, listenerId: listener.listenerId,
          outcome: { kind: outcome.kind, content: outcome.content } }
      }
      if (!existing) await tx.update(caller.agent.session, () => ({ ...state, revision: state.revision + 1,
        listeners: [...state.listeners ?? [], listener] }))
      return { state: 'waiting' as const, listenerId: listener.listenerId }
    })
    if (value.state === 'waiting') exec.concludeTurn()
    return value
  }

  async requestUser(exec: ToolRunContext, input: { question: string; workId?: string | undefined; parentInteractionId?: string | undefined }) {
    const { value } = await this.locked(exec, async (caller, tx) => {
      requireRole(caller, 'architect')
      if (input.workId) requireWork(caller.team, input.workId)
      await this.validateParent(caller, input.workId, input.parentInteractionId)
      const request: UserRequest = { question: input.question, requestId: randomUUID(), registeredTurn: this.currentTurn(caller.agent),
        ...(input.workId !== undefined ? { workId: input.workId } : {}),
        ...(input.parentInteractionId !== undefined ? { parentInteractionId: input.parentInteractionId } : {}) }
      await tx.update(caller.agent.session, state => {
        if (state?.role !== 'architect') throw new TeamError('Missing architect state', 'ARCH_STATE_MISSING')
        return { ...state, revision: state.revision + 1, userRequests: [...state.userRequests ?? [], request],
          listeners: [...state.listeners ?? [], {
            listenerId: randomUUID(), sessionId: caller.agent.id, workId: input.workId ?? request.requestId,
            interactionId: request.requestId, peerSessionId: caller.agent.id, until: 'user_request',
            registeredTurn: request.registeredTurn, registeredAfter: Date.now(), status: 'active',
          }] }
      })
      return request
    })
    exec.concludeTurn()
    return { state: 'waiting_user' as const, requestId: value.requestId, question: value.question }
  }

  async recordUserReply(exec: ToolRunContext, input: { requestId: string; answer: string; userMessageId?: string | undefined }) {
    await this.locked(exec, async (caller, tx) => {
      requireRole(caller, 'architect')
      const request = caller.team.root.userRequests?.find(request => request.requestId === input.requestId)
      if (!request || request.answer !== undefined) throw new TeamError(`Unknown or answered request ${input.requestId}`, 'ARCH_BAD_REFERENCE')
      if (request.workId) requireWork(caller.team, request.workId)
      const { openTurnStartSeq, lastTurn } = this.ctx.agents.turnBoundaryOf(caller.agent.session)
      const messages = caller.agent.session.snapshotEvents().flatMap(event => event.type === 'user/message'
        && openTurnStartSeq !== null && event.seq > openTurnStartSeq && event.data.source.kind === 'user'
        && (input.userMessageId === undefined || event.data.id === input.userMessageId) ? [event.data] : [])
      if (lastTurn <= request.registeredTurn || messages.length !== 1 || !messages[0]) {
        throw new TeamError(`Request ${input.requestId} requires one identifiable user reply in this turn`, 'ARCH_BAD_REFERENCE')
      }
      const userMessageId = messages[0].id
      await tx.update(caller.agent.session, state => {
        if (state?.role !== 'architect') throw new TeamError('Missing architect state', 'ARCH_STATE_MISSING')
        const userRequests = state.userRequests?.map(item => item.requestId === input.requestId ? { ...item, answer: input.answer, userMessageId } : item) ?? []
        return { ...state, revision: state.revision + 1, userRequests, listeners: (state.listeners ?? []).map(listener =>
          listener.until === 'user_request' && listener.interactionId === input.requestId && listener.status === 'active'
            ? { ...listener, status: 'triggered' as const, triggerReason: `Matched user reply ${userMessageId}`,
              triggeredAt: Date.now(), messageId: userMessageId, consumedAt: Date.now() }
            : listener) }
      })
    })
    return { state: 'answered' as const, requestId: input.requestId }
  }

  async finish(exec: ToolRunContext, workId: string) {
    const { value } = await this.locked(exec, async caller => {
      requireRole(caller, 'architect')
      requireWork(caller.team, workId)
      return caller.team
    })
    await this.endWork(value, workId, 'finished')
    return { accepted: true as const, workId }
  }

  async stop(exec: ToolRunContext, input: { workId?: string | undefined; reason: string }) {
    const { value: { team, workIds } } = await this.locked(exec, async caller => {
      requireRole(caller, 'architect')
      const active = (caller.team.root.works ?? []).filter(work => work.endedAt === undefined)
      const workIds = input.workId === undefined ? active.map(work => work.workId)
        : [requireWork(caller.team, input.workId).workId]
      return { team: caller.team, workIds }
    })
    for (const workId of workIds) await this.endWork(team, workId, 'stopped')
    return { accepted: true as const, workIds, reason: input.reason }
  }

  private async endWork(team: Team, workId: string, stopReason: 'finished' | 'stopped' | 'archived'): Promise<void> {
    const memberIds = [team.rootId, ...Object.values(team.members).map(member => member.childId)]
    await this.store.withTeamLock(team.rootId, async tx => {
      for (const id of memberIds) {
        const snapshot = tx.read(SessionId(id))
        if (!snapshot) continue
        await tx.update(SessionId(id), previous => {
          const state = requiredState(previous)
          const listeners = state.listeners?.map(listener => listener.workId === workId && listener.status === 'active'
            ? { ...listener, status: 'cancelled' as const, cancelledAt: Date.now() } : listener)
          if (state.role !== 'architect') {
            return { ...state, revision: state.revision + 1, ...(listeners ? { listeners } : {}) }
          }
          return {
            ...state, revision: state.revision + 1,
            ...(listeners ? { listeners } : {}),
            works: state.works?.map(work => work.workId === workId && work.endedAt === undefined
              ? { ...work, endedAt: Date.now(), stopReason } : work) ?? [],
            recoveries: state.recoveries?.filter(item => item.workId !== workId) ?? [],
          }
        })
      }
    })
    for (const question of this.questions.values()) {
      if (question.workId === workId) question.waiter.reject(new TeamError(`Team work ${workId} has ended`, 'ARCH_WORK_ENDED'))
    }
    for (const id of memberIds) {
      const agent = this.ctx.agents.get(SessionId(id))
      if (!agent) continue
      for (const message of [...agent.inbox.nextTurn, ...agent.inbox.nextStep]) {
        const reference = readReference(message) ?? readRecovery(message)
        if (reference?.rootId === team.rootId && reference.workId === workId) agent.inbox.remove(message.id)
      }
    }
  }

  async stopArchivedWork(rootId: SessionId): Promise<string[]> {
    const { stopped, memberIds } = await this.store.withTeamLock(rootId, async tx => {
      const state = tx.read(rootId)
      if (state?.role !== 'architect') return { stopped: [] as string[], memberIds: [rootId] }
      const active = (state.works ?? []).filter(work => work.endedAt === undefined)
      const memberIds = [rootId, ...Object.values(state.team.members).map(member => SessionId(member.childId))]
      for (const id of memberIds) {
        if (!tx.read(id)) continue
        await tx.update(id, previous => {
          const current = requiredState(previous)
          const listeners = current.listeners?.map(listener => listener.status === 'active'
            ? { ...listener, status: 'cancelled' as const, cancelledAt: Date.now() } : listener)
          return { ...current, revision: current.revision + 1, ...(listeners ? { listeners } : {}) }
        })
      }
      if (active.length === 0) return { stopped: [] as string[], memberIds }
      await tx.update(rootId, previous => {
        const current = requiredState(previous)
        if (current.role !== 'architect') throw new TeamError('Missing architect state', 'ARCH_STATE_MISSING')
        return { ...current, revision: current.revision + 1,
          works: current.works?.map(work => work.endedAt === undefined
            ? { ...work, endedAt: Date.now(), stopReason: 'archived' as const } : work) ?? [],
          recoveries: [],
        }
      })
      return { stopped: active.map(work => work.workId), memberIds }
    })
    for (const question of this.questions.values()) {
      if (stopped.includes(question.workId)) question.waiter.reject(new TeamError('Team work stopped by archive', 'ARCH_WORK_ENDED'))
    }
    for (const id of memberIds) {
      const agent = this.ctx.agents.get(SessionId(id))
      if (!agent) continue
      for (const message of [...agent.inbox.nextTurn, ...agent.inbox.nextStep]) {
        const reference = readReference(message) ?? readRecovery(message)
        if (reference?.rootId === rootId) agent.inbox.remove(message.id)
      }
    }
    return stopped
  }

  async status(exec: ToolRunContext, workId?: string) {
    const { value } = await this.locked(exec, async caller => {
      const rows = [...this.store.read(caller.agent.session)?.interactions ?? [], ...await this.peerRecords(caller)]
      const interactions = rows.filter(record => !workId || record.workId === workId).map(record => ({
        workId: record.workId, interactionId: record.interactionId, kind: record.kind, content: record.content,
        deliveryState: record.deliveryState, ...(record.error ? { error: record.error } : {}),
      }))
      const visible = new Set(interactions.map(record => record.workId))
      const coordination = caller.team.role === 'architect' || caller.team.role === 'commander'
      const works = (caller.team.root.works ?? []).filter(work => (!workId || workId === work.workId) && (coordination || visible.has(work.workId)))
        .map(({ workId, startedAt, endedAt }) => ({ workId, startedAt, endedAt: endedAt ?? null }))
      const userRequests = caller.team.role === 'architect' ? (caller.team.root.userRequests ?? []).filter(request => !workId || request.workId === workId)
        .map(({ requestId, question, workId, parentInteractionId, answer }) => ({ requestId, question,
          workId: workId ?? null, parentInteractionId: parentInteractionId ?? null, answer: answer ?? null,
          state: answer !== undefined ? 'answered' : works.some(work => work.workId === workId && work.endedAt !== null) ? 'cancelled' : 'pending',
        })) : []
      return { works, interactions, members: Object.entries(caller.team.members).map(([role, member]) => ({
        role, sessionId: member.childId, status: this.ctx.agents.get(SessionId(member.childId))?.status ?? 'inactive',
      })), userRequests,
      listeners: (this.store.read(caller.agent.session)?.listeners ?? []).filter(listener =>
        works.some(work => work.workId === listener.workId && work.endedAt === null)).map(listener => ({
          listenerId: listener.listenerId, workId: listener.workId, interactionId: listener.interactionId,
          until: listener.until, status: listener.status, triggeredAt: listener.triggeredAt ?? null,
        })),
    }
    })
    return value
  }

  async admit(agent: Agent, messages: UserMessage[]): Promise<UserMessage[]> {
    if (!messages.some(message => readReference(message) || readRecovery(message) || message.source.kind === 'subagent-settled')) return messages
    const rootId = this.teams.rootIdOf(agent)
    return this.store.withTeamLock(rootId, async tx => {
      const team = await this.teams.contextOf(agent)
      const state = requiredState(tx.read(agent.session))
      const seenMessages = receivedMessageIds(agent)
      const waitResults = new Set(readyWaitResults(agent.session.snapshotEvents()).values())
      const accepted: UserMessage[] = []
      const recoveryKeys = new Set<string>()
      for (const event of agent.session.snapshotEvents()) {
        if (event.type !== 'agent/inbox/spliced') continue
        for (const input of event.data.inserted) {
          if (!seenMessages.has(input.id)) continue
          const reference = readRecovery(input)
          const notice = team.root.recoveries?.find(notice => notice.recoveryId === reference?.recoveryId)
          if (notice) recoveryKeys.add(`${notice.interactionId}:${notice.targetTurn}:${notice.purpose}`)
        }
      }
      for (const message of messages) {
        const source = message.source
        if (source.kind === 'subagent-settled'
          && Object.values(team.members).some(member => member.childId === source.senderSessionId)) continue
        const recovery = readRecovery(message)
        if (recovery) {
          const notice = team.root.recoveries?.find(notice => notice.recoveryId === recovery.recoveryId && notice.workId === recovery.workId)
          if (recovery.rootId !== rootId || notice?.targetSessionId !== agent.id || (notice.messageId && notice.messageId !== message.id)) {
            throw new TeamError(`Invalid recovery notice ${recovery.recoveryId}`, 'ARCH_BAD_REFERENCE')
          }
          if (requireWork(team, notice.workId, false).endedAt !== undefined || seenMessages.has(message.id)) continue
          const original = await this.find(notice.ownerSessionId, notice.interactionId)
          const recoveryKey = `${notice.interactionId}:${notice.targetTurn}:${notice.purpose}`
          if (recoveryKeys.has(recoveryKey)) continue
          if (notice.purpose === 'deliver' && (state.received?.includes(original.interactionId) || waitResults.has(original.interactionId))) continue
          if (messages.some(input => readReference(input)?.interactionId === notice.interactionId)) continue
          recoveryKeys.add(recoveryKey)
          accepted.push({ ...message, content: [{ type: 'text', text:
            `Team recovery for workId: ${notice.workId}\nInteraction: ${notice.interactionId} (${original.kind})\n${notice.reason}\n\n${original.content}` }] })
          continue
        }
        const reference = readReference(message)
        if (!reference) { accepted.push(message); continue }
        if (reference.rootId !== rootId) throw new TeamError('Cross-team input', 'ARCH_BAD_REFERENCE')
        const record = await this.find(reference.senderId, reference.interactionId)
        if (record.targetSessionId !== agent.id || record.workId !== reference.workId || record.attemptId !== reference.attemptId
          || (record.messageId && record.messageId !== message.id)) {
          throw new TeamError(`Invalid delivery for ${record.interactionId}`, 'ARCH_BAD_REFERENCE')
        }
        if (requireWork(team, record.workId, false).endedAt !== undefined || seenMessages.has(message.id)
          || waitResults.has(record.interactionId)
          || state.received?.includes(record.interactionId)) continue
        accepted.push(renderInteraction(message, record))
      }
      return accepted
    })
  }

  async observeInput(agent: Agent, message: UserMessage): Promise<void> {
    if (message.source.kind !== 'agent-message' && message.source.kind !== 'arch-team-recovery') return
    const insertion = agent.session.snapshotEvents().flatMap(event => event.type === 'agent/inbox/spliced' ? event.data.inserted : [])
      .find(input => input.id === message.id)
    const reference = insertion && readReference(insertion)
    if (reference) {
      await this.observeReceipt(agent, SessionId(reference.rootId), reference.interactionId, reference.senderId)
      return
    }
    const recovered = insertion && readRecovery(insertion)
    if (!recovered) return
    const root = await this.store.withTeamLock(recovered.rootId, () => this.teams.read(recovered.rootId))
    const notice = root?.role === 'architect' ? root.recoveries?.find(notice => notice.recoveryId === recovered.recoveryId) : undefined
    if (!notice || notice.targetSessionId !== agent.id) return
    const record = await this.store.withTeamLock(recovered.rootId, () => this.find(notice.ownerSessionId, notice.interactionId))
    if (record.targetSessionId === agent.id) {
      await this.observeReceipt(agent, recovered.rootId, record.interactionId, record.senderSessionId)
    }
  }

  async observeWaitResult(agent: Agent, callId: string): Promise<void> {
    const id = readyWaitResults(agent.session.snapshotEvents()).get(callId)
    if (id === undefined || this.ctx.agents.get(agent.id) !== agent) return
    const rootId = this.teams.rootIdOf(agent)
    const peer = await this.store.withTeamLock(rootId, async () => {
      const team = await this.teams.contextOf(agent)
      const records = await this.peerRecords({ agent, team })
      return records.find(record => record.interactionId === id)?.senderSessionId
    })
    if (peer === undefined) throw new TeamError(`Missing source for wait outcome ${id}`, 'ARCH_BAD_REFERENCE')
    await this.observeReceipt(agent, rootId, id, peer)
  }

  private async observeReceipt(agent: Agent, rootId: SessionId, id: string, senderId: string): Promise<void> {
    await this.store.withTeamLock(rootId, async tx => {
      if (this.ctx.agents.get(agent.id) !== agent) return
      const state = requiredState(tx.read(agent.session))
      if (state.received?.includes(id)) return
      const record = await this.find(senderId, id)
      await tx.update(agent.session, () => ({ ...state, revision: state.revision + 1,
        received: [...state.received ?? [], record.interactionId],
        listeners: (state.listeners ?? []).map(listener => listener.status === 'active'
          && (listener.until === 'user_request' ? listener.interactionId === record.replyToInteractionId
            : this.matches(listener, record, agent.id))
          ? { ...listener, status: 'triggered' as const, triggerReason: `Matched ${record.kind} ${record.interactionId}`,
            triggeredAt: Date.now(), ...(record.messageId === undefined ? {} : { messageId: record.messageId }) }
          : listener) }))
    })
  }

  dispose(): void {
    for (const question of this.questions.values()) question.waiter.reject(new TeamError('Team plugin unloaded', 'ARCH_STOPPED'))
    this.questions.clear()
  }

  hasQuestionWaiter(id: string): boolean { return this.questions.has(id) }

  private async triggerListeners(exec: ToolRunContext, workId: string, interactionId: string): Promise<void> {
    const agent = exec.agent
    if (!agent) throw new TeamError('Tool call has no Agent', 'ARCH_BAD_CALL')
    const rootId = this.teams.rootIdOf(agent)
    await this.store.withTeamLock(rootId, async tx => {
      const record = await this.findByInteraction(workId, interactionId)
      const targetId = SessionId(record.targetSessionId)
      const state = requiredState(tx.read(targetId))
      if (state.role !== 'architect' && state.role !== 'commander') return
      const matches = (state.listeners ?? []).filter(listener => listener.status === 'active' && this.matches(listener, record, record.targetSessionId))
      if (matches.length === 0) return
      if (matches.length > 1) throw new TeamError(`Multiple active listeners match ${record.interactionId}`, 'ARCH_LISTENER_CONFLICT')
      const listener = matches[0]!
      await tx.update(targetId, current => {
        const found = requiredState(current)
        return { ...found, revision: found.revision + 1, listeners: (found.listeners ?? []).map(item => item.listenerId === listener.listenerId
          ? { ...item, status: 'triggered' as const, triggerReason: `Matched ${record.kind} ${record.interactionId}`,
            triggeredAt: Date.now(), ...(record.messageId === undefined ? {} : { messageId: record.messageId }) } : item) }
      })
    })
  }

  private async findByInteraction(workId: string, interactionId: string): Promise<Interaction> {
    for (const [, state] of this.store.entries()) {
      const record = state.interactions?.find(item => item.workId === workId && item.interactionId === interactionId)
      if (record) return record
    }
    throw new TeamError(`Unknown interaction ${interactionId}`, 'ARCH_BAD_REFERENCE')
  }

  private currentTurn(agent: Agent): number {
    const turn = this.ctx.agents.turnBoundaryOf(agent.session)
    if (turn.openTurnStartSeq === null) throw new TeamError('Tool must execute in a team turn', 'ARCH_BAD_CALL')
    return turn.lastTurn
  }

  private async locked<T>(exec: ToolRunContext, run: (caller: Caller, tx: Parameters<Parameters<StateStore['withTeamLock']>[1]>[0]) => Promise<T>) {
    const { agent } = exec
    if (!agent) throw new TeamError('Tool call has no Agent', 'ARCH_BAD_CALL')
    const rootId = this.teams.rootIdOf(agent)
    return this.store.withTeamLock(rootId, async tx => {
      exec.signal.throwIfAborted()
      const caller = { agent, team: await this.teams.contextOf(agent), exec }
      return { caller, value: await run(caller, tx) }
    })
  }

  private async sendAfterCommit(exec: ToolRunContext, prepare: (caller: Caller) => Promise<Draft>, id = randomUUID()) {
    const { caller, value } = await this.locked(exec, async (caller, tx) => {
      const draft = await prepare(caller)
      const ended = caller.team.root.works?.some(work => work.workId === draft.workId && work.endedAt !== undefined) === true
      const record = this.build(caller, draft, id, ended ? 'recorded' : 'dispatching')
      await tx.update(caller.agent.session, state => this.append(requiredState(state), record))
      return record
    })
    const { agent, team } = caller
    if (value.deliveryState === 'dispatching') {
      let messageId: string
      try {
        const fresh = await this.store.withTeamLock(team.rootId, () => this.teams.contextOf(agent))
        if (requireWork(fresh, value.workId, false).endedAt !== undefined) {
          await this.recordDelivery(agent, team.rootId, value.interactionId, { deliveryState: 'recorded' })
          return { workId: value.workId, interactionId: value.interactionId }
        }
        messageId = await this.transport.send(agent, team.rootId, value, exec.signal)
      } catch (cause) {
        const failure = cause instanceof Error ? cause.message : String(cause)
        const unknown = cause instanceof TeamDeliveryReceiptError
        await this.recordDelivery(agent, team.rootId, value.interactionId, {
          deliveryState: unknown ? 'unknown' : 'failed', error: failure,
        })
        throw new TeamError(`Work ${value.workId}, interaction ${value.interactionId}: ${failure}`,
          unknown ? 'ARCH_DELIVERY_UNCONFIRMED' : 'ARCH_DELIVERY_FAILED', { cause })
      }
      await this.recordDelivery(agent, team.rootId, value.interactionId, { deliveryState: 'accepted', messageId })
    }
    return { workId: value.workId, interactionId: value.interactionId }
  }

  private recordDelivery(agent: Agent, rootId: SessionId, id: string, patch: Partial<Interaction>) {
    return this.store.withTeamLock(rootId, tx => tx.update(agent.session, previous => {
      const state = requiredState(previous)
      return { ...state, revision: state.revision + 1, interactions: state.interactions?.map(record =>
        record.interactionId === id ? { ...record, ...patch } : record) ?? [] }
    }))
  }

  private build(caller: Caller, draft: Draft, interactionId: string, deliveryState: Interaction['deliveryState']): Interaction {
    if (!draft.content.trim()) throw new TeamError('Interaction content is required', 'ARCH_BAD_CALL')
    const { parentInteractionId, replyToInteractionId, ...required } = draft
    return { ...required, ...(parentInteractionId !== undefined ? { parentInteractionId } : {}),
      ...(replyToInteractionId !== undefined ? { replyToInteractionId } : {}),
      interactionId, callId: caller.exec.callId, senderSessionId: caller.agent.id, attemptId: randomUUID(), createdAt: Date.now(), deliveryState }
  }

  private append(state: Snapshot, record: Interaction): Snapshot {
    const update = { revision: state.revision + 1, interactions: [...state.interactions ?? [], record] }
    if (state.role === 'architect' && record.kind === 'work') {
      return { ...state, ...update, works: [...state.works ?? [], { workId: record.workId, startedAt: record.createdAt }] }
    }
    return { ...state, ...update }
  }

  private async find(sessionId: string, interactionId: string | undefined): Promise<Interaction> {
    const state = await this.teams.read(SessionId(sessionId))
    const record = state?.interactions?.find(record => record.interactionId === interactionId)
    if (!record) throw new TeamError(`Unknown interaction ${interactionId ?? '(missing interactionId)'} in Session ${sessionId}`, 'ARCH_BAD_REFERENCE')
    return record
  }

  private async peerRecords(caller: Pick<Caller, 'agent' | 'team'>): Promise<Interaction[]> {
    const ids = caller.team.role === 'commander' ? [caller.team.rootId, ...Object.values(caller.team.members).map(member => member.childId)]
      : [caller.team.members.commander.childId]
    const peers = await Promise.all(ids.filter(id => id !== caller.agent.id).map(id => this.teams.read(SessionId(id))))
    return peers.flatMap(state => state?.interactions?.filter(record => record.targetSessionId === caller.agent.id) ?? [])
  }

  private assertOutstanding(caller: Caller, interactionId: string): void {
    if (this.store.read(caller.agent.session)?.interactions?.some(record => record.replyToInteractionId === interactionId)) {
      throw new TeamError(`Question ${interactionId} already has a reply`, 'ARCH_DUPLICATE_RESULT')
    }
  }

  private async validateParent(caller: Caller, workId: string | undefined, parent: string | undefined): Promise<void> {
    if (parent === undefined) return
    const candidates = [...this.store.read(caller.agent.session)?.interactions ?? [], ...await this.peerRecords(caller)]
    if (!candidates.some(record => record.interactionId === parent && record.workId === workId)) {
      throw new TeamError(`Interaction ${parent} does not belong to work ${workId}`, 'ARCH_BAD_REFERENCE')
    }
  }

  private matches(listener: Listener, record: Interaction, receiver: string): boolean {
    if (record.workId !== listener.workId || record.senderSessionId !== listener.peerSessionId || record.targetSessionId !== receiver) return false
    if (listener.until === 'reply') return record.kind === 'reply' && record.replyToInteractionId === listener.interactionId
    if (listener.until === 'member_outcome') return isReport(record) && record.parentInteractionId === listener.interactionId
    return ['work', 'supplement', 'ask', 'reply', 'report', 'blocked'].includes(record.kind) && record.createdAt >= listener.registeredAfter
  }
}
