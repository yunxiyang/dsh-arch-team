import type { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { RolePromptOverrides, TeamRole } from '../state/schema.ts'
import type { StateStore } from '../state/store.ts'
import { roleInstructions } from '../roles.ts'

export const ROLE_PROMPT_ROUTE = '/api/dsh-arch-team/role-prompt'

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

interface RolePromptTarget {
  readonly sessionId: SessionId
  readonly role: TeamRole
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

function resultOf(target: RolePromptTarget, overrides: RolePromptOverrides) {
  const configured = overrides[target.role]
  return {
    role: target.role,
    prompt: configured ?? roleInstructions[target.role],
    defaultPrompt: roleInstructions[target.role],
    customized: configured !== undefined,
  }
}

async function targetOf(store: StateStore, sessionId: string): Promise<RolePromptTarget> {
  const id = SessionId(sessionId)
  const state = await store.readStored(id)
  if (state === null) throw new Error(`Session ${sessionId}: arch-team state is unavailable`)
  if (state.role === 'architect') return { sessionId: id, role: state.role }

  const rootId = SessionId(state.rootSessionId)
  const root = await store.readStored(rootId)
  if (root?.role !== 'architect') throw new Error(`Session ${sessionId}: team root is not the architect`)
  if (root.team.members[state.role]?.childId !== sessionId) {
    throw new Error(`Session ${sessionId}: ${state.role} is not assigned to ${rootId}`)
  }
  return { sessionId: id, role: state.role }
}

export function watchRolePrompt(ctx: Context, store: StateStore): void {
  ctx.inject(['connection'], c => {
    const connection = c.get('connection') as ConnectionHostFace | undefined
    const register = connection?.fetch?.register
    if (typeof register !== 'function') return
    c.effect(() => register.call(connection?.fetch, {
      path: ROLE_PROMPT_ROUTE,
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
        try {
          const target = await targetOf(store, sessionId)
          let overrides = store.rolePromptOverrides()
          if (body !== null && Object.hasOwn(body, 'prompt')) {
            const prompt = body.prompt
            if (prompt !== null && typeof prompt !== 'string') {
              return failure('dsh-arch-team/bad-request', 'prompt must be a string or null')
            }
            const agent = ctx.agents.get(target.sessionId)
            if (agent?.status === 'running') {
              return failure(
                'dsh-arch-team/prompt-busy',
                '当前 Agent 正在运行；本轮结束后再修改提示词',
              )
            }
            overrides = await store.updateRolePrompt(target.role, prompt)
          }
          return json({ ok: true, value: resultOf(target, overrides) })
        } catch (reason) {
          return failure(
            'dsh-arch-team/role-prompt-failed',
            reason instanceof Error ? reason.message : String(reason),
          )
        }
      },
    }), 'dsh-arch-team: role prompt')
  })
}
