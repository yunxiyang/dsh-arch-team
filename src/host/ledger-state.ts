import type { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import type SessionQueryEngine from '@deepseek-ai/dsh-session-query'
import { memberRoles } from '../state/schema.ts'
import type { LedgerChannel, LedgerNode } from '../state/schema.ts'
import type { StateStore } from '../state/store.ts'
import type { LedgerService } from '../state/ledger.ts'
import { LegacyLedgerError } from '../state/store.ts'

export const LEDGER_STATE_ROUTE = '/api/dsh-arch-team/state'
export const TEAM_RESET_ROUTE = '/api/dsh-arch-team/reset'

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

interface LedgerSnapshot {
  role: string
  activeTask: boolean
  waitingUser: boolean
  taskList: string
  total: number
  entries: {
    node: LedgerNode
    peer: LedgerNode
    channel: LedgerChannel
    balance: number
  }[]
  agents: Record<string, { sessionId: string; role: LedgerNode; running: boolean }>
  model: {
    commander: string
    selection: string
    customPicker: boolean
  } | null
  recoveryRequired?: boolean
}

interface ModelSelection {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: unknown
}

export function modelLabel(selection: ModelSelection | undefined): string | null {
  if (selection === undefined) return null
  const effort = selection.reasoningEffort === undefined ? '' : ` · ${String(selection.reasoningEffort)}`
  return `${selection.provider}/${selection.model}${effort}`
}

export function projectedModelSelection(value: unknown): ModelSelection | undefined {
  const modelSelection = recordOf(recordOf(value)?.modelSelection)
  if (modelSelection === null) return undefined
  const selected = recordOf(modelSelection.pending)
    ?? recordOf(modelSelection.next)
    ?? recordOf(modelSelection.lastUsed)
  if (selected === null
    || typeof selected.provider !== 'string' || selected.provider === ''
    || typeof selected.model !== 'string' || selected.model === '') {
    return undefined
  }
  return {
    provider: selected.provider,
    model: selected.model,
    ...selected.reasoningEffort === undefined ? {} : { reasoningEffort: selected.reasoningEffort },
  }
}

function json(value: unknown): Response {
  return Response.json(value, { headers: { 'cache-control': 'no-store' } })
}

function error(code: string, message: string): Response {
  return json({ ok: false, error: { code, message } })
}

function recordOf(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

function registerPostRoute(
  ctx: Context,
  connection: ConnectionHostFace | undefined,
  path: string,
  fetch: (request: Request) => Response | Promise<Response>,
  label: string,
): void {
  const register = connection?.fetch?.register
  if (typeof register !== 'function') return
  ctx.effect(() => register.call(connection?.fetch, {
    path,
    methods: ['POST'],
    requestBody: 'buffered',
    fetch,
  }), label)
}

async function snapshotOf(
  ctx: Context,
  store: StateStore,
  ledger: LedgerService,
  sessionId: string,
  nativeModelSelection: boolean,
  allowUnreadableLedger = false,
): Promise<LedgerSnapshot> {
  const state = await store.readStored(SessionId(sessionId))
  if (state === null) throw new Error(`Session ${sessionId}: arch-team state is unavailable`)
  const rootId = SessionId(state.rootSessionId)
  const root = state.role === 'architect' ? state : await store.readStored(rootId)
  if (root?.role !== 'architect') throw new Error(`Session ${rootId}: team root is not architect`)

  let ledgerEntries: LedgerSnapshot['entries']
  let ledgerTotal: number
  try {
    ledgerEntries = ledger.entries(rootId)
    ledgerTotal = ledger.total(rootId)
  } catch (reason) {
    if (!allowUnreadableLedger || !(reason instanceof LegacyLedgerError)) throw reason
    ledgerEntries = []
    ledgerTotal = 0
  }

  const agents: LedgerSnapshot['agents'] = {
    architect: {
      sessionId: root.sessionId,
      role: 'architect',
      running: ctx.agents.get(rootId)?.status === 'running',
    },
  }
  if (root.team.state === 'ready') {
    for (const role of memberRoles) {
      const member = root.team.members[role]
      if (!member) continue
      const childId = member.childId
      agents[role] = {
        sessionId: childId,
        role,
        running: ctx.agents.get(SessionId(childId))?.status === 'running',
      }
    }
  }
  const commanderState = root.team.state === 'ready' ? root.team.members.commander : undefined
  const commander = commanderState === undefined ? undefined : ctx.agents.get(SessionId(commanderState.childId))
  let commanderModel: string | null = null
  if (commanderState !== undefined) {
    if (commander !== undefined) {
      commanderModel = modelLabel(commander.model.current())
    } else {
      const query = ctx.get('sessionQuery') as SessionQueryEngine | undefined
      if (query === undefined) throw new Error('arch-team state requires the Host session query service')
      using observation = await query.observeSession(SessionId(commanderState.childId), { projectionMode: 'all' })
      commanderModel = modelLabel(projectedModelSelection(observation.projections?.values))
    }
  }
  return {
    role: state.role,
    activeTask: root.activeTask === true,
    waitingUser: root.waitingUser === true,
    taskList: root.taskList ?? '',
    total: ledgerTotal,
    entries: ledgerEntries,
    agents,
    model: commanderState === undefined ? null : {
      commander: commanderState.childId,
      selection: commanderModel ?? '',
      customPicker: !nativeModelSelection,
    },
  }
}

export function watchLedgerState(
  ctx: Context,
  store: StateStore,
  ledger: LedgerService,
  forceReset: (sessionId: string) => Promise<void>,
  nativeModelSelection: boolean,
): void {
  ctx.inject(['connection'], c => {
    registerPostRoute(c, c.get('connection') as ConnectionHostFace | undefined, LEDGER_STATE_ROUTE, async (request) => {
      let sessionId: unknown
      try {
        sessionId = recordOf(await request.json())?.sessionId
      } catch {
        return error('dsh-arch-team/bad-request', 'body is not JSON')
      }
      if (typeof sessionId !== 'string' || sessionId === '') {
        return error('dsh-arch-team/bad-request', 'missing sessionId')
      }
      try {
        try {
          return json({
            ok: true,
            value: await snapshotOf(ctx, store, ledger, sessionId, nativeModelSelection),
          })
        } catch (reason) {
          if (reason instanceof LegacyLedgerError) {
            return json({
              ok: true,
              value: {
                ...await snapshotOf(ctx, store, ledger, sessionId, nativeModelSelection, true),
                recoveryRequired: true,
              },
            })
          }
          throw reason
        }
      } catch (reason) {
        return error('dsh-arch-team/state-unavailable', reason instanceof Error ? reason.message : String(reason))
      }
    }, 'dsh-arch-team: ledger state route')
    registerPostRoute(c, c.get('connection') as ConnectionHostFace | undefined, TEAM_RESET_ROUTE, async (request) => {
      let sessionId: unknown
      try {
        sessionId = recordOf(await request.json())?.sessionId
      } catch {
        return error('dsh-arch-team/bad-request', 'body is not JSON')
      }
      if (typeof sessionId !== 'string' || sessionId === '') {
        return error('dsh-arch-team/bad-request', 'missing sessionId')
      }
      try {
        await forceReset(sessionId)
        return json({
          ok: true,
          value: await snapshotOf(ctx, store, ledger, sessionId, nativeModelSelection),
        })
      } catch (reason) {
        return error('dsh-arch-team/reset-failed', reason instanceof Error ? reason.message : String(reason))
      }
    }, 'dsh-arch-team: team reset route')
  })
}
