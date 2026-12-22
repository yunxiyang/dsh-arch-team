import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Tooltip } from '@deepseek-ai/dsh-client-ui-primitives'

const SILENT_MODE_ROUTE = 'api/dsh-arch-team/silent-mode'

function recordOf(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

function failureOf(value: unknown): string {
  const error = recordOf(recordOf(value)?.error)
  return typeof error?.message === 'string' ? error.message : '静默模式设置失败'
}

async function requestSilentMode(
  sessionId: string,
  enabled: boolean | undefined,
  signal?: AbortSignal,
): Promise<boolean> {
  const response = await fetch(SILENT_MODE_ROUTE, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(enabled === undefined ? { sessionId } : { sessionId, enabled }),
    ...signal === undefined ? {} : { signal },
  })
  const body: unknown = await response.json()
  const value = recordOf(recordOf(body)?.value)
  if (!response.ok || recordOf(body)?.ok !== true || typeof value?.enabled !== 'boolean') {
    throw new Error(failureOf(body))
  }
  return value.enabled
}

export function readSilentMode(sessionId: string, signal?: AbortSignal): Promise<boolean> {
  return requestSilentMode(sessionId, undefined, signal)
}

export function writeSilentMode(sessionId: string, enabled: boolean): Promise<boolean> {
  return requestSilentMode(sessionId, enabled)
}

function SilentModeIcon(): ReactNode {
  return (
    <svg viewBox="0 0 24 24" width="14" height="14" fill="none"
      stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"
      aria-hidden>
      <path d="M11 5 6 9H3v6h3l5 4V5Z" />
      <path d="m16 9 5 6" />
      <path d="m21 9-5 6" />
    </svg>
  )
}

export function SilentModeToggle({
  sessionId,
  enabled = true,
}: {
  sessionId: string
  enabled?: boolean
}): ReactNode {
  const [silent, setSilent] = useState(false)
  const [ready, setReady] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const generation = useRef(0)

  useEffect(() => {
    const currentGeneration = generation.current + 1
    generation.current = currentGeneration
    setSilent(false)
    setReady(false)
    setBusy(false)
    setError(null)
    if (!enabled || sessionId === '') return undefined
    const controller = new AbortController()
    let disposed = false
    void readSilentMode(sessionId, controller.signal).then(value => {
      if (!disposed && generation.current === currentGeneration) setSilent(value)
    }).catch((reason: unknown) => {
      if (disposed || (reason instanceof DOMException && reason.name === 'AbortError')) return
      if (generation.current === currentGeneration) {
        setError(reason instanceof Error ? reason.message : String(reason))
      }
    }).finally(() => {
      if (!disposed && generation.current === currentGeneration) setReady(true)
    })
    return () => {
      disposed = true
      controller.abort()
    }
  }, [enabled, sessionId])

  if (!enabled) return null

  const toggle = (): void => {
    if (busy || !ready) return
    const next = !silent
    const currentGeneration = generation.current
    setBusy(true)
    setError(null)
    void writeSilentMode(sessionId, next).then(value => {
      if (generation.current === currentGeneration) setSilent(value)
    }).catch((reason: unknown) => {
      if (generation.current === currentGeneration) {
        setError(reason instanceof Error ? reason.message : String(reason))
      }
    }).finally(() => {
      if (generation.current === currentGeneration) setBusy(false)
    })
  }

  const label = error ?? (silent
    ? '静默模式已开启：缓存变化时自动先压缩并继续'
    : '静默模式已关闭：缓存变化时询问是否先压缩')

  return (
    <Tooltip label={label} side="top" portal>
      <button
        type="button"
        className="atnet-silent-mode-button"
        aria-label={silent ? '关闭静默模式' : '开启静默模式'}
        aria-pressed={silent}
        data-active={silent ? 'true' : undefined}
        disabled={busy || !ready}
        onClick={toggle}
      >
        <SilentModeIcon />
      </button>
    </Tooltip>
  )
}
