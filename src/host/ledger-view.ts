import type { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import type {
  DeliveryKind,
  Ledger,
  LedgerCorrection,
  LedgerEntry,
  LedgerInteraction,
  TeamLedgerChannel,
  TeamRole,
} from '../state/schema.ts'
import { teamRoles } from '../state/schema.ts'
import type { StateStore } from '../state/store.ts'
import { LegacyLedgerError } from '../state/store.ts'
import type { LedgerService } from '../state/ledger.ts'

export const LEDGER_VIEW_ROUTE = '/api/dsh-arch-team/ledger'

export const ledgerRoleNames: Readonly<Record<TeamRole, string>> = {
  architect: '架构师',
  commander: '指挥官',
  explorer: '探索者',
  searcher: '检索员',
  executor: '执行者',
  reviewer: '审查官',
  operator: '操作员',
}

export const ledgerChannelLabels: Readonly<Record<TeamLedgerChannel, string>> = {
  blocking_question: '阻塞式提问',
  async_question: '消息式问答',
  task: '任务',
  work: '工作',
}

export const ledgerDeliveryLabels: Readonly<Record<DeliveryKind, string>> = {
  document: '文档工作',
  research: '网页资料分析',
  code: '代码与单元测试',
  review: '任务实现审查与约定 Git 提交',
  operations: '环境操作',
}

export interface TeamLedgerViewItem {
  readonly channel: TeamLedgerChannel
  readonly from: string
  readonly to: string
  readonly fromName: string
  readonly toName: string
  readonly delivery: DeliveryKind | null
  readonly deliveryLabel: string | null
  readonly createdAt: number
  readonly open: boolean
  readonly canConfirmReceipt: boolean
  readonly body: string
  readonly corrections: readonly {
    readonly at: number
    readonly by: string
    readonly byName: string
    readonly content: string
  }[]
}

export interface TeamLedgerView {
  readonly rootSessionId: string
  readonly sessionId: string
  readonly role: TeamRole
  readonly ledgerRevision: number
  readonly balanceRevision: number
  readonly initialized: boolean
  readonly recoveryRequired: boolean
  readonly roles: readonly { readonly role: TeamRole; readonly name: string; readonly sessionId: string | null }[]
  readonly items: readonly TeamLedgerViewItem[]
  readonly personal: {
    readonly role: TeamRole
    readonly name: string
    readonly teamNet: number
    readonly waitingForReply: number
    readonly waitingForDelivery: number
    readonly owesReply: number
    readonly owesDelivery: number
    readonly entries: readonly {
      readonly peer: string
      readonly peerName: string
      readonly channel: TeamLedgerChannel
      readonly balance: number
    }[]
  } | null
}

interface ConnectionHostFace {
  fetch?: {
    register?(route: {
      path: string
      methods: readonly string[]
      requestBody: 'buffered'
      fetch: (request: Request) => Response | Promise<Response>
    }): () => void
  }
}

function json(value: unknown): Response {
  return Response.json(value, { headers: { 'cache-control': 'no-store' } })
}

function failure(code: string, message: string): Response {
  return json({ ok: false, error: { code, message } })
}

function recordOf(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

function roleName(role: string): string {
  return teamRoles.includes(role as TeamRole) ? ledgerRoleNames[role as TeamRole] : role
}

function interactionKeyOf(channel: string, from: string, to: string): string {
  return `${channel}\u0000${from}\u0000${to}`
}

function isTeamChannel(channel: string): channel is TeamLedgerChannel {
  return channel === 'blocking_question' || channel === 'async_question' || channel === 'task' || channel === 'work'
}

function interactionOf(ledger: Ledger | null, entry: LedgerEntry): LedgerInteraction | undefined {
  if (ledger === null || !isTeamChannel(entry.channel)) return undefined
  const from = entry.balance > 0 ? entry.peer : entry.node
  const to = entry.balance > 0 ? entry.node : entry.peer
  const key = interactionKeyOf(entry.channel, from, to)
  return ledger.interactions.find(item => interactionKeyOf(item.channel, item.from, item.to) === key)
}

function uniqueOpenItems(ledger: Ledger | null): TeamLedgerViewItem[] {
  if (ledger === null) return []
  const seen = new Set<string>()
  const items: TeamLedgerViewItem[] = []
  for (const entry of ledger.entries) {
    if (!isTeamChannel(entry.channel) || entry.balance === 0) continue
    const from = entry.balance > 0 ? entry.peer : entry.node
    const to = entry.balance > 0 ? entry.node : entry.peer
    const key = interactionKeyOf(entry.channel, from, to)
    if (seen.has(key)) continue
    seen.add(key)
    const item = interactionOf(ledger, entry)
    if (item === undefined) continue
    items.push({
      channel: item.channel,
      from: item.from,
      to: item.to,
      fromName: roleName(item.from),
      toName: roleName(item.to),
      delivery: item.delivery,
      deliveryLabel: item.delivery === null ? null : ledgerDeliveryLabels[item.delivery],
      createdAt: item.createdAt,
      open: true,
      canConfirmReceipt: entry.channel === 'blocking_question' || entry.channel === 'async_question',
      body: item.body,
      corrections: item.corrections.map((correction: LedgerCorrection) => ({
        at: correction.at,
        by: correction.by,
        byName: roleName(correction.by),
        content: correction.content,
      })),
    })
  }
  return items.sort((left, right) => {
    const channelOrder: readonly string[] = ['blocking_question', 'async_question', 'task', 'work']
    const diff = channelOrder.indexOf(left.channel) - channelOrder.indexOf(right.channel)
    return diff !== 0 ? diff : left.createdAt - right.createdAt
  })
}

function personalView(ledger: Ledger | null, role: TeamRole): TeamLedgerView['personal'] {
  const entries = (ledger?.entries ?? [])
    .filter(entry => entry.node === role && entry.balance !== 0 && isTeamChannel(entry.channel))
    .map(entry => ({
      peer: entry.peer,
      peerName: roleName(entry.peer),
      channel: entry.channel as TeamLedgerChannel,
      balance: entry.balance,
    }))
  const owed = entries.filter(entry => entry.balance > 0)
  const waiting = entries.filter(entry => entry.balance < 0)
  return {
    role,
    name: roleName(role),
    teamNet: entries.reduce((sum, entry) => sum + entry.balance, 0),
    waitingForReply: waiting.filter(entry => entry.channel === 'blocking_question' || entry.channel === 'async_question').length,
    waitingForDelivery: waiting.filter(entry => entry.channel === 'task' || entry.channel === 'work').length,
    owesReply: owed.filter(entry => entry.channel === 'blocking_question' || entry.channel === 'async_question').length,
    owesDelivery: owed.filter(entry => entry.channel === 'task' || entry.channel === 'work').length,
    entries,
  }
}

async function teamViewOf(
  store: StateStore,
  ledgerService: LedgerService,
  sessionId: string,
  personalRole: TeamRole | null,
  known: { readonly rootSessionId: string; readonly ledgerRevision: number } | null,
): Promise<TeamLedgerView | { readonly unchanged: true; readonly rootSessionId: string; readonly sessionId: string; readonly ledgerRevision: number }> {
  const id = SessionId(sessionId)
  const state = await store.readStored(id)
  if (state === null) throw new Error(`Session ${sessionId}: arch-team state is unavailable`)
  const rootId = SessionId(state.rootSessionId)
  const root = state.role === 'architect' ? state : await store.readStored(rootId)
  if (root?.role !== 'architect') throw new Error(`Session ${rootId}: team root is not architect`)
  if (state.role !== 'architect' && root.team.members[state.role]?.childId !== sessionId) {
    throw new Error(`Session ${sessionId}: ${state.role} is not assigned to ${rootId}`)
  }

  const roleSessions: Record<TeamRole, string | null> = {
    architect: root.sessionId,
    commander: root.team.state === 'ready' ? root.team.members.commander?.childId ?? null : null,
    explorer: root.team.state === 'ready' ? root.team.members.explorer?.childId ?? null : null,
    searcher: root.team.state === 'ready' ? root.team.members.searcher?.childId ?? null : null,
    executor: root.team.state === 'ready' ? root.team.members.executor?.childId ?? null : null,
    reviewer: root.team.state === 'ready' ? root.team.members.reviewer?.childId ?? null : null,
    operator: root.team.state === 'ready' ? root.team.members.operator?.childId ?? null : null,
  }

  let ledger: Ledger | null
  try {
    ledger = ledgerService.read(rootId)
  } catch (reason) {
    if (reason instanceof LegacyLedgerError) {
      return {
        rootSessionId: rootId,
        sessionId,
        role: state.role,
        ledgerRevision: 0,
        balanceRevision: 0,
        initialized: true,
        recoveryRequired: true,
        roles: teamRoles.map(role => ({ role, name: roleName(role), sessionId: roleSessions[role] })),
        items: [],
        personal: null,
      }
    }
    throw reason
  }
  if (ledger === null) {
    return {
      rootSessionId: rootId,
      sessionId,
      role: state.role,
      ledgerRevision: 0,
      balanceRevision: 0,
      initialized: false,
      recoveryRequired: false,
      roles: teamRoles.map(role => ({ role, name: roleName(role), sessionId: roleSessions[role] })),
      items: [],
      personal: null,
    }
  }
  if (known !== null && known.rootSessionId === rootId && known.ledgerRevision === ledger.revision) {
    return {
      unchanged: true,
      rootSessionId: rootId,
      sessionId,
      ledgerRevision: ledger.revision,
    }
  }
  return {
    rootSessionId: rootId,
    sessionId,
    role: state.role,
    ledgerRevision: ledger.revision,
    balanceRevision: ledger.balanceRevision,
    initialized: true,
    recoveryRequired: false,
    roles: teamRoles.map(role => ({ role, name: roleName(role), sessionId: roleSessions[role] })),
    items: uniqueOpenItems(ledger),
    personal: personalRole === null ? null : personalView(ledger, personalRole),
  }
}

export function watchLedgerView(ctx: Context, store: StateStore, ledgerService: LedgerService): void {
  ctx.inject(['connection'], c => {
    const connection = c.get('connection') as ConnectionHostFace | undefined
    const register = connection?.fetch?.register
    if (typeof register !== 'function') return
    c.effect(() => register.call(connection?.fetch, {
      path: LEDGER_VIEW_ROUTE,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async request => {
        let body: Record<string, unknown> | null
        try {
          body = recordOf(await request.json())
        } catch {
          return failure('dsh-arch-team/bad-request', 'body is not JSON')
        }
        const sessionId = body?.sessionId
        if (typeof sessionId !== 'string' || sessionId === '') {
          return failure('dsh-arch-team/bad-request', 'missing sessionId')
        }
        const rawPersonal = body?.personalRole
        if (rawPersonal !== undefined && rawPersonal !== null
          && !teamRoles.includes(rawPersonal as TeamRole)) {
          return failure('dsh-arch-team/bad-request', 'invalid personalRole')
        }
        const personalRole = rawPersonal === undefined || rawPersonal === null ? null : rawPersonal as TeamRole
        const rawRoot = body?.knownRootSessionId
        const rawRevision = body?.knownLedgerRevision
        if ((rawRoot !== undefined && typeof rawRoot !== 'string')
          || (rawRevision !== undefined && (typeof rawRevision !== 'number' || !Number.isInteger(rawRevision) || rawRevision < 0))) {
          return failure('dsh-arch-team/bad-request', 'invalid known ledger revision')
        }
        const known = typeof rawRoot === 'string' && rawRoot !== '' && typeof rawRevision === 'number'
          ? { rootSessionId: rawRoot, ledgerRevision: rawRevision }
          : null
        try {
          return json({ ok: true, value: await teamViewOf(store, ledgerService, sessionId, personalRole, known) })
        } catch (reason) {
          return failure('dsh-arch-team/ledger-failed', reason instanceof Error ? reason.message : String(reason))
        }
      },
    }), 'dsh-arch-team: ledger view route')
  })
}
