import type { Context } from '@deepseek-ai/cordis'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { CommandContribution } from '@deepseek-ai/dsh-client-ui-commands/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

const MEMBER_COMPACT_ROUTE = 'api/dsh-arch-team/member-compact'
const ARCH_TEAM_MEMBER_PRESETS = new Set([
  'arch-team-commander',
  'arch-team-explorer',
  'arch-team-searcher',
  'arch-team-executor',
  'arch-team-reviewer',
  'arch-team-operator',
])

function sessionsOf(ctx: Context): ISessions | undefined {
  return ctx.get('sessions') as unknown as ISessions | undefined
}

function notify(ctx: Context, sessionId: SessionId, level: 'info' | 'error', text: string): void {
  const sessions = sessionsOf(ctx)
  const actx = sessions?.scope(sessionId)
  if (actx === undefined) return
  const conversation = actx?.get('conversation')
  conversation?.input.for(actx).notify(level, text)
}

function recordOf(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

function failureOf(value: unknown): string {
  const root = recordOf(value)
  const error = recordOf(root?.error)
  return typeof error?.message === 'string' ? error.message : 'manual compaction failed'
}

async function executeCompact(ctx: Context, sessionId: SessionId): Promise<void> {
  notify(ctx, sessionId, 'info', '正在压缩成员上下文…')
  try {
    const response = await fetch(MEMBER_COMPACT_ROUTE, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId }),
    })
    const body: unknown = await response.json()
    if (!response.ok || recordOf(body)?.ok !== true) throw new Error(failureOf(body))
  } catch (error: unknown) {
    notify(ctx, sessionId, 'error', `manual compaction failed: ${error instanceof Error ? error.message : String(error)}`)
  }
}

function isArchTeamMember(ctx: Context, sessionId: SessionId): boolean {
  const sessions = sessionsOf(ctx)
  if (sessions?.subagentAddress(sessionId) === undefined) return false
  const preset = sessions.binding(sessionId)?.session.projections.faceOf('agentPreset').getSnapshot()
  return typeof preset === 'string' && ARCH_TEAM_MEMBER_PRESETS.has(preset)
}

/** Expose the host /compact command in member Sessions whose catalog the client suppresses. */
export function registerSubagentCompactCommand(ctx: Context): () => void {
  return ctx.effect(() => ctx.commandUi.register({
    name: 'compact',
    label: () => '压缩上下文',
    description: () => '压缩当前成员会话中较早的历史',
    available: session => isArchTeamMember(ctx, session.sessionId),
    ui: {
      kind: 'action',
      run: session => { void executeCompact(ctx, session.sessionId) },
    },
  } satisfies CommandContribution), 'arch-team: subagent compact command')
}
