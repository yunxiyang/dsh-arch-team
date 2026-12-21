import { useEffect, useState } from 'react'
import type { AgentNetworkLiveState } from './model.ts'

const STATE_ROUTE = 'api/dsh-arch-team/state'

function recordOf(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

function liveStateOf(value: unknown): AgentNetworkLiveState | null {
  const root = recordOf(value)
  const state = recordOf(root?.ok === true ? root.value : null)
  const agents = recordOf(state?.agents)
  if (state === null || agents === null || !Array.isArray(state.entries)) return null
  const normalizedAgents: AgentNetworkLiveState['agents'] = {}
  for (const [role, raw] of Object.entries(agents)) {
    const agent = recordOf(raw)
    if (agent === null || typeof agent.sessionId !== 'string' || typeof agent.running !== 'boolean') continue
    normalizedAgents[role] = {
      sessionId: agent.sessionId,
      role: typeof agent.role === 'string' ? agent.role : role,
      running: agent.running,
    }
  }
  const entries: AgentNetworkLiveState['entries'] = []
  for (const raw of state.entries) {
    const entry = recordOf(raw)
    if (entry === null
      || typeof entry.node !== 'string'
      || typeof entry.peer !== 'string'
      || typeof entry.channel !== 'string'
      || typeof entry.balance !== 'number') continue
    entries.push({
      node: entry.node,
      peer: entry.peer,
      channel: entry.channel,
      balance: entry.balance,
    })
  }
  const model = recordOf(state.model)
  const normalizedModel = model === null
    ? null
    : typeof model.commander === 'string' && typeof model.selection === 'string'
      ? {
          commander: model.commander,
          selection: model.selection,
          customPicker: model.customPicker !== false,
        }
      : null
  return {
    activeTask: state.activeTask === true,
    waitingUser: state.waitingUser === true,
    taskList: typeof state.taskList === 'string' ? state.taskList : '',
    entries,
    agents: normalizedAgents,
    model: normalizedModel,
  }
}

export function useAgentNetworkLiveState(
  sessionId: string | undefined,
  enabled = true,
): AgentNetworkLiveState | null {
  const [state, setState] = useState<AgentNetworkLiveState | null>(null)
  useEffect(() => {
    setState(null)
    if (!enabled || sessionId === undefined || sessionId === '') return undefined
    let disposed = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let controller: AbortController | undefined
    const poll = async (): Promise<void> => {
      controller = new AbortController()
      try {
        const response = await fetch(STATE_ROUTE, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId }),
          signal: controller.signal,
        })
        if (response.ok) {
          const next = liveStateOf(await response.json())
          if (!disposed && next !== null) setState(next)
        }
      } catch (error) {
        if (!disposed && !(error instanceof DOMException && error.name === 'AbortError')) {
          // Keep the last observed state through a transient connection failure.
        }
      } finally {
        if (!disposed) timer = setTimeout(() => { void poll() }, 800)
      }
    }
    void poll()
    return () => {
      disposed = true
      controller?.abort()
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [enabled, sessionId])
  return state
}
