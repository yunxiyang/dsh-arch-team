import type { Context } from '@deepseek-ai/cordis'

export const SILENT_MODE_ROUTE = '/api/dsh-arch-team/silent-mode'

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

export class SilentModeStore {
  private readonly enabled = new Set<string>()

  isEnabled(sessionId: string): boolean {
    return this.enabled.has(sessionId)
  }

  setEnabled(sessionId: string, enabled: boolean): void {
    if (enabled) this.enabled.add(sessionId)
    else this.enabled.delete(sessionId)
  }
}

export function watchSilentMode(ctx: Context, modes: SilentModeStore): void {
  ctx.inject(['connection'], c => {
    const connection = c.get('connection') as ConnectionHostFace | undefined
    const register = connection?.fetch?.register
    if (typeof register !== 'function') return
    c.effect(() => register.call(connection?.fetch, {
      path: SILENT_MODE_ROUTE,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async request => {
        let body: Record<string, unknown> | null
        try {
          body = recordOf(await request.json())
        } catch {
          return error('dsh-arch-team/bad-request', 'body is not JSON')
        }
        const sessionId = body?.sessionId
        if (typeof sessionId !== 'string' || sessionId === '') {
          return error('dsh-arch-team/bad-request', 'missing sessionId')
        }
        if (body !== null && Object.hasOwn(body, 'enabled')) {
          if (typeof body.enabled !== 'boolean') {
            return error('dsh-arch-team/bad-request', 'enabled must be a boolean')
          }
          modes.setEnabled(sessionId, body.enabled)
        }
        return json({ ok: true, value: { enabled: modes.isEnabled(sessionId) } })
      },
    }), 'dsh-arch-team: silent mode route')
  })
}
