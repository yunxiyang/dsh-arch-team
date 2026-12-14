import type { Context } from '@deepseek-ai/cordis'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { SessionId, SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import type SessionPersistence from '@deepseek-ai/dsh-session-persistence'
import type { StateStore } from '../state/store.ts'

export const COMMANDER_MODELS_ROUTE = '/api/dsh-arch-team/commander-models'
export const COMMANDER_MODEL_ROUTE = '/api/dsh-arch-team/commander-model'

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

interface SelectionRequest {
  readonly sessionId: string
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
}

interface ModelCatalog {
  readonly groups: readonly {
    readonly id: string
    readonly name: string
    readonly models: readonly {
      readonly id: string
      readonly name: string
      readonly reasoning?: Awaited<ReturnType<Context['llm']['resolveModelInfo']>>['reasoning']
    }[]
  }[]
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

async function commanderOf(
  ctx: Context,
  store: StateStore,
  sessionId: string,
): Promise<{ readonly agent: NonNullable<ReturnType<Context['agents']['get']>> | undefined }> {
  const id = SessionId(sessionId)
  const state = await store.readStored(id)
  if (state?.role !== 'commander') throw new Error(`Session ${sessionId} is not the team commander`)
  const root = await store.readStored(SessionId(state.rootSessionId))
  if (root?.role !== 'architect' || root.team.state !== 'ready') {
    throw new Error(`Session ${sessionId} is not bound to a ready team`)
  }
  if (root.team.members.commander?.childId !== sessionId) {
    throw new Error(`Session ${sessionId} is not assigned as the team commander`)
  }
  const agent = ctx.agents.get(id)
  return { agent }
}

async function modelCatalog(ctx: Context): Promise<ModelCatalog> {
  const groups: ModelCatalog['groups'][number][] = []
  for (const provider of ctx.llm.listProviders()) {
    const listed = await ctx.llm.listModels(provider.id)
    const models = await Promise.all(listed.map(async model => {
      const resolved = await ctx.llm.resolveModelInfo(provider.id, model.id)
      return {
        id: model.id,
        name: model.name,
        ...resolved.reasoning === undefined ? {} : { reasoning: resolved.reasoning },
      }
    }))
    groups.push({ id: provider.id, name: provider.name, models })
  }
  return { groups }
}

export async function appendPersistedModelSelection(
  ctx: Context,
  sessionId: SessionId,
  selection: SelectionRequest,
  signal: AbortSignal,
): Promise<void> {
  const selected = {
    provider: selection.provider,
    model: selection.model,
    ...selection.reasoningEffort === undefined
      ? {}
      : { reasoningEffort: ReasoningEffortId(selection.reasoningEffort) },
  }
  const live = ctx.sessions.get(sessionId)
  if (live !== undefined) {
    live.append('model/selection', selected)
    if (!await ctx.sessions.flush(live)) {
      throw new Error(`Commander Session ${sessionId} has no persistence writer`)
    }
    return
  }
  const persistence = ctx.get('sessionPersistence') as SessionPersistence | undefined
  if (persistence === undefined) throw new Error('commander model selection requires the Host session persistence')
  await using handle = await persistence.open(sessionId, 'write', { signal })
  const read = await handle.read(0, undefined, { signal })
  const last = read.events.at(-1)
  const event: SessionEvent = {
    type: 'model/selection',
    seq: SessionSeq(last === undefined ? 0 : Number(last.seq) + 1),
    time: Date.now(),
    data: selected,
  }
  await handle.append([event], { signal })
  await handle.flush({ signal })
}

function selectionOf(value: unknown): SelectionRequest {
  const request = recordOf(value)
  if (request === null
    || typeof request.sessionId !== 'string' || request.sessionId === ''
    || typeof request.provider !== 'string' || request.provider === ''
    || typeof request.model !== 'string' || request.model === '') {
    throw new Error('request requires sessionId, provider, and model')
  }
  if (request.reasoningEffort !== undefined
    && (typeof request.reasoningEffort !== 'string' || request.reasoningEffort === '')) {
    throw new Error('reasoningEffort must be a non-empty string')
  }
  return {
    sessionId: request.sessionId,
    provider: request.provider,
    model: request.model,
    ...request.reasoningEffort === undefined ? {} : { reasoningEffort: request.reasoningEffort },
  }
}

function registerRoute(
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

export function watchCommanderModel(ctx: Context, store: StateStore): void {
  ctx.inject(['connection'], c => {
    const connection = c.get('connection') as ConnectionHostFace | undefined
    registerRoute(c, connection, COMMANDER_MODELS_ROUTE, async request => {
      let sessionId: unknown
      try {
        sessionId = recordOf(await request.json())?.sessionId
      } catch {
        return failure('dsh-arch-team/bad-request', 'body is not JSON')
      }
      if (typeof sessionId !== 'string' || sessionId === '') {
        return failure('dsh-arch-team/bad-request', 'missing sessionId')
      }
      try {
        await commanderOf(ctx, store, sessionId)
        return json({ ok: true, value: await modelCatalog(ctx) })
      } catch (reason) {
        return failure('dsh-arch-team/model-catalog-failed', reason instanceof Error ? reason.message : String(reason))
      }
    }, 'dsh-arch-team: commander model catalog')
    registerRoute(c, connection, COMMANDER_MODEL_ROUTE, async request => {
      let selection: SelectionRequest
      try {
        selection = selectionOf(await request.json())
      } catch (reason) {
        return failure('dsh-arch-team/bad-request', reason instanceof Error ? reason.message : String(reason))
      }
      try {
        const { agent } = await commanderOf(ctx, store, selection.sessionId)
        if (agent !== undefined && agent.status !== 'idle') {
          return failure('dsh-arch-team/commander-busy', 'Commander is running; switch its model after this turn ends')
        }
        const resolved = await ctx.llm.resolveCallConfig({
          provider: selection.provider,
          model: selection.model,
          ...selection.reasoningEffort === undefined
            ? {}
            : { reasoningEffort: ReasoningEffortId(selection.reasoningEffort) },
        }, request.signal)
        const selected = {
          provider: resolved.provider,
          model: resolved.model,
          ...resolved.reasoningEffort === undefined
            ? {}
            : { reasoningEffort: ReasoningEffortId(resolved.reasoningEffort) },
        }
        if (agent === undefined) {
          await appendPersistedModelSelection(ctx, SessionId(selection.sessionId), selection, request.signal)
        } else {
          agent.model.select(selected)
        }
        return json({ ok: true, value: { selected } })
      } catch (reason) {
        return failure('dsh-arch-team/model-select-failed', reason instanceof Error ? reason.message : String(reason))
      }
    }, 'dsh-arch-team: commander model selection')
  })
}
