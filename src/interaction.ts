import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import { SessionId, type Session, type UserMessage } from '@deepseek-ai/dsh-session'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { DeliveryKind, Interaction, Listener, Snapshot, UserRequest } from './state/schema.ts'
import { USER_PEER_KEY } from './state/schema.ts'
import { credit, debit, unsettled } from './state/ledger.ts'
import type { StateStore } from './state/store.ts'
import type { TeamService } from './team.ts'
import { readLedger, readLedgerRelay, readRecovery, readReference, readyWaitResults, receivedMessageIds, relayAsRecovery,
  renderInteraction, TeamDeliveryReceiptError, Transport } from './transport.ts'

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
      // Accounting point 5 (§6.5.2): commander → member `member_reply`.
      await this.appendWithDebit(tx, caller.agent.session, record, record.targetSessionId)
      return { agent: caller.agent, rootId: caller.team.rootId, record, active: work.endedAt === undefined }
    })
    if (value.active) {
      const question = this.questions.get(input.interactionId)
      if (question) question.waiter.resolve({ questionInteractionId: input.interactionId, content: input.content })
    }
    try {
      const messageId = await this.transport.send(value.agent, value.rootId, value.record, exec.signal)
      await this.recordDelivery(value.agent, value.rootId, value.record.interactionId, { deliveryState: 'accepted', messageId })
    } catch (cause) {
      const failure = cause instanceof Error ? cause.message : String(cause)
      const unknown = cause instanceof TeamDeliveryReceiptError
      await this.recordDelivery(value.agent, value.rootId, value.record.interactionId, {
        deliveryState: unknown ? 'unknown' : 'failed', error: failure,
      })
      throw new TeamError(`Interaction ${value.record.interactionId}: ${failure}`,
        unknown ? 'ARCH_DELIVERY_UNCONFIRMED' : 'ARCH_DELIVERY_FAILED', { cause })
    }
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
        // Carrier interaction (design §6.5.2 "必须补齐的载体"): accounting point 6
        // needs a real interaction to hang off, so the architect → user send now
        // records one. `workId` falls back to the requestId when no work is named.
        //
        // NEW CONVENTION — do not "fix" this into a fresh randomUUID(): the carrier
        // deliberately reuses `request.requestId` as its `interactionId`. The user
        // request and the outbound user-facing interaction are the same logical
        // event, so one identifier keeps `userRequests[]`, the `user_request`
        // listener (`interactionId: request.requestId`, below) and this carrier in
        // agreement. `recordUserReply` looks the request up by that same id.
        const carrier = this.build(caller, {
          workId: input.workId ?? request.requestId,
          targetSessionId: USER_PEER_KEY,
          kind: 'ask',
          content: input.question,
          ...(input.parentInteractionId !== undefined ? { parentInteractionId: input.parentInteractionId } : {}),
        }, request.requestId, 'recorded')
        const appended = this.append(state, carrier)
        // `append()` already advanced the revision; fold the user-request,
        // listener and debit into that same single increment.
        return { ...appended, userRequests: [...state.userRequests ?? [], request],
          listeners: [...state.listeners ?? [], {
            listenerId: randomUUID(), sessionId: caller.agent.id, workId: input.workId ?? request.requestId,
            interactionId: request.requestId, peerSessionId: caller.agent.id, until: 'user_request',
            registeredTurn: request.registeredTurn, registeredAfter: Date.now(), status: 'active',
          }],
          // Accounting point 6: architect −1 on the user cell. The user node
          // cannot hold a ledger (J5), so its mirror stays architect-local.
          balance: debit(appended.balance, USER_PEER_KEY) }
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
        // Accounting point 7: the user → architect receive is architect +1,
        // cancelling the −1 written by `requestUser`. Both halves live on the
        // architect cell, so one record shows the whole user-side conversation.
        return { ...state, revision: state.revision + 1, userRequests,
          balance: credit(state.balance, USER_PEER_KEY),
          listeners: (state.listeners ?? []).map(listener =>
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
    // J6 invariant check (§6.5.5). Closing a work ends one interaction unit, so
    // every cell must be zero by then. A non-zero cell means the invariant was
    // broken; we record the exception and leave the debt in place so the
    // Supervisor's net-balance patrol reports it to the DEBTOR — not to the
    // architect who merely triggered the check.
    await this.recordUnsettledOnClose(team.rootId, workId, stopReason)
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

  /**
   * J6: on work close, verify every node's cells are zero (§6.5.5). A non-zero
   * cell means the ledger invariant was broken. We do not silently zero it —
   * that would be a false settle — we log the exception so the debt survives
   * into the Supervisor's net-balance patrol.
   *
   * **DERIVED, not literal.** The spec's literal wording is "record the exception
   * and wake" (§6.5.5). This implementation records but does NOT wake, because the
   * wake channel is already owned by the net-balance patrol. The full reason
   * chain, so a later reader can revisit the choice:
   *
   * 1. The debt is not lost: the non-zero cell stays in the record, so the
   *    patrol's `selectDebts` selects the very same cell.
   * 2. That patrol calls `wakeDebt()` on it (`supervisor.ts:163-177`), so the
   *    debtor IS woken — the trigger merely moves from "work close" to "next
   *    patrol pass".
   * 3. Waking here as well would double-deliver: the two channels are different
   *    (`noticeLedger` from here vs. the patrol's own) and carry no shared
   *    dedupe key, so the same debt could produce two notices.
   * 4. J3 already splits detection from delivery (detect vs. the single wake
   *    channel), and this follows that split.
   *
   * ⚠️ **Precondition that delays the wake**: `wakeDebt` is gated on
   * `!isInLoop` (`supervisor.ts:170`). If the debtor is still in loop at the
   * moment the work closes, the patrol will not wake it on that pass — the wake
   * waits until the node stops. So "the debtor is still woken" holds, but not
   * necessarily immediately: it is deferred, not dropped.
   */
  private async recordUnsettledOnClose(rootId: SessionId, workId: string, stopReason: string): Promise<void> {
    const state = this.store.read(rootId)
    if (state?.role !== 'architect') return
    const ids = [rootId, ...Object.values(state.team.members).map(member => member.childId)]
    for (const id of ids) {
      const snapshot = this.store.read(SessionId(id))
      if (!snapshot) continue
      const cells = unsettled(snapshot.balance)
      if (cells.length === 0) continue
      this.ctx.logger.error(`arch-team ledger invariant broken on work ${workId} close (${stopReason}): `
        + `Session ${id} has unsettled cells ${cells.map(cell => `${cell.peer}:${cell.amount}`).join(', ')}; `
        + 'the debt is retained and will be reported to the debtor')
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

  private async ledgerSnapshot(tx: Parameters<Parameters<StateStore['withTeamLock']>[1]>[0], rootId: SessionId): Promise<Snapshot[]> {
    const root = requiredState(tx.read(rootId))
    if (root.role !== 'architect' || root.team.state !== 'ready') return [root]
    return [root, ...Object.values(root.team.members).flatMap(member => {
      const state = tx.read(SessionId(member.childId))
      return state ? [state] : []
    })]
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
        live: this.ctx.agents.get(SessionId(member.childId)) !== undefined,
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
    const rootId = this.teams.rootIdOf(agent)
    if (!messages.some(message => readLedger(message) || readLedgerRelay(message) || readRecovery(relayAsRecovery(rootId, message))
      || message.content.some(block => block.type === 'text' && (block.text.startsWith('arch-team/v1 ')
        || block.text.startsWith('arch-team/recovery/v2 ') || block.text.startsWith('arch-team/ledger/v1 ')))
      || message.source.kind === 'subagent-settled')) return messages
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
          const reference = readRecovery(relayAsRecovery(rootId, input))
          const notice = team.root.recoveries?.find(notice => notice.recoveryId === reference?.recoveryId)
          if (notice) recoveryKeys.add(`${notice.interactionId}:${notice.targetTurn}:${notice.purpose}`)
        }
      }
      for (const message of messages) {
        const source = message.source
        if (source.kind === 'subagent-settled'
          && Object.values(team.members).some(member => member.childId === source.senderSessionId)) continue
        const audit = readLedger(message) ?? readLedgerRelay(message)
        if (audit) {
          if ((source.kind === 'arch-team-ledger' && source.rootId !== rootId)
            || (source.kind === 'agent-message' && source.senderSessionId !== rootId)) throw new TeamError('Cross-team audit notice', 'ARCH_BAD_REFERENCE')
          if (seenMessages.has(message.id)) continue
          const ledger = await this.ledgerSnapshot(tx, rootId)
          const target = ledger.find(item => item.sessionId === audit.nodeId)
          if (!target) throw new TeamError(`Unknown ledger node ${audit.nodeId}`, 'ARCH_BAD_REFERENCE')
          if ((target.balance?.[audit.peer] ?? 0) !== audit.expected) continue
          const already = state.notifications?.some(item => item.peer === audit.peer && item.expected === audit.expected
            && item.state === 'delivered')
          if (!already) await tx.update(agent.session, current => {
            if (!current) throw new TeamError(`Missing state for ${agent.id}`, 'ARCH_STATE_MISSING')
            return { ...current, revision: current.revision + 1,
              notifications: current.notifications?.some(item => item.peer === audit.peer && item.expected === audit.expected
                && item.state === 'delivered') ? current.notifications : [...current.notifications ?? [], {
                notificationId: message.id, peer: audit.peer, expected: audit.expected, rootId, nodeId: audit.nodeId,
                text: audit.text, state: 'pending' as const, type: message.source.kind === 'agent-message'
                  ? 'agent-message' as const : 'user/message' as const }] }
          })
          accepted.push({ ...message, content: [{ type: 'text', text: [
            '系统账本审计请求（仅供核对状态，不是用户消息）', `节点: ${audit.nodeId}`, `对端: ${audit.peer}`,
            `账本格: ${audit.expected}`, '完成本次工作后，在你的消息末尾追加一行：',
            `LEDGER_AUDIT_COMPLETE node=${audit.nodeId} peer=${audit.peer} expected=${audit.expected}`,
            '', audit.text,
          ].join('\n') }] })
          continue
        }
        const recovery = readRecovery(relayAsRecovery(rootId, message))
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
          await tx.update(agent.session, () => ({ ...state, revision: state.revision + 1,
            notifications: (state.notifications ?? []).filter(item => item.notificationId !== notice.recoveryId) }))
          recoveryKeys.add(recoveryKey)
          accepted.push({ ...message, content: [{ type: 'text', text:
            `Team recovery for workId: ${notice.workId}\nInteraction: ${notice.interactionId} (${original.kind})\n${notice.reason}\n\n${original.content}` }] })
          continue
        }
        const reference = readReference(message)
          ?? (source.kind === 'agent-message' && message.content.length === 2 && message.content[1]?.type === 'text'
            && message.content[1].text.startsWith('arch-team/v1 ')
            ? readReference({ ...message, content: [{ type: 'text', text: 'Agent lead sent a message: ' }, message.content[1]] })
            : undefined)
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

  async consumeAdmitted(agent: Agent, records: readonly Interaction[]): Promise<void> {
    if (records.length === 0) return
    const rootId = this.teams.rootIdOf(agent)
    await this.store.withTeamLock(rootId, tx => tx.update(agent.session, current => {
      const found = requiredState(current)
      let balance = found.balance
      let received = found.received
      let listeners = found.listeners
      for (const record of records) {
        balance = credit(balance, record.senderSessionId)
        received = received?.includes(record.interactionId) ? received : [...received ?? [], record.interactionId]
        listeners = listeners?.map(listener => listener.status === 'active'
          && (listener.until === 'user_request' ? listener.interactionId === record.replyToInteractionId
            : this.matches(listener, record, agent.id))
          ? { ...listener, status: 'triggered' as const, triggerReason: `Matched ${record.kind} ${record.interactionId}`,
            triggeredAt: Date.now(), ...(record.messageId === undefined ? {} : { messageId: record.messageId }) }
          : listener)
      }
      return { ...found, revision: found.revision + 1, balance, received, listeners }
    }))
  }

  async observeInput(agent: Agent, message: UserMessage): Promise<void> {
    if (message.source.kind !== 'agent-message' && message.source.kind !== 'arch-team-recovery' && message.source.kind !== 'arch-team-ledger') return
    const rootId = this.teams.rootIdOf(agent)
    const insertion = agent.session.snapshotEvents().flatMap(event => event.type === 'agent/inbox/spliced' ? event.data.inserted : [])
      .find(input => input.id === message.id)
    const reference = insertion && readReference(insertion)
    if (reference) {
      await this.observeReceipt(agent, SessionId(reference.rootId), reference.interactionId, reference.senderId)
      return
    }
    const recovered = insertion && readRecovery(insertion)
    if (!recovered) {
      if (!insertion || !(readLedger(insertion) ?? readLedgerRelay(insertion))) return
      return
    }
    const root = await this.store.withTeamLock(recovered.rootId, () => this.teams.read(recovered.rootId))
    const notice = root?.role === 'architect' ? root.recoveries?.find(notice => notice.recoveryId === recovered.recoveryId) : undefined
    if (!notice || notice.targetSessionId !== agent.id) return
    const record = await this.store.withTeamLock(recovered.rootId, () => this.find(notice.ownerSessionId, notice.interactionId))
    if (record.targetSessionId === agent.id) {
      await this.observeReceipt(agent, recovered.rootId, record.interactionId, record.senderSessionId)
      await this.store.withTeamLock(recovered.rootId, tx => tx.update(SessionId(recovered.rootId), current => {
        if (!current || current.role !== 'architect') throw new TeamError(`Missing architect state ${recovered.rootId}`, 'ARCH_STATE_MISSING')
        return { ...current, revision: current.revision + 1, recoveries: current.recoveries?.map(item =>
          item.recoveryId === notice.recoveryId ? { ...item, handledAt: item.handledAt ?? Date.now() } : item) }
      }))
    }
  }

  async claimAudit(agent: Agent, nodeId: string, peer: string, expected: number): Promise<void> {
    const rootId = this.teams.rootIdOf(agent)
    await this.store.withTeamLock(rootId, tx => tx.update(agent.session, current => {
      if (!current) throw new TeamError(`Missing state for ${agent.id}`, 'ARCH_STATE_MISSING')
      return { ...current, revision: current.revision + 1,
        notifications: current.notifications?.map(item => item.nodeId === nodeId && item.peer === peer && item.expected === expected
          ? { ...item, state: 'delivered' as const } : item) ?? [] }
    }))
  }

  /** The handler lifts its placeholder event into this concrete Session. */
  async ledgerRows(agent: Agent): Promise<{ received: string[]; notifications: Snapshot['notifications'] }> {
    const rootId = this.teams.rootIdOf(agent)
    return this.store.withTeamLock(rootId, async () => {
      const state = requiredState(this.store.read(agent.session))
      return { received: state.received ?? [], notifications: state.notifications ?? [] }
    })
  }

  async acknowledgeAudit(agent: Agent): Promise<void> {
    const rootId = this.teams.rootIdOf(agent)
    await this.store.withTeamLock(rootId, async tx => {
      const state = requiredState(tx.read(agent.session))
      const pending = state.notifications ?? []
      if (pending.length === 0) return
      const latestTurn = this.ctx.agents.turnBoundaryOf(agent.session).lastTurn
      const assistant = agent.session.snapshotEvents().flatMap(event => event.type === 'assistant/message'
        && event.data.turn === latestTurn ? [event.data.message.content] : []).flat()
      const text = assistant.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n')
      const claimed = new Set([...text.matchAll(/LEDGER_AUDIT_COMPLETE node=(\S+) peer=(\S+) expected=(-?\d+)/g)]
        .map(match => `${match[1]}|${match[2]}|${match[3]}`))
      const completed = pending.filter(item => claimed.has(`${item.nodeId}|${item.peer}|${item.expected}`))
      if (completed.length === 0) return
      const notifications = pending.filter(item => !completed.includes(item))
      const recoveryIds = new Set(completed.map(item => item.messageId ?? item.notificationId))
      await tx.update(agent.session, () => ({ ...state, revision: state.revision + 1, notifications,
        ...(state.role === 'architect' ? { recoveries: state.recoveries?.map(item => recoveryIds.has(item.recoveryId)
          ? { ...item, handledAt: item.handledAt ?? Date.now() } : item) } : {}) }))
    })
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
      const record = await this.find(senderId, id)
      await this.consumeAdmitted(agent, [record])
    })
  }

  dispose(): void {
    for (const question of this.questions.values()) question.waiter.reject(new TeamError('Team plugin unloaded', 'ARCH_STOPPED'))
    this.questions.clear()
  }

  hasQuestionWaiter(id: string): boolean { return this.questions.has(id) }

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
      if (draft.targetSessionId === caller.agent.id) throw new TeamError('A team interaction must have a different target', 'ARCH_BAD_REFERENCE')
      const ended = caller.team.root.works?.some(work => work.workId === draft.workId && work.endedAt !== undefined) === true
      const record = this.build(caller, draft, id, ended ? 'recorded' : 'dispatching')
      // Accounting points 1–5 (§6.5.2): the send itself is the debit. Landing the
      // debit in the same write as the interaction removes any window in which a
      // recorded interaction exists without its ledger effect.
      await this.appendWithDebit(tx, caller.agent.session, record, draft.targetSessionId)
      return { record, team: caller.team, agent: caller.agent }
    })
    const { agent, team } = value
    const record = value.record
    if (record.deliveryState === 'dispatching') {
      let messageId: string
      try {
        if (requireWork(team, record.workId, false).endedAt !== undefined) {
          await this.recordDelivery(agent, team.rootId, record.interactionId, { deliveryState: 'recorded' })
          return { workId: record.workId, interactionId: record.interactionId }
        }
        messageId = await this.transport.send(agent, team.rootId, record, exec.signal)
      } catch (cause) {
        const failure = cause instanceof Error ? cause.message : String(cause)
        const unknown = cause instanceof TeamDeliveryReceiptError
        await this.recordDelivery(agent, team.rootId, record.interactionId, {
          deliveryState: unknown ? 'unknown' : 'failed', error: failure,
        })
        throw new TeamError(`Work ${record.workId}, interaction ${record.interactionId}: ${failure}`,
          unknown ? 'ARCH_DELIVERY_UNCONFIRMED' : 'ARCH_DELIVERY_FAILED', { cause })
      }
      await this.recordDelivery(agent, team.rootId, record.interactionId, { deliveryState: 'accepted', messageId })
    }
    return { workId: record.workId, interactionId: record.interactionId }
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

  /**
   * Append one interaction AND apply its ledger effect in the same write
   * (§6.5.2 "same write" discipline). The sender is always the owning node, so a
   * send is a debit.
   *
   * R1 landing point. The invariant this upholds is:
   *
   *   every `append` is accompanied by a `debit` inside the SAME `tx.update`
   *   return object, so no path can append an interaction without accounting.
   *
   * This is deliberately NOT described as "the single choke point": `requestUser`
   * calls `append` directly rather than routing through here (see the
   * `requestUser` carrier block). That is still compliant — it inlines
   * `balance: debit(...)` into the same `tx.update` result — so the guarantee
   * holds by construction at both call sites rather than by there being only one
   * call site.
   *
   * Atomicity scope: the owner's interaction and debit land in one record write.
   * The receiver's credit and receipt are written separately when the receiver
   * admits the interaction into model input. A crash between those writes leaves
   * a visible debt, so the next patrol can report it instead of manufacturing a
   * false settle.
   *
   * @param tx - the open team transaction.
   * @param owner - the node the interaction is appended to (its `sessionId`).
   * @param record - the interaction being recorded.
   * @param peer - the counterparty cell to debit on the owner.
   */
  private async appendWithDebit(
    tx: Parameters<Parameters<StateStore['withTeamLock']>[1]>[0],
    owner: Session | SessionId,
    record: Interaction,
    peer: string,
  ): Promise<void> {
    await tx.update(owner, state => {
      const appended = this.append(requiredState(state), record)
      return { ...appended, balance: debit(appended.balance, peer) }
    })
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
