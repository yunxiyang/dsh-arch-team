import type { Context } from '@deepseek-ai/cordis'
import type { ModelCatalog } from '@deepseek-ai/dsh-api-session-controller/types'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm/brand'
import { SessionId } from '@deepseek-ai/dsh-session'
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
): Promise<{ readonly agent: NonNullable<ReturnType<Context['agents']['get']>> | undefined; readonly rootId: SessionId }> {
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
  return { agent, rootId: SessionId(state.rootSessionId) }
}

async function modelCatalog(ctx: Context): Promise<ModelCatalog> {
  const session = ctx.get('sessionController') as {
    modelCatalog(): Promise<ModelCatalog>
  } | undefined
  if (session === undefined) throw new Error('commander model catalog requires the Host session controller')
  return session.modelCatalog()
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
        const { agent, rootId } = await commanderOf(ctx, store, selection.sessionId)
        if (agent === undefined) {
          const root = ctx.agents.get(rootId)
          if (root === undefined) throw new Error(`Commander ${selection.sessionId} cannot be restored without the live team architect`)
          const activation = await ctx.subagents.startActivation({
            provider: 'spawn',
            childId: SessionId(selection.sessionId),
            name: 'commander',
            label: 'commander',
            agentPreset: 'arch-team-commander',
            parent: root,
            delivery: 'caller',
            prompt: [{ type: 'text', text: 'Commander model route refresh. No user-visible response is required.' }],
            signal: request.signal,
          })
          throw new Error(`Commander ${activation.childId} restored; select the model again after its wake turn completes`)
        }
        if (agent.status !== 'idle') {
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
        agent.model.select(selected)
        return json({ ok: true, value: { selected } })
      } catch (reason) {
        return failure('dsh-arch-team/model-select-failed', reason instanceof Error ? reason.message : String(reason))
      }
    }, 'dsh-arch-team: commander model selection')
  })
}
