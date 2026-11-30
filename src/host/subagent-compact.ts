import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import type { CompactionResult } from '@deepseek-ai/dsh-compaction'
import { SessionId } from '@deepseek-ai/dsh-session'
import { presetId } from '../roles.ts'
import type { StateStore } from '../state/store.ts'

export const MEMBER_COMPACT_ROUTE = '/api/dsh-arch-team/member-compact'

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

function error(code: string, message: string): Response {
  return json({ ok: false, error: { code, message } })
}

function recordOf(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

async function compactMember(
  ctx: Context,
  store: StateStore,
  sessionId: string,
  signal: AbortSignal,
): Promise<Response> {
  const id = SessionId(sessionId)
  const member = await store.readStored(id)
  if (member === null || member.role === 'architect') {
    return error('dsh-arch-team/not-member', `Session ${sessionId} is not an arch-team member`)
  }
  const root = await store.readStored(SessionId(member.rootSessionId))
  const assigned = root?.role === 'architect' && root.team.members[member.role]?.childId === sessionId
  if (!assigned) {
    return error('dsh-arch-team/not-member', `Session ${sessionId} is not assigned to this team`)
  }
  const operationSignal = AbortSignal.any([signal, AbortSignal.timeout(30 * 60 * 1000)])
  let agent = ctx.agents.get(id)
  let dispose: (() => Promise<void>) | undefined
  if (agent === undefined) {
    const handle = await ctx.agents.resume({
      resumeSessionId: id,
      signal: operationSignal,
      setup: async agentCtx => {
        await ctx.agentPresets.mount(agentCtx, presetId(member.role))
      },
    })
    agent = handle.agent
    dispose = () => handle.dispose()
  }
  let result: CompactionResult | null
  try {
    const compaction = ctx.agentPresets.serviceFor(agent, 'compaction')
    if (compaction === undefined) {
      return error('dsh-arch-team/compaction-unavailable', `Session ${sessionId} has no compaction backend`)
    }
    result = await compaction.compactNow(agent, operationSignal)
  } finally {
    await dispose?.()
  }
  return json({
    ok: true,
    value: result === null
      ? null
      : {
          shadowedItems: result.shadowedSeqs.length,
          shadowedTokenCount: result.shadowedTokenCount,
        },
  })
}

/** Install the member compaction route outside the subagent-fenced Session Controller. */
export function watchSubagentCompact(ctx: Context, store: StateStore): void {
  ctx.inject(['connection'], c => {
    const connection = c.get('connection') as ConnectionHostFace | undefined
    const register = connection?.fetch?.register
    if (typeof register !== 'function') return
    c.effect(() => register.call(connection?.fetch, {
      path: MEMBER_COMPACT_ROUTE,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async request => {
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
          return await compactMember(ctx, store, sessionId, request.signal)
        } catch (reason) {
          return error(
            'dsh-arch-team/compact-failed',
            reason instanceof Error ? reason.message : String(reason),
          )
        }
      },
    }), 'dsh-arch-team: member compaction route')
  })
}
