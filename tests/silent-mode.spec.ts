import { createElement } from 'react'
import type { ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import {
  SILENT_MODE_ROUTE,
  SilentModeStore,
  watchSilentMode,
} from '../src/host/silent-mode.ts'
import { SilentModeToggle } from '../src/client/silent-mode.tsx'

vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({
  Tooltip: ({ children }: { children: ReactNode }) => children,
}))

function captureRoutes() {
  const routes = new Map<string, (request: Request) => Response | Promise<Response>>()
  const register = vi.fn((route: {
    path: string
    fetch: (request: Request) => Response | Promise<Response>
  }) => {
    routes.set(route.path, route.fetch)
    return () => undefined
  })
  const ctx = {
    inject: (
      _names: readonly string[],
      callback: (injected: {
        get(name: string): unknown
        effect(setup: () => () => void): () => void
      }) => void,
    ) => callback({
      get: name => name === 'connection' ? { fetch: { register } } : undefined,
      effect: (setup: () => () => void) => setup(),
    }),
  }
  return { ctx, routes }
}

async function post(route: (request: Request) => Response | Promise<Response>, body: unknown) {
  return route(new Request('http://localhost', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }))
}

describe('architect silent mode', () => {
  it('defaults off, toggles per session and returns the current value', async () => {
    const modes = new SilentModeStore()
    const { ctx, routes } = captureRoutes()
    watchSilentMode(ctx as never, modes)
    const route = routes.get(SILENT_MODE_ROUTE)!

    expect(await (await post(route, { sessionId: 'architect-1' })).json()).toEqual({
      ok: true,
      value: { enabled: false },
    })
    expect(await (await post(route, { sessionId: 'architect-1', enabled: true })).json()).toEqual({
      ok: true,
      value: { enabled: true },
    })
    expect(await (await post(route, { sessionId: 'architect-2' })).json()).toEqual({
      ok: true,
      value: { enabled: false },
    })
    expect(await (await post(route, { sessionId: 'architect-1', enabled: false })).json()).toEqual({
      ok: true,
      value: { enabled: false },
    })
  })

  it('rejects malformed toggle requests', async () => {
    const modes = new SilentModeStore()
    const { ctx, routes } = captureRoutes()
    watchSilentMode(ctx as never, modes)
    const route = routes.get(SILENT_MODE_ROUTE)!

    expect(await (await post(route, {})).json()).toMatchObject({
      ok: false,
      error: { code: 'dsh-arch-team/bad-request' },
    })
    expect(await (await post(route, { sessionId: 'architect-1', enabled: 'yes' })).json()).toMatchObject({
      ok: false,
      error: { code: 'dsh-arch-team/bad-request' },
    })
  })

  it('renders a small pressed-state button only when enabled', () => {
    const hidden = renderToStaticMarkup(createElement(SilentModeToggle, {
      sessionId: 'architect-1',
      enabled: false,
    }))
    expect(hidden).toBe('')

    const markup = renderToStaticMarkup(createElement(SilentModeToggle, {
      sessionId: 'architect-1',
      enabled: true,
    }))
    expect(markup).toContain('atnet-silent-mode-button')
    expect(markup).toContain('aria-pressed="false"')
    expect(markup).toContain('aria-label="开启静默模式"')
  })
})
