import { describe, expect, it } from 'vitest'
import {
  createAssistantMessage,
  createUserMessage,
} from '@deepseek-ai/dsh-llm'
import {
  SessionLogOffset,
  SessionSeq,
  type SessionEvent,
} from '@deepseek-ai/dsh-session'
import { replayContextProjectionDefinition } from '../src/host/replay-context.ts'

function assistantEvent(seq: number, replayState: unknown | undefined): SessionEvent {
  return {
    type: 'assistant/message',
    seq: SessionSeq(seq),
    time: seq,
    surfaceOp: 'append',
    data: {
      turn: 1,
      step: 1,
      message: createAssistantMessage({
        content: [{ type: 'reasoning', text: '' }],
        source: {
          provider: 'openai',
          model: 'gpt',
          ...replayState === undefined ? {} : { replayState },
        },
      }),
      stream: [],
    },
  }
}

function replacementEvent(seq: number, start: number, end: number): SessionEvent {
  return {
    type: 'user/message',
    seq: SessionSeq(seq),
    time: seq,
    surfaceOp: {
      op: 'replace',
      startSeq: SessionSeq(start),
      endSeq: SessionSeq(end),
    },
    data: createUserMessage({
      content: [{ type: 'text', text: 'compacted checkpoint' }],
      source: { kind: 'user' },
    }),
  }
}

describe('architect replay context projection', () => {
  it('adds encrypted replay state from visible assistant messages', () => {
    const definition = replayContextProjectionDefinition
    const empty = definition.init({} as never, SessionLogOffset(0))
    const replayState = {
      blocks: [{ type: 'reasoning', thinkingSignature: 'x'.repeat(10_000) }],
    }
    const event = assistantEvent(2, replayState)
    const state = definition.apply(empty, event)

    expect(state.totalTokens).toBe(Math.ceil(JSON.stringify(replayState).length / 2) + 8)
    expect(definition.wire.view(state)).toBe(state.totalTokens)
  })

  it('removes replay from the replaced surface range', () => {
    const definition = replayContextProjectionDefinition
    const empty = definition.init({} as never, SessionLogOffset(0))
    const first = definition.apply(empty, assistantEvent(2, {
      blocks: [{ type: 'reasoning', thinkingSignature: 'x'.repeat(10_000) }],
    }))
    const replaced = definition.apply(first, replacementEvent(5, 2, 2))

    expect(replaced.totalTokens).toBe(0)
    expect(replaced.entries).toEqual([])
  })

  it('does not price assistant messages without replay state', () => {
    const definition = replayContextProjectionDefinition
    const empty = definition.init({} as never, SessionLogOffset(0))
    const state = definition.apply(empty, assistantEvent(2, undefined))

    expect(state.totalTokens).toBe(0)
    expect(state.entries).toEqual([])
    expect(state.surfaceSeqs).toEqual([2])
  })

  it('removes a replacement range by surface position when seqs run backward', () => {
    const definition = replayContextProjectionDefinition
    let state = definition.init({} as never, SessionLogOffset(0))
    state = definition.apply(state, assistantEvent(2, {
      blocks: [{ type: 'reasoning', thinkingSignature: 'a'.repeat(1_000) }],
    }))
    state = definition.apply(state, assistantEvent(5, {
      blocks: [{ type: 'reasoning', thinkingSignature: 'b'.repeat(1_000) }],
    }))
    state = definition.apply(state, assistantEvent(8, {
      blocks: [{ type: 'reasoning', thinkingSignature: 'c'.repeat(1_000) }],
    }))
    state = definition.apply(state, replacementEvent(10, 5, 5))
    state = definition.apply(state, replacementEvent(11, 10, 8))

    expect(state.surfaceSeqs).toEqual([2, 11])
    expect(state.entries.map(entry => entry.seq)).toEqual([2])
  })
})
