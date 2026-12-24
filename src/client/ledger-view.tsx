import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { MarkdownText } from '@deepseek-ai/dsh-client-ui-primitives'
import { useMarkdownLabels } from './markdown-labels.ts'

export const LEDGER_VIEW_ID = 'arch-team-team-ledger'
export const LEDGER_VIEW_ROUTE = 'api/dsh-arch-team/ledger'

export const LEDGER_ROLES = [
  { id: 'architect', name: '架构师' },
  { id: 'commander', name: '指挥官' },
  { id: 'explorer', name: '探索者' },
  { id: 'searcher', name: '检索员' },
  { id: 'executor', name: '执行者' },
  { id: 'reviewer', name: '审查官' },
  { id: 'operator', name: '操作员' },
] as const

type RoleId = (typeof LEDGER_ROLES)[number]['id']

interface LedgerCorrection {
  readonly at: number
  readonly by: string
  readonly byName: string
  readonly content: string
}

interface LedgerItem {
  readonly channel: string
  readonly from: string
  readonly to: string
  readonly fromName: string
  readonly toName: string
  readonly delivery: string | null
  readonly deliveryLabel: string | null
  readonly createdAt: number
  readonly canConfirmReceipt: boolean
  readonly body: string
  readonly corrections: readonly LedgerCorrection[]
}

interface PersonalLedger {
  readonly role: RoleId
  readonly name: string
  readonly teamNet: number
  readonly waitingForReply: number
  readonly waitingForDelivery: number
  readonly owesReply: number
  readonly owesDelivery: number
  readonly entries: readonly { readonly peer: string; readonly peerName: string; readonly channel: string; readonly balance: number }[]
}

interface LedgerViewData {
  readonly rootSessionId: string
  readonly sessionId: string
  readonly role: RoleId
  readonly ledgerRevision: number
  readonly balanceRevision: number
  readonly initialized: boolean
  readonly recoveryRequired: boolean
  readonly roles: readonly { readonly role: RoleId; readonly name: string; readonly sessionId: string | null }[]
  readonly items: readonly LedgerItem[]
  readonly personal: PersonalLedger | null
}

interface RequestState {
  readonly key: string
  readonly data: LedgerViewData | null
  readonly loading: boolean
  readonly error: string | null
  readonly refreshError: string | null
}

const CHANNEL_ORDER = ['blocking_question', 'async_question', 'task', 'work'] as const
const CHANNEL_LABEL: Readonly<Record<string, string>> = {
  blocking_question: '阻塞式提问',
  async_question: '消息式问答',
  task: '任务',
  work: '工作',
}
const CHANNEL_SHORT: Readonly<Record<string, string>> = {
  blocking_question: '待回答',
  async_question: '消息问答',
  task: '待交付',
  work: '工作在途',
}

function recordOf(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

function isRoleId(value: unknown): value is RoleId {
  return typeof value === 'string' && LEDGER_ROLES.some(role => role.id === value)
}

function isChannel(value: unknown): value is LedgerItem['channel'] {
  return typeof value === 'string' && CHANNEL_ORDER.includes(value as typeof CHANNEL_ORDER[number])
}

function parseItem(raw: unknown): LedgerItem | null {
  const value = recordOf(raw)
  if (value === null
    || !isChannel(value.channel)
    || typeof value.from !== 'string'
    || typeof value.to !== 'string'
    || typeof value.fromName !== 'string'
    || typeof value.toName !== 'string'
    || typeof value.createdAt !== 'number'
    || typeof value.body !== 'string'
    || typeof value.canConfirmReceipt !== 'boolean'
    || !Array.isArray(value.corrections)) return null
  const delivery = typeof value.delivery === 'string' ? value.delivery : null
  const deliveryLabel = typeof value.deliveryLabel === 'string' ? value.deliveryLabel : null
  const corrections: LedgerCorrection[] = []
  for (const rawCorrection of value.corrections) {
    const correction = recordOf(rawCorrection)
    if (correction === null
      || typeof correction.at !== 'number'
      || typeof correction.by !== 'string'
      || typeof correction.byName !== 'string'
      || typeof correction.content !== 'string') continue
    corrections.push({
      at: correction.at,
      by: correction.by,
      byName: correction.byName,
      content: correction.content,
    })
  }
  return {
    channel: value.channel,
    from: value.from,
    to: value.to,
    fromName: value.fromName,
    toName: value.toName,
    delivery,
    deliveryLabel,
    createdAt: value.createdAt,
    canConfirmReceipt: value.canConfirmReceipt,
    body: value.body,
    corrections,
  }
}

function parsePersonal(raw: unknown): PersonalLedger | null {
  const value = recordOf(raw)
  if (value === null || !isRoleId(value.role) || typeof value.name !== 'string'
    || typeof value.teamNet !== 'number' || typeof value.waitingForReply !== 'number'
    || typeof value.waitingForDelivery !== 'number' || typeof value.owesReply !== 'number'
    || typeof value.owesDelivery !== 'number' || !Array.isArray(value.entries)) return null
  const entries: { peer: string; peerName: string; channel: string; balance: number }[] = []
  for (const rawEntry of value.entries) {
    const entry = recordOf(rawEntry)
    if (entry === null || typeof entry.peer !== 'string' || typeof entry.peerName !== 'string'
      || !isChannel(entry.channel) || typeof entry.balance !== 'number') continue
    entries.push({
      peer: entry.peer,
      peerName: entry.peerName,
      channel: entry.channel,
      balance: entry.balance,
    })
  }
  return {
    role: value.role,
    name: value.name,
    teamNet: value.teamNet,
    waitingForReply: value.waitingForReply,
    waitingForDelivery: value.waitingForDelivery,
    owesReply: value.owesReply,
    owesDelivery: value.owesDelivery,
    entries,
  }
}

type LedgerFetchResult = { readonly unchanged: true } | { readonly unchanged: false; readonly data: LedgerViewData }

function parseLedgerView(raw: unknown): LedgerViewData | null {
  const root = recordOf(raw)
  if (root?.ok !== true) return null
  const value = recordOf(root.value)
  if (value === null || typeof value.rootSessionId !== 'string' || typeof value.sessionId !== 'string'
    || !isRoleId(value.role) || typeof value.ledgerRevision !== 'number'
    || typeof value.balanceRevision !== 'number' || typeof value.initialized !== 'boolean'
    || typeof value.recoveryRequired !== 'boolean' || !Array.isArray(value.roles)
    || !Array.isArray(value.items)) return null
  const roles: { role: RoleId; name: string; sessionId: string | null }[] = []
  for (const rawRole of value.roles) {
    const role = recordOf(rawRole)
    if (role === null || !isRoleId(role.role) || typeof role.name !== 'string'
      || (role.sessionId !== null && typeof role.sessionId !== 'string')) continue
    roles.push({ role: role.role, name: role.name, sessionId: role.sessionId })
  }
  const items = value.items.map(parseItem)
  if (items.some(item => item === null)) return null
  return {
    rootSessionId: value.rootSessionId,
    sessionId: value.sessionId,
    role: value.role,
    ledgerRevision: value.ledgerRevision,
    balanceRevision: value.balanceRevision,
    initialized: value.initialized,
    recoveryRequired: value.recoveryRequired,
    roles,
    items: items as LedgerItem[],
    personal: parsePersonal(value.personal),
  }
}

function errorMessageOf(value: unknown): string {
  const root = recordOf(value)
  const error = recordOf(root?.error)
  return typeof error?.message === 'string' ? error.message : '账本读取失败'
}

function isUnchangedLedgerResponse(raw: unknown): raw is { readonly ok: true; readonly value: { readonly unchanged: true } } {
  const root = recordOf(raw)
  const value = recordOf(root?.value)
  return root?.ok === true && value?.unchanged === true
}

async function fetchLedger(
  sessionId: string,
  role: RoleId | null,
  known: { readonly rootSessionId: string; readonly ledgerRevision: number } | null,
  signal: AbortSignal,
): Promise<LedgerFetchResult> {
  const body: Record<string, unknown> = role === null ? { sessionId } : { sessionId, personalRole: role }
  if (known !== null) {
    body.knownRootSessionId = known.rootSessionId
    body.knownLedgerRevision = known.ledgerRevision
  }
  const response = await fetch(LEDGER_VIEW_ROUTE, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  })
  const raw: unknown = await response.json().catch(() => null)
  if (!response.ok) throw new Error(errorMessageOf(raw))
  if (isUnchangedLedgerResponse(raw)) return { unchanged: true }
  const parsed = parseLedgerView(raw)
  if (parsed === null) throw new Error(errorMessageOf(raw) === '账本读取失败' ? '账本响应格式无效' : errorMessageOf(raw))
  return { unchanged: false, data: parsed }
}

function formatTimestamp(timestamp: number): string {
  const date = new Date(timestamp)
  if (Number.isNaN(date.getTime())) return '时间未知'
  return date.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
}

function signed(value: number): string {
  return value > 0 ? `+${value}` : String(value)
}

function cssClassName(...parts: (string | false | null | undefined)[]): string {
  return parts.filter(Boolean).join(' ')
}

function DirectionBadge({ role, item }: { role: RoleId | null; item: LedgerItem }) {
  if (role === null) {
    return <span className="atledger-direction">{item.fromName} → {item.toName}</span>
  }
  const received = item.to === role
  return (
    <span className={cssClassName('atledger-direction', received ? 'atledger-direction-received' : 'atledger-direction-waiting')}>
      {item.fromName} → {item.toName} · {received ? '待回应' : '等待回应'}
    </span>
  )
}

function LedgerCard({ item, role }: { item: LedgerItem; role: RoleId | null }) {
  const labels = useMarkdownLabels()
  const isReceived = role !== null && item.to === role
  return (
    <article className="atledger-card">
      <header className="atledger-card-head">
        <span className="atledger-channel">{CHANNEL_LABEL[item.channel] ?? item.channel}</span>
        <DirectionBadge role={role} item={item} />
        <time className="atledger-time" dateTime={new Date(item.createdAt).toISOString()}>{formatTimestamp(item.createdAt)}</time>
      </header>
      {item.channel === 'task' && item.deliveryLabel !== null ? (
        <div className="atledger-delivery">交付类型：<strong>{item.deliveryLabel}</strong></div>
      ) : null}
      <div className="atledger-role-fit">
        {role === null
          ? item.channel === 'blocking_question' || item.channel === 'async_question'
            ? `${item.toName}待回答 · ${item.fromName}等待`
            : `${item.fromName}已发出 · ${item.toName}待处理`
          : isReceived
            ? `${item.fromName} ${item.canConfirmReceipt ? '正在等你回答' : '正在等你交付'}`
            : `你正在等${item.toName}${item.canConfirmReceipt ? '回答' : '交付'}`}
      </div>
      <div className="atledger-body atledger-markdown">
        <MarkdownText text={item.body} labels={labels} omitHtml textInteractionSource />
      </div>
      {item.corrections.length > 0 ? (
        <section className="atledger-corrections" aria-label="纠正记录">
          <div className="atledger-corrections-title">纠正记录（{item.corrections.length}）</div>
          {item.corrections.map((correction, index) => (
            <div className="atledger-correction" key={`${index}:${correction.at}`}>
              <div className="atledger-correction-meta">
                <time dateTime={new Date(correction.at).toISOString()}>{formatTimestamp(correction.at)}</time>
                <span>{correction.byName}</span>
              </div>
              <div className="atledger-correction-body atledger-markdown">
                <MarkdownText text={correction.content} labels={labels} omitHtml textInteractionSource />
              </div>
            </div>
          ))}
        </section>
      ) : null}
    </article>
  )
}

function groupItems(items: readonly LedgerItem[]) {
  return CHANNEL_ORDER.map(channel => ({
    channel,
    items: items.filter(item => item.channel === channel),
  })).filter(group => group.items.length > 0)
}

export function LedgerViewContent({
  data,
  visibleRole,
  activeRefreshError,
  onSelectRole,
  onRetry,
  onReload,
}: {
  readonly data: LedgerViewData
  readonly visibleRole: RoleId | null
  readonly activeRefreshError: string | null
  readonly onSelectRole: (role: RoleId | null) => void
  readonly onRetry: () => void
  readonly onReload: () => void
}) {
  const personal = visibleRole === null ? null : data.personal?.role === visibleRole ? data.personal : null
  const visibleItems = useMemo(() => {
    return visibleRole === null
      ? data.items
      : data.items.filter(item => item.from === visibleRole || item.to === visibleRole)
  }, [data, visibleRole])
  const grouped = useMemo(() => groupItems(visibleItems), [visibleItems])
  const roleLabel = LEDGER_ROLES.find(role => role.id === visibleRole)?.name

  if (data.recoveryRequired) {
    return (
      <div className="atledger-view atledger-state-view" role="status">
        <div className="atledger-state-title">账本需要强制恢复</div>
        <div className="atledger-state-message">当前团队账本格式较旧且仍有未结清交互，账本不会展示或推测历史内容；请先完成团队的强制恢复流程。</div>
        <button type="button" className="atledger-retry" onClick={onReload}>刷新</button>
      </div>
    )
  }
  if (!data.initialized) {
    return (
      <div className="atledger-view atledger-state-view" role="status">
        <div className="atledger-state-title">账本还未初始化</div>
        <div className="atledger-state-message">这个团队还没有产生账本交互。发起工作、提问或任务后会在这里显示未结清内容。</div>
      </div>
    )
  }
  return (
    <div className="atledger-view">
      <header className="atledger-header">
        <div className="atledger-heading">
          <h2 className="atledger-title">账本</h2>
          <span className="atledger-summary" aria-live="polite">
            {visibleRole === null
              ? `${data.items.length} 项未结清 · 默认全队视角`
              : `${roleLabel ?? ''} · ${visibleItems.length} 项相关未结清`}
          </span>
        </div>
        {activeRefreshError !== null ? (
          <button type="button" className="atledger-refresh-error" onClick={onRetry}>
            刷新失败，保留上次内容；点击重试
          </button>
        ) : null}
        <div className="atledger-filters" role="tablist" aria-label="账本视角筛选项">
          <button
            type="button"
            role="tab"
            aria-selected={visibleRole === null}
            className={cssClassName('atledger-filter', visibleRole === null && 'atledger-filter-active')}
            onClick={() => onSelectRole(null)}
          >
            全队
          </button>
          {LEDGER_ROLES.map(role => (
            <button
              key={role.id}
              type="button"
              role="tab"
              aria-selected={visibleRole === role.id}
              className={cssClassName('atledger-filter', visibleRole === role.id && 'atledger-filter-active')}
              onClick={() => onSelectRole(role.id)}
            >
              {role.name}
            </button>
          ))}
        </div>
      </header>

      {visibleRole === null ? null : personal !== null ? (
        <section className="atledger-personal" aria-label="个人账本摘要">
          <div className="atledger-personal-grid">
            <div className="atledger-metric">
              <span className="atledger-metric-label">我待回应</span>
              <strong className="atledger-metric-value">{personal.owesReply} 个问答 · {personal.owesDelivery} 项交付</strong>
            </div>
            <div className="atledger-metric">
              <span className="atledger-metric-label">我在等谁</span>
              <strong className="atledger-metric-value">{personal.waitingForReply} 个问答 · {personal.waitingForDelivery} 项交付</strong>
            </div>
            <div className="atledger-metric">
              <span className="atledger-metric-label">团队净额</span>
              <strong className="atledger-metric-value">{signed(personal.teamNet)}</strong>
            </div>
          </div>
          {personal.entries.length > 0 ? (
            <div className="atledger-personal-lines" aria-label="正负余额">
              {personal.entries.map((entry, index) => (
                <div className="atledger-personal-line" key={`${entry.peer}:${entry.channel}:${index}`}>
                  <span>{entry.peerName}</span>
                  <span>{CHANNEL_SHORT[entry.channel] ?? entry.channel}</span>
                  <span className={entry.balance > 0 ? 'atledger-balance-plus' : 'atledger-balance-minus'}>
                    {signed(entry.balance)} · {entry.balance > 0 ? '待你回应' : '你在等待'}
                  </span>
                </div>
              ))}
            </div>
          ) : null}
        </section>
      ) : null}

      {grouped.length === 0 ? (
        <div className="atledger-empty">
          {visibleRole === null ? '全队已结清，没有未结清的交互。' : `${roleLabel ?? '这个角色'}目前没有未结项的交互。`}
        </div>
      ) : (
        <div className="atledger-groups">
          {grouped.map(group => (
            <section className="atledger-group" key={group.channel} aria-label={CHANNEL_LABEL[group.channel]}>
              <div className="atledger-group-head">
                <h3>{CHANNEL_LABEL[group.channel]}</h3>
                <span className="atledger-group-sub">{group.items.length} 项</span>
              </div>
              <div className="atledger-cards">
                {group.items.map((item, index) => (
                  <LedgerCard key={`${item.channel}:${item.from}:${item.to}:${item.createdAt}:${index}`} item={item} role={visibleRole} />
                ))}
              </div>
            </section>
          ))}
        </div>
      )}
    </div>
  )
}

export function LedgerPanel({ sessionId }: { readonly sessionId: string }) {
  const [selectedRole, setSelectedRole] = useState<RoleId | null>(null)
  const [state, setState] = useState<RequestState>({
    key: '', data: null, loading: true, error: null, refreshError: null,
  })
  const [reloadToken, setReloadToken] = useState(0)
  const stateRef = useRef(state)
  stateRef.current = state
  const inFlightRef = useRef(false)
  const controllerRef = useRef<AbortController | null>(null)
  const visibleRole = selectedRole
  const requestKey = `${sessionId}:${visibleRole ?? 'all'}`

  useEffect(() => {
    setSelectedRole(null)
  }, [sessionId])

  useEffect(() => {
    let disposed = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const request = async (background: boolean): Promise<void> => {
      if (inFlightRef.current) {
        controllerRef.current?.abort()
        inFlightRef.current = false
      }
      inFlightRef.current = true
      const controller = new AbortController()
      controllerRef.current = controller
      if (!background) {
        setState(previous => ({
          key: requestKey,
          data: previous.key === requestKey ? previous.data : null,
          loading: true,
          error: null,
          refreshError: null,
        }))
      }
      try {
        const known = stateRef.current.data !== null && stateRef.current.key === requestKey
          ? {
              rootSessionId: stateRef.current.data.rootSessionId,
              ledgerRevision: stateRef.current.data.ledgerRevision,
            }
          : null
        const result = await fetchLedger(sessionId, visibleRole, known, controller.signal)
        if (disposed) return
        if (result.unchanged) {
          setState(previous => previous.key === requestKey && previous.data !== null
            ? { ...previous, loading: false, refreshError: null }
            : previous)
        } else {
          setState({
            key: requestKey,
            data: result.data,
            loading: false,
            error: null,
            refreshError: null,
          })
        }
      } catch (reason) {
        if (disposed || (reason instanceof Error && reason.name === 'AbortError')) return
        const message = reason instanceof Error ? reason.message : '账本读取失败'
        setState((previous) => {
          if (background && previous.key === requestKey && previous.data !== null) {
            return { ...previous, loading: false, refreshError: message }
          }
          return { key: requestKey, data: null, loading: false, error: message, refreshError: null }
        })
      } finally {
        if (controllerRef.current === controller) {
          inFlightRef.current = false
          controllerRef.current = null
        }
        if (!disposed) timer = setTimeout(() => { void request(true) }, 1200)
      }
    }
    void request(false)
    return () => {
      disposed = true
      controllerRef.current?.abort()
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [requestKey, reloadToken, sessionId, visibleRole])

  const active = state.key === requestKey ? state : { key: requestKey, data: null, loading: true, error: null, refreshError: null }
  if (active.error !== null) {
    return (
      <div className="atledger-view atledger-state-view" role="alert">
        <div className="atledger-state-title">账本暂时无法读取</div>
        <div className="atledger-state-message">{active.error}</div>
        <button type="button" className="atledger-retry" onClick={() => setReloadToken(value => value + 1)}>重试</button>
      </div>
    )
  }
  if (active.data === null || active.loading) {
    return (
      <div className="atledger-view atledger-state-view" aria-live="polite">
        <div className="atledger-state-title">正在读取账本…</div>
      </div>
    )
  }
  return (
    <LedgerViewContent
      data={active.data}
      visibleRole={visibleRole}
      activeRefreshError={active.refreshError}
      onSelectRole={setSelectedRole}
      onRetry={() => setReloadToken(value => value + 1)}
      onReload={() => setReloadToken(value => value + 1)}
    />
  )
}
