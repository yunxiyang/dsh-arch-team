import { describe, expect, it, vi } from 'vitest'
import { SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import { appendPersistedModelSelection } from '../src/host/commander-model.ts'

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
})
