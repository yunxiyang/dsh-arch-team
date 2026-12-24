import type { ReactNode } from 'react'
import { useEffect, useState } from 'react'
import {
  Button,
  IconLoadingOutlineRegular,
  IconRefreshOutlineRegular,
  Modal,
  Toast,
  Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives'

const STATE_ROUTE = 'api/dsh-arch-team/state'
const RESET_ROUTE = 'api/dsh-arch-team/reset'

function recordOf(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

function failureOf(value: unknown): string {
  const root = recordOf(value)
  const error = recordOf(root?.error)
  return typeof error?.message === 'string' ? error.message : '强制恢复失败'
}

function useTeamSession(sessionId: string | undefined, enabled: boolean): boolean {
  const [available, setAvailable] = useState(false)
  useEffect(() => {
    setAvailable(false)
    if (!enabled || sessionId === undefined || sessionId === '') return undefined
    const controller = new AbortController()
    let disposed = false
    void fetch(STATE_ROUTE, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId }),
      signal: controller.signal,
    }).then(async response => {
      const body: unknown = await response.json()
      if (!disposed) {
        const value = recordOf(recordOf(body)?.value)
        setAvailable(response.ok && recordOf(body)?.ok === true
          && (recordOf(body)?.recoveryRequired === true || value?.recoveryRequired === true
            || value?.role !== undefined))
      }
    }).catch(error => {
      if (!disposed && !(error instanceof DOMException && error.name === 'AbortError')) setAvailable(false)
    })
    return () => {
      disposed = true
      controller.abort()
    }
  }, [enabled, sessionId])
  return available
}

export function TeamRecoveryAction({
  sessionId,
  enabled = true,
}: {
  sessionId?: string | undefined
  enabled?: boolean
}): ReactNode {
  const available = useTeamSession(sessionId, enabled)
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [toast, setToast] = useState<{ text: string; seq: number } | null>(null)

  if (!available || sessionId === undefined) return null

  const close = (): void => {
    if (busy) return
    setOpen(false)
    setError(null)
  }

  const recover = async (): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      const response = await fetch(RESET_ROUTE, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId }),
      })
      const body: unknown = await response.json()
      if (!response.ok || recordOf(body)?.ok !== true) throw new Error(failureOf(body))
      setOpen(false)
      setToast(previous => ({ text: '团队已恢复到无工作状态', seq: (previous?.seq ?? 0) + 1 }))
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <Tooltip label="强制恢复团队" side="top" portal>
        <button
          type="button"
          className="atnet-recovery-button"
          aria-label="强制恢复团队"
          disabled={busy}
          onClick={() => {
            setError(null)
            setOpen(true)
          }}
        >
          {busy
            ? <IconLoadingOutlineRegular size={14} className="atnet-recovery-spin" />
            : <IconRefreshOutlineRegular size={14} />}
        </button>
      </Tooltip>
      <Modal
        open={open}
        onClose={close}
        title="强制恢复团队"
        closeLabel="关闭"
        tone="warning"
        description="这会停止当前团队中所有运行中的 Agent，取消等待中的提问，并清空团队账本。成员会话和历史记录会保留。"
        footer={(
          <>
            <Button variant="outline" disabled={busy} onClick={close}>取消</Button>
            <Button variant="primary" disabled={busy} onClick={() => { void recover() }}>
              {busy ? '正在恢复' : '强制恢复'}
            </Button>
          </>
        )}
      >
        {error === null
          ? <p className="atnet-recovery-hint">恢复后可以从当前会话继续发起新的团队工作。</p>
          : <p className="atnet-recovery-error" role="alert">{error}</p>}
      </Modal>
      {toast === null ? null : (
        <Toast
          key={toast.seq}
          text={toast.text}
          tone="success"
          onDone={() => { setToast(null) }}
        />
      )}
    </>
  )
}
