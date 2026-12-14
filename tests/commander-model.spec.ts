import { describe, expect, it, vi } from 'vitest'
import { SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import {
  COMMANDER_MODELS_ROUTE,
  appendPersistedModelSelection,
  watchCommanderModel,
} from '../src/host/commander-model.ts'

const signal = new AbortController().signal
const selection = {
  sessionId: 'session-commander',
  provider: 'deepseek-official',
  model: 'deepseek/deepseek-flash',
  reasoningEffort: 'max',
}

describe('cold commander model selection', () => {
  it('appends the selection to a live Session without restoring an Agent', async () => {
    const append = vi.fn()
    const flush = vi.fn(async () => true)
    const ctx = {
      sessions: {
        get: () => ({ append }),
        flush,
      },
      get: () => undefined,
    }

    await appendPersistedModelSelection(ctx as never, SessionId(selection.sessionId), selection, signal)

    expect(append).toHaveBeenCalledWith('model/selection', {
      provider: selection.provider,
      model: selection.model,
      reasoningEffort: selection.reasoningEffort,
    })
    expect(flush).toHaveBeenCalledOnce()
  })

  it('appends the selection through persistence when the Session is cold', async () => {
    const append = vi.fn(async () => undefined)
    const flush = vi.fn(async () => undefined)
    const handle = {
      read: vi.fn(async () => ({ events: [{ seq: SessionSeq(7) }] })),
      append,
      flush,
      [Symbol.asyncDispose]: vi.fn(async () => undefined),
    }
    const persistence = {
      open: vi.fn(async () => handle),
    }
    const ctx = {
      sessions: { get: () => undefined },
      get: (key: string) => key === 'sessionPersistence' ? persistence : undefined,
    }

    await appendPersistedModelSelection(ctx as never, SessionId(selection.sessionId), selection, signal)

    expect(handle.read).toHaveBeenCalledWith(0, undefined, { signal })
    expect(append).toHaveBeenCalledWith([{
      type: 'model/selection',
      seq: 8,
      time: expect.any(Number),
      data: {
        provider: selection.provider,
        model: selection.model,
        reasoningEffort: selection.reasoningEffort,
      },
    }], { signal })
    expect(flush).toHaveBeenCalledWith({ signal })
  })

  it('builds the model picker catalog from the current LLM registry', async () => {
    const routes = new Map<string, (request: Request) => Response | Promise<Response>>()
    const register = vi.fn((route: {
      path: string
      fetch: (request: Request) => Response | Promise<Response>
    }) => {
      routes.set(route.path, route.fetch)
      return () => undefined
    })
    const ctx = {
      llm: {
        listProviders: () => [{ id: 'gateway', name: 'Gateway' }],
        listModels: vi.fn(async () => [{ id: 'model-a', name: 'Model A' }]),
        resolveModelInfo: vi.fn(async () => ({
          provider: 'gateway',
          id: 'model-a',
          name: 'Model A',
          reasoning: {
            defaultEffort: 'high',
            efforts: [
              { id: 'high', name: 'High' },
              { id: 'max', name: 'Max' },
            ],
          },
        })),
      },
      agents: { get: () => undefined },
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
      effect: (setup: () => () => void) => setup(),
    }
    const store = {
      readStored: vi.fn(async (sessionId: SessionId) => sessionId === 'commander-1'
        ? { role: 'commander', rootSessionId: 'architect-1' }
        : {
            role: 'architect',
            team: {
              state: 'ready',
              members: {
                commander: { childId: 'commander-1', messageId: 'ready' },
              },
            },
          }),
    }

    watchCommanderModel(ctx as never, store as never)
    const fetchCatalog = routes.get(COMMANDER_MODELS_ROUTE)
    expect(fetchCatalog).toBeDefined()
    const response = await fetchCatalog!(new Request('http://localhost', {
      method: 'POST',
      body: JSON.stringify({ sessionId: 'commander-1' }),
      headers: { 'content-type': 'application/json' },
    }))

    expect(await response.json()).toEqual({
      ok: true,
      value: {
        groups: [{
          id: 'gateway',
          name: 'Gateway',
          models: [{
            id: 'model-a',
            name: 'Model A',
            reasoning: {
              defaultEffort: 'high',
              efforts: [
                { id: 'high', name: 'High' },
                { id: 'max', name: 'Max' },
              ],
            },
          }],
        }],
      },
    })
  })
})
