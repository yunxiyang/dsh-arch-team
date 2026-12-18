export const CACHE_GUARD_QUESTION_ID = 'architect-cache-prefix'

export const CACHE_GUARD_LABEL_COMPACT = '先压缩'
export const CACHE_GUARD_LABEL_STOP = '停止任务'
export const CACHE_GUARD_LABEL_SKIP = '跳过'

const RESTORE_MARKER = '<!-- dsh-arch-team:cache-guard:'
const RESTORE_SUFFIX = ' -->'

function escapeCommentPayload(value: string): string {
  return value.replaceAll('<', '\\u003c').replaceAll('>', '\\u003e')
}

export function formatCacheGuardDetail(restoreText: string): string {
  const payload = escapeCommentPayload(JSON.stringify({ restoreText }))
  return `${RESTORE_MARKER}${payload}${RESTORE_SUFFIX}`
}

export function parseCacheGuardDetail(detail: string | undefined): string {
  if (detail === undefined || detail === '') {
    throw new Error('缓存检查提示缺少输入还原信息')
  }
  const markerIndex = detail.indexOf(RESTORE_MARKER)
  if (markerIndex < 0) {
    throw new Error('缓存检查提示缺少输入还原信息')
  }
  const payloadStart = markerIndex + RESTORE_MARKER.length
  const payloadEnd = detail.indexOf(RESTORE_SUFFIX, payloadStart)
  if (payloadEnd < 0) {
    throw new Error('缓存检查提示的输入还原信息不完整')
  }

  let payload: unknown
  try {
    payload = JSON.parse(detail.slice(payloadStart, payloadEnd))
  } catch (error) {
    throw new Error('缓存检查提示的输入还原信息无法解析', { cause: error })
  }
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('缓存检查提示的输入还原信息格式无效')
  }
  const restoreText = (payload as { restoreText?: unknown }).restoreText
  if (typeof restoreText !== 'string') {
    throw new Error('缓存检查提示缺少待还原的输入文字')
  }
  return restoreText
}
