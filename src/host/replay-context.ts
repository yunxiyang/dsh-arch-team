import {
  deriveEventMessage,
  isSurfaceEvent,
  type SessionEvent,
} from '@deepseek-ai/dsh-session'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import type {} from '@deepseek-ai/dsh-session-projection/types'
import { z } from 'zod'
import { estimateReplayStateTokens } from '../compaction/source.ts'

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionMap {
    archTeamReplayContext: number
  }
}

interface ReplayContextEntry {
  readonly seq: number
  readonly tokens: number
}

interface ReplayContextState {
  readonly totalTokens: number
  readonly surfaceSeqs: readonly number[]
  readonly entries: readonly ReplayContextEntry[]
}

type ReplayContextProjectionDefinition = Omit<
  ProjectionDefinition<'archTeamReplayContext', ReplayContextState>,
  'wire'
> & {
  readonly wire: NonNullable<
    ProjectionDefinition<'archTeamReplayContext', ReplayContextState>['wire']
  >
}

const replayContextStateSchema: z.ZodType<ReplayContextState> = z.object({
  totalTokens: z.number().int().nonnegative(),
  surfaceSeqs: z.array(z.number().int().nonnegative()),
  entries: z.array(z.object({
    seq: z.number().int().nonnegative(),
    tokens: z.number().int().nonnegative(),
  }).strict()),
}).strict()

const replayContextViewSchema: z.ZodType<number> = z.number().int().nonnegative()

function replayTokensOf(event: SessionEvent): number {
  if (!isSurfaceEvent(event)) return 0
  const message = deriveEventMessage(event)
  return message === null ? 0 : estimateReplayStateTokens(message)
}

/** Replay tokens visible on the surface through one historical event index. */
export function replayContextTokensThrough(
  events: readonly SessionEvent[],
  throughIndex: number,
): number {
  const surface: Array<{ seq: number; tokens: number }> = []
  for (let index = 0; index <= throughIndex; index += 1) {
    const event = events[index]
    if (event === undefined || !isSurfaceEvent(event)) continue
    const tokens = replayTokensOf(event)
    const op = event.surfaceOp
    if (op === 'append') {
      surface.push({ seq: Number(event.seq), tokens })
      continue
    }
    const start = Number(op.startSeq)
    const end = Number(op.endSeq)
    const startIndex = surface.findIndex(entry => entry.seq === start)
    const endIndex = surface.findIndex(entry => entry.seq === end)
    if (startIndex === -1 || endIndex === -1 || startIndex > endIndex) {
      throw new Error(
        `architect replay context: invalid replacement ${start}-${end} at seq ${event.seq}`,
      )
    }
    surface.splice(startIndex, endIndex - startIndex + 1, { seq: Number(event.seq), tokens })
  }
  return surface.reduce((total, entry) => total + entry.tokens, 0)
}

export const replayContextProjectionDefinition: ReplayContextProjectionDefinition = {
  key: 'archTeamReplayContext',
  stateVersion: 1,
  stateSchema: replayContextStateSchema,
  init: (): ReplayContextState => ({ totalTokens: 0, surfaceSeqs: [], entries: [] }),
  apply: (state, event) => {
    if (!isSurfaceEvent(event)) return state
    const tokens = replayTokensOf(event)
    const op = event.surfaceOp
    if (op === 'append') {
      return {
        totalTokens: state.totalTokens + tokens,
        surfaceSeqs: [...state.surfaceSeqs, Number(event.seq)],
        entries: tokens === 0
          ? state.entries
          : [...state.entries, { seq: Number(event.seq), tokens }],
      }
    }

    const start = Number(op.startSeq)
    const end = Number(op.endSeq)
    const startIndex = state.surfaceSeqs.indexOf(start)
    const endIndex = state.surfaceSeqs.indexOf(end)
    if (startIndex === -1 || endIndex === -1 || startIndex > endIndex) {
      throw new Error(
        `architect replay context: invalid replacement ${start}-${end} at seq ${event.seq}`,
      )
    }
    const removedSeqs = new Set(state.surfaceSeqs.slice(startIndex, endIndex + 1))
    const retained = state.entries.filter(entry => !removedSeqs.has(entry.seq))
    const removedTokens = state.entries.reduce(
      (total, entry) => removedSeqs.has(entry.seq) ? total + entry.tokens : total,
      0,
    )
    const surfaceSeqs = [...state.surfaceSeqs]
    surfaceSeqs.splice(startIndex, endIndex - startIndex + 1, Number(event.seq))
    const entries = tokens === 0
      ? retained
      : [...retained, { seq: Number(event.seq), tokens }]
    return {
      totalTokens: state.totalTokens - removedTokens + tokens,
      surfaceSeqs,
      entries,
    }
  },
  wire: {
    viewSchema: replayContextViewSchema,
    view: state => state.totalTokens,
  },
}
