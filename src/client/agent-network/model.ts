export type AgentNetworkCategory = 'system' | 'tools' | 'user' | 'inject' | 'skill' | 'assistant' | 'tool'

export interface AgentNetworkPart {
  key: AgentNetworkCategory
  color: string
  value: number
}

export interface AgentNetworkNode {
  id: string
  label: string
  parentId?: string
  depth: number
  family: number
  running: boolean
  runtimeState: AgentNetworkRuntimeState
  completed: boolean
  current: boolean
  mode?: 'one-shot' | 'continuable'
  tokens: number
  window?: number
  percent: number | null
  parts: AgentNetworkPart[]
  billed: number
  ledgerBalance: number
  durationMs: number
  steps: number
}

export type AgentNetworkRuntimeState = 'idle' | 'running' | 'waiting'

export interface AgentNetworkLiveState {
  activeTask: boolean
  waitingUser: boolean
  taskList?: string | undefined
  entries: {
    node: string
    peer: string
    channel: string
    balance: number
  }[]
  agents: Record<string, {
    sessionId: string
    role: string
    running: boolean
  }>
  model?: {
    commander: string
    selection: string
    customPicker: boolean
  } | null | undefined
}

export interface AgentNetworkEdge {
  from: string
  to: string
  running: boolean
}

export interface AgentNetworkForest {
  nodes: AgentNetworkNode[]
  edges: AgentNetworkEdge[]
  activeTask: boolean
  waitingUser: boolean
  taskList?: string | undefined
}

const CATEGORY_COLORS: Record<AgentNetworkCategory, string> = {
  system: 'var(--color-indigo-500)',
  tools: 'var(--color-amber-500)',
  user: 'var(--color-green-500)',
  inject: 'var(--color-purple-500)',
  skill: 'var(--color-orange-500)',
  assistant: 'var(--color-blue-500)',
  tool: 'var(--color-teal-500)',
}

const CATEGORY_KEYS = Object.keys(CATEGORY_COLORS) as AgentNetworkCategory[]

type UnknownRecord = Record<string, unknown>

function recordOf(value: unknown): UnknownRecord | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as UnknownRecord
    : null
}

function numberOf(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

function textOf(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

function projectionValuesOf(row: UnknownRecord): UnknownRecord {
  return recordOf(row.projectionValues) ?? recordOf(row.projections) ?? {}
}

function timelineOf(value: unknown): UnknownRecord | null {
  return recordOf(value)
}

function pressureOf(value: unknown): UnknownRecord | null {
  return recordOf(value)
}

function breakdownOf(value: unknown): UnknownRecord | null {
  return recordOf(value)
}

function usageOf(value: unknown): UnknownRecord | null {
  return recordOf(value)
}

function timingOf(value: unknown): UnknownRecord | null {
  return recordOf(value)
}

function subagentOf(value: unknown): UnknownRecord | null {
  return recordOf(value)
}

function percentOf(tokens: number, window: number): number | null {
  if (window <= 0 || tokens <= 0) return null
  return Math.min(100, Math.round((tokens / window) * 1000) / 10)
}

function durationOf(value: unknown): number {
  const timing = timingOf(value)
  if (timing === null) return 0
  const settled = numberOf(timing.settledMs)
  const active = recordOf(timing.active)
  const live = active === null ? 0 : Math.max(0, numberOf(active.through) - numberOf(active.since))
  return settled + live
}

function partsOf(values: UnknownRecord): AgentNetworkPart[] {
  const timeline = timelineOf(values.contextTimeline)
  const current = timeline === null ? null : recordOf(timeline.current)
  const breakdown = breakdownOf(values.contextBreakdown)
  const system = numberOf(breakdown?.systemTokens) || numberOf(current?.system)
  const tools = numberOf(breakdown?.toolsTokens) || numberOf(current?.tools)
  const totals: Record<AgentNetworkCategory, number> = {
    system,
    tools,
    user: numberOf(current?.user),
    inject: numberOf(current?.inject),
    skill: numberOf(current?.skill),
    assistant: numberOf(current?.assistant),
    tool: numberOf(current?.tool),
  }
  return CATEGORY_KEYS
    .map(key => ({ key, color: CATEGORY_COLORS[key], value: totals[key] }))
    .filter(part => part.value > 0)
}

function statsOf(values: UnknownRecord): Pick<AgentNetworkNode,
  'tokens' | 'window' | 'percent' | 'parts' | 'billed' | 'durationMs' | 'steps' | 'mode'> {
  const timeline = timelineOf(values.contextTimeline)
  const pressure = pressureOf(values.contextPressure)
  const usage = usageOf(values.tokenUsage)
  const subagent = subagentOf(values.subagent)
  const timelineCurrent = timeline === null ? null : recordOf(timeline.current)
  const tokens = numberOf(pressure?.projectedTokens)
    || numberOf(pressure?.pressureTokens)
    || numberOf(timelineCurrent?.total)
    || 0
  const window = numberOf(pressure?.contextWindow) || numberOf(timeline?.contextWindow) || 0
  const requests = timeline === null || !Array.isArray(timeline.requests) ? [] : timeline.requests
  const counts = timeline === null ? null : recordOf(timeline.counts)
  const steps = numberOf(counts?.steps) || requests.length
  const billed = usage === null
    ? 0
    : numberOf(usage.uncachedInputTokens) + numberOf(usage.outputTokens)
      + numberOf(usage.cacheReadTokens) + numberOf(usage.cacheWriteTokens)
  const mode = subagent?.mode === 'one-shot' || subagent?.mode === 'continuable' ? subagent.mode : undefined
  return {
    tokens,
    ...(window > 0 ? { window } : {}),
    percent: percentOf(tokens, window),
    parts: partsOf(values),
    billed,
    durationMs: durationOf(values.subagentTiming),
    steps,
    ...(mode === undefined ? {} : { mode }),
  }
}

function rowLabelOf(row: UnknownRecord, projections: UnknownRecord): string {
  const preset = textOf(projections.agentPreset)
  if (preset?.startsWith('arch-team-') === true) return preset.slice('arch-team-'.length)
  const subagent = subagentOf(projections.subagent)
  return textOf(subagent?.label)
    ?? textOf(row.displayTitle)
    ?? textOf(row.title)
    ?? 'Agent'
}

function catalogOrderOf(projections: UnknownRecord): Map<string, number> {
  const catalog = projections.subagentCatalog
  if (!Array.isArray(catalog)) return new Map()
  const order = new Map<string, number>()
  for (const value of catalog) {
    const entry = recordOf(value)
    const id = textOf(entry?.id)
    if (id !== undefined && !order.has(id)) order.set(id, order.size)
  }
  return order
}

export function agentNetworkFromSnapshot(snapshot: unknown, currentId: string | undefined): AgentNetworkForest | null {
  if (currentId === undefined || currentId === '') return null
  const byId = recordOf(recordOf(snapshot)?.byId)
  if (byId === null) return null
  const rows = new Map<string, UnknownRecord>()
  for (const [id, value] of Object.entries(byId)) {
    const row = recordOf(value)
    if (row !== null) rows.set(id, row)
  }
  if (!rows.has(currentId)) rows.set(currentId, { running: false, updatedAt: 0 })

  const parentOf = (id: string): string | undefined => {
    const row = rows.get(id)
    return row?.origin === 'subagent' ? textOf(row.parentId) : undefined
  }

  let rootId = currentId
  const ancestors = new Set([currentId])
  while (true) {
    const parent = parentOf(rootId)
    if (parent === undefined || ancestors.has(parent) || !rows.has(parent)) break
    ancestors.add(parent)
    rootId = parent
  }

  const children = new Map<string, string[]>()
  for (const id of rows.keys()) {
    const parent = parentOf(id)
    if (parent === undefined) continue
    const list = children.get(parent) ?? []
    list.push(id)
    children.set(parent, list)
  }
  for (const [id, list] of children) {
    const order = catalogOrderOf(projectionValuesOf(rows.get(id) ?? {}))
    list.sort((left, right) => {
      const leftOrder = order.get(left)
      const rightOrder = order.get(right)
      if (leftOrder !== undefined || rightOrder !== undefined) {
        if (leftOrder === undefined) return 1
        if (rightOrder === undefined) return -1
        return leftOrder - rightOrder
      }
      const leftRow = rows.get(left)
      const rightRow = rows.get(right)
      if ((leftRow?.running === true) !== (rightRow?.running === true)) return leftRow?.running === true ? -1 : 1
      return numberOf(rightRow?.updatedAt) - numberOf(leftRow?.updatedAt)
    })
  }

  const nodes: AgentNetworkNode[] = []
  const edges: AgentNetworkEdge[] = []
  const seen = new Set<string>()
  const visit = (id: string, parentId: string | undefined, depth: number, family: number): void => {
    if (seen.has(id)) return
    seen.add(id)
    const row = rows.get(id) ?? { running: false, updatedAt: 0 }
    const projections = projectionValuesOf(row)
    const stats = statsOf(projections)
    const running = row.running === true
    const completed = !running && (projections.subagentTiming !== undefined || stats.steps > 0)
    const node: AgentNetworkNode = {
      ...stats,
      id,
      label: rowLabelOf(row, projections),
      ...(parentId === undefined ? {} : { parentId }),
      depth,
      family,
      running,
      ledgerBalance: 0,
      completed,
      current: id === currentId,
      runtimeState: running ? 'running' : 'idle',
    }
    nodes.push(node)
    if (parentId !== undefined) edges.push({ from: parentId, to: id, running })
    const kids = children.get(id) ?? []
    kids.forEach((kid, index) => visit(kid, id, depth + 1, depth === 0 ? index : family))
  }
  visit(rootId, undefined, 0, -1)

  return {
    nodes,
    edges,
    activeTask: false,
    waitingUser: false,
  }
}

export function applyAgentNetworkState(
  forest: AgentNetworkForest | null,
  live: AgentNetworkLiveState | null,
): AgentNetworkForest | null {
  if (forest === null || live === null) return forest
  const roles = new Map<string, string>()
  const running = new Map<string, boolean>()
  for (const agent of Object.values(live.agents)) {
    roles.set(agent.sessionId, agent.role)
    running.set(agent.sessionId, agent.running)
  }
  return {
    ...forest,
    activeTask: live.activeTask,
    waitingUser: live.waitingUser,
    taskList: (live.taskList ?? '').trim(),
    nodes: forest.nodes.map((node) => {
      const role = roles.get(node.id)
      const ledgerBalance = role === undefined
        ? 0
        : live.entries
          .filter(entry => entry.node === role && entry.channel !== 'user')
          .reduce((sum, entry) => sum + entry.balance, 0)
      const isRunning = running.get(node.id) === true || node.running
      const waiting = role !== undefined && live.entries.some(entry =>
        entry.node === role && entry.balance < 0 && entry.channel !== 'user')
      return {
        ...node,
        label: role ?? node.label,
        ledgerBalance,
        running: isRunning,
        runtimeState: isRunning ? 'running' : waiting ? 'waiting' : 'idle',
      }
    }),
  }
}

export function compactNumber(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}m`
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`
  return String(Math.round(value))
}

export function compactDuration(value: number): string {
  if (value <= 0) return ''
  const seconds = Math.max(1, Math.round(value / 1000))
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m${String(seconds % 60).padStart(2, '0')}s`
  return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, '0')}m`
}

export function initialsOf(value: string): string {
  const upper = value.replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
  if (upper === '') return 'AG'
  const words = upper.split(/\s+/u)
  return words.length > 1
    ? `${words[0]?.[0] ?? ''}${words[1]?.[0] ?? ''}`.toUpperCase()
    : upper.slice(0, 2).toUpperCase()
}
