import { useMemo } from 'react'
import type { MarkdownLabels } from '@deepseek-ai/dsh-client-ui-primitives'

export type MarkdownTranslator = ((key: string, params?: Record<string, unknown>) => string) | undefined

export function markdownLabelsOf(t?: MarkdownTranslator): MarkdownLabels {
  return {
    code: {
      copyLabel: t?.('copy') ?? '复制',
      copiedLabel: t?.('copied') ?? '已复制',
      toolbarLabels: {
        codeLabel: t?.('codeBlock.title') ?? '代码',
        wrapLabel: t?.('codeBlock.wrap') ?? '自动换行',
        unwrapLabel: t?.('codeBlock.unwrap') ?? '取消自动换行',
      },
    },
    footnotes: t?.('markdown.footnotes') ?? '脚注',
  }
}

export function useMarkdownLabels(t?: MarkdownTranslator): MarkdownLabels {
  return useMemo<MarkdownLabels>(() => markdownLabelsOf(t), [t])
}
