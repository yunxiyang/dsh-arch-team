import type { CSSProperties, ReactNode } from 'react'
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { IconWorkspaceTreeOutlineRegular, StateDot } from '@deepseek-ai/dsh-client-ui-primitives'
import type { AgentNetworkForest, AgentNetworkLiveState, AgentNetworkNode } from './model.ts'
import { agentNetworkFromSnapshot, applyAgentNetworkState, compactDuration, compactNumber, initialsOf } from './model.ts'

const CARD_H = 116
const COMPACT_H = 92
const LEVEL_GAP = 64
const NARROW = 620
const STATE_ROUTE = 'api/dsh-arch-team/state'

interface SnapshotFace {
  getSnapshot(): unknown
  subscribe(listener: () => void): () => void
  refreshSubagents?(id: string): Promise<unknown>
}

export interface AgentNetworkCardProps {
  forest: AgentNetworkForest | null
  sessionId?: string | undefined
  selectedId?: string | null | undefined
  onOpen?: ((id: string) => void) | undefined
  compact?: boolean
  framed?: boolean
  showLegend?: boolean
  emptyText?: string
}

export interface AgentNetworkPanelProps {
  ctx: {
    get(name: string): unknown
  }
  sessionId?: string | undefined
  compact?: boolean
}

interface Point {
  node: AgentNetworkNode
  x: number
  y: number
}

function readableError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function useSessionsSnapshot(ctx: AgentNetworkPanelProps['ctx']): { face: SnapshotFace | null; snapshot: unknown } {
  const face = useMemo(() => {
    const sessions = ctx.get('sessions')
    if (sessions === null || typeof sessions !== 'object') return null
    const list = (sessions as { list?: unknown }).list
    if (list === null || typeof list !== 'object') return null
    const candidate = list as Partial<SnapshotFace>
    return typeof candidate.getSnapshot === 'function' && typeof candidate.subscribe === 'function'
      ? candidate as SnapshotFace
      : null
  }, [ctx])
  const subscribe = useMemo(
    () => face === null ? () => () => undefined : face.subscribe.bind(face),
    [face],
  )
  const getSnapshot = useMemo(
    () => face === null ? () => null : face.getSnapshot.bind(face),
    [face],
  )
  const snapshot = useSyncExternalStore(subscribe, getSnapshot)
  return { face, snapshot }
}

export function AgentNetworkPanel({ ctx, sessionId, compact = false }: AgentNetworkPanelProps): ReactNode {
  const { face, snapshot } = useSessionsSnapshot(ctx)
  const live = useAgentNetworkLiveState(sessionId)
  const result = useMemo(() => {
    try {
      return { forest: sessionId === undefined ? null : agentNetworkFromSnapshot(snapshot, sessionId), error: null }
    } catch (reason) {
      return { forest: null, error: readableError(reason) }
    }
  }, [sessionId, snapshot])
  const forest = useMemo(() => applyAgentNetworkState(result.forest, live), [live, result.forest])

  useEffect(() => {
    if (face?.refreshSubagents === undefined || sessionId === undefined || sessionId === '') return
    void face.refreshSubagents(sessionId).catch(() => undefined)
  }, [face, sessionId])

  if (result.error !== null) {
    return <div className="atnet-error" role="alert">{result.error}</div>
  }
  return (
    <AgentNetworkCard
      forest={forest}
      sessionId={sessionId}
      compact={compact}
      framed={false}
      onOpen={(id) => openSession(ctx, id)}
    />
  )
}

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
  return {
    activeTask: state.activeTask === true,
    waitingUser: state.waitingUser === true,
    entries,
    agents: normalizedAgents,
  }
}

function useAgentNetworkLiveState(sessionId: string | undefined): AgentNetworkLiveState | null {
  const [state, setState] = useState<AgentNetworkLiveState | null>(null)
  useEffect(() => {
    if (sessionId === undefined || sessionId === '') {
      setState(null)
      return undefined
    }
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
          // Keep the last observed colors through a transient connection failure.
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
  }, [sessionId])
  return state
}

function openSession(ctx: AgentNetworkPanelProps['ctx'], id: string): void {
  const workspace = ctx.get('uiWorkspace')
  if (workspace !== null && typeof workspace === 'object') {
    const open = (workspace as { openSession?: unknown }).openSession
    if (typeof open === 'function') {
      open.call(workspace, id)
    }
  }
}

function hueOf(node: AgentNetworkNode): string {
  const palette = ['#5b7cfa', '#df6b78', '#e09a42', '#43a47a', '#9a6ad6', '#4ca3b8']
  return palette[Math.max(0, node.family) % palette.length] ?? palette[0]!
}

function stateColorOf(node: AgentNetworkNode): string {
  switch (node.runtimeState) {
    case 'running': return '#4f7cff'
    case 'waiting': return '#8d68d8'
    default: return '#8790a3'
  }
}

function ledgerLabelOf(value: number): string {
  return value > 0 ? `+${value}` : String(value)
}

function pathBetween(a: Point, b: Point): string {
  const mid = (a.y + b.y) / 2
  return `M ${a.x} ${a.y} C ${a.x} ${mid}, ${b.x} ${mid}, ${b.x} ${b.y}`
}

function layoutForest(forest: AgentNetworkForest, width: number, compact: boolean): { points: Point[]; height: number; cardW: number } {
  const cardH = compact ? COMPACT_H : CARD_H
  const narrow = width < NARROW || forest.nodes.length > 7
  if (narrow) {
    const cardW = Math.max(210, Math.min(330, width - 28))
    const points = forest.nodes.map((node, index) => ({
      node,
      x: width / 2,
      y: 18 + index * (cardH + 22),
    }))
    return { points, height: Math.max(cardH + 36, 18 + points.length * (cardH + 22)), cardW }
  }
  const groups = new Map<number, AgentNetworkNode[]>()
  for (const node of forest.nodes) {
    const group = groups.get(node.depth) ?? []
    group.push(node)
    groups.set(node.depth, group)
  }
  const maxCount = Math.max(...[...groups.values()].map(group => group.length), 1)
  const gap = 16
  const cardW = Math.max(190, Math.min(270, (width - 32 - (maxCount - 1) * gap) / maxCount))
  const points: Point[] = []
  for (const [depth, group] of [...groups.entries()].sort(([left], [right]) => left - right)) {
    group.forEach((node, index) => {
      const groupWidth = group.length * cardW + (group.length - 1) * gap
      points.push({
        node,
        x: width / 2 - groupWidth / 2 + cardW / 2 + index * (cardW + gap),
        y: 18 + depth * (cardH + LEVEL_GAP),
      })
    })
  }
  return { points, height: Math.max(cardH + 36, 18 + (groups.size - 1) * (cardH + LEVEL_GAP) + cardH), cardW }
}

export function AgentNetworkCard({
  forest,
  sessionId,
  selectedId,
  onOpen,
  compact = false,
  framed = true,
  showLegend = true,
  emptyText = '还没有子 Agent',
}: AgentNetworkCardProps): ReactNode {
  const stageRef = useRef<HTMLDivElement | null>(null)
  const [width, setWidth] = useState(0)
  const [hovered, setHovered] = useState<string | null>(null)
  const [expanded, setExpanded] = useState(false)

  useEffect(() => {
    const stage = stageRef.current
    if (stage === null) return undefined
    const update = (): void => setWidth(stage.clientWidth)
    update()
    if (typeof ResizeObserver !== 'function') return undefined
    const observer = new ResizeObserver(update)
    observer.observe(stage)
    return () => observer.disconnect()
  }, [])

  const layout = useMemo(
    () => forest === null || width <= 0 ? null : layoutForest(forest, width, compact),
    [compact, forest, width],
  )
  const focus = hovered ?? selectedId ?? null
  const nodeById = useMemo(() => new Map((forest?.nodes ?? []).map(node => [node.id, node])), [forest])
  const linked = useMemo(() => {
    const ids = new Set<string>()
    if (focus === null) return ids
    ids.add(focus)
    for (const edge of forest?.edges ?? []) {
      if (edge.from === focus) ids.add(edge.to)
      if (edge.to === focus) ids.add(edge.from)
    }
    return ids
  }, [focus, forest])
  const running = forest?.nodes.filter(node => node.running).length ?? 0
  const totalTokens = forest?.nodes.reduce((sum, node) => sum + node.tokens, 0) ?? 0
  const networkState = running > 0
    ? 'running'
    : forest?.nodes.some(node => node.runtimeState === 'waiting')
      ? 'waiting'
      : 'idle'

  return (
    <section
      className={'atnet-card atnet-network-' + networkState + (framed ? '' : ' atnet-card-unframed')}
      aria-label="Agent 网络"
      data-agent-network-card
      data-agent-state={networkState}
    >
      <div className="atnet-card-title">
        <span className="atnet-card-title-text">
          <IconWorkspaceTreeOutlineRegular size={14} />
          Agent 网络
        </span>
        <span className="atnet-card-sub">当前 Agent 与子 Agent 的实时上下文 · 点击节点打开会话</span>
      </div>
      <div className="atnet-chips">
        <span className="atnet-chip">{forest?.nodes.length ?? 0} 个 Agent</span>
        <span className={'atnet-chip' + (running > 0 ? ' atnet-chip-on' : '')}>{running} 个运行中</span>
        {totalTokens > 0 ? <span className="atnet-chip">上下文合计 {compactNumber(totalTokens)}</span> : null}
        {forest?.waitingUser === true
          ? <span className="atnet-chip atnet-chip-waiting-user">waiting user</span>
          : forest?.activeTask === true
            ? <span className="atnet-chip atnet-chip-working">working</span>
            : null}
        {forest !== null && forest.nodes.length > 7 ? (
          <button
            type="button"
            className="atnet-chip atnet-toggle"
            aria-expanded={expanded}
            onClick={() => setExpanded(value => !value)}
          >
            {expanded ? '收起' : '展开全部'}
          </button>
        ) : null}
      </div>
      {showLegend ? (
        <div className="atnet-legend">
          <span><i style={{ background: 'var(--color-indigo-500)' }} />系统提示词</span>
          <span><i style={{ background: 'var(--color-amber-500)' }} />工具定义</span>
          <span><i style={{ background: 'var(--color-green-500)' }} />用户消息</span>
          <span><i style={{ background: 'var(--color-purple-500)' }} />注入内容</span>
          <span><i style={{ background: 'var(--color-orange-500)' }} />技能注入</span>
          <span><i style={{ background: 'var(--color-blue-500)' }} />助手消息</span>
          <span><i style={{ background: 'var(--color-teal-500)' }} />工具结果</span>
          <span><i className="atnet-free" />空闲窗口</span>
          <span><i className="atnet-edge" />运行中</span>
        </div>
      ) : null}
      <div ref={stageRef} className={'atnet-stage' + (expanded ? ' atnet-stage-all' : '')}>
        {forest === null || layout === null ? (
          <div className="atnet-empty">{sessionId === undefined ? '打开一个团队会话' : emptyText}</div>
        ) : (
          <div className={'atnet-canvas' + (focus !== null ? ' atnet-focus' : '')} style={{ width, height: layout.height }}>
            <svg className="atnet-links" width={width} height={layout.height} viewBox={`0 0 ${width} ${layout.height}`}>
              {forest.edges.map((edge) => {
                const from = layout.points.find(point => point.node.id === edge.from)
                const to = layout.points.find(point => point.node.id === edge.to)
                if (from === undefined || to === undefined) return null
                const on = focus !== null && (edge.from === focus || edge.to === focus)
                return (
                  <g key={`${edge.from}-${edge.to}`} className={on ? 'atnet-link-on' : undefined}>
                    <path
                      d={pathBetween({ ...from, y: from.y + (from.node.id === edge.from ? (compact ? COMPACT_H : CARD_H) : 0) },
                        { ...to, y: to.y })}
                      className={'atnet-link' + (edge.running ? ' atnet-link-live' : '')}
                      stroke={hueOf(to.node)}
                    />
                  </g>
                )
              })}
            </svg>
            {layout.points.map(({ node, x, y }) => (
              <AgentNodeCard
                key={node.id}
                node={node}
                x={x}
                y={y}
                width={layout.cardW}
                compact={compact}
                hovered={hovered === node.id}
                connected={linked.has(node.id)}
                onHover={setHovered}
                onOpen={onOpen}
              />
            ))}
          </div>
        )}
      </div>
    </section>
  )
}

function AgentNodeCard({
  node,
  x,
  y,
  width,
  compact,
  hovered,
  connected,
  onHover,
  onOpen,
}: {
  node: AgentNetworkNode
  x: number
  y: number
  width: number
  compact: boolean
  hovered: boolean
  connected: boolean
  onHover: (id: string | null) => void
  onOpen?: ((id: string) => void) | undefined
}): ReactNode {
  const hue = hueOf(node)
  const stateColor = stateColorOf(node)
  const total = node.parts.reduce((sum, part) => sum + part.value, 0)
  const percent = node.percent ?? null
  const meta = [compactDuration(node.durationMs), node.steps > 0 ? `${node.steps} 步` : ''].filter(Boolean).join(' · ')
  return (
    <div
      className={'atnet-node'
        + ` atnet-node-${node.runtimeState}`
        + (compact ? ' atnet-node-compact' : '')
        + (node.current ? ' atnet-node-current' : '')
        + (hovered ? ' atnet-node-hover' : '')
        + (connected ? ' atnet-node-connected' : '')}
      style={{
        left: x - width / 2,
        top: y,
        width,
        height: compact ? COMPACT_H : CARD_H,
        '--atnet-hue': hue,
        '--atnet-state-color': stateColor,
      } as CSSProperties}
      role="button"
      tabIndex={0}
      aria-label={`${node.label}${node.current ? '，当前会话' : ''}`}
      onClick={() => { if (!node.current) onOpen?.(node.id) }}
      onKeyDown={(event) => {
        if ((event.key === 'Enter' || event.key === ' ') && !node.current) {
          event.preventDefault()
          onOpen?.(node.id)
        }
      }}
      onMouseEnter={() => onHover(node.id)}
      onMouseLeave={() => onHover(null)}
      onFocus={() => onHover(node.id)}
      onBlur={() => onHover(null)}
    >
      <div className="atnet-node-head">
        <span className="atnet-avatar" style={{ background: `color-mix(in srgb, ${hue} 16%, transparent)`, color: hue }}>
          {initialsOf(node.label)}
        </span>
        {node.running || node.completed ? <StateDot state={node.running ? 'ongoing' : 'done'} size={10} /> : null}
        <span className="atnet-node-label" title={node.label}>{node.label}</span>
        {node.current ? <span className="atnet-self">当前</span> : null}
      </div>
      <div className="atnet-node-metric">
        <span>{node.tokens > 0 ? compactNumber(node.tokens) : '—'}</span>
        {node.billed > 0 ? <span className="atnet-node-billed">{compactNumber(node.billed)} billed</span> : null}
        <span className="atnet-node-ledger">账本 {ledgerLabelOf(node.ledgerBalance)}</span>
      </div>
      <div className="atnet-bar" aria-label="上下文构成">
        {total > 0 ? node.parts.map(part => (
          <i key={part.key} style={{ background: part.color, width: `${percent === null ? 0 : (part.value / total) * percent}%` }} />
        )) : percent !== null ? <i className="atnet-bar-fill" style={{ width: `${percent}%` }} /> : null}
      </div>
      <div className="atnet-node-meta">
        <span>{meta || '尚无运行记录'}</span>
        {percent !== null ? <strong>{percent}%</strong> : null}
      </div>
    </div>
  )
}
