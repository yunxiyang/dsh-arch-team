import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { loadRealPrimitives } from './real-markdown-primitives.ts'

const primitives = loadRealPrimitives()
vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => primitives)
const { LedgerViewContent } = await import('../src/client/ledger-view.tsx')

const labels = {
  code: {
    copyLabel: '复制',
    copiedLabel: '已复制',
    toolbarLabels: { codeLabel: '代码', wrapLabel: '自动换行', unwrapLabel: '取消自动换行' },
  },
  footnotes: '脚注',
}
const MarkdownText = primitives.MarkdownText as unknown as (props: Record<string, unknown>) => unknown
const html = (value: unknown): string => renderToStaticMarkup(createElement(value as never))

describe('real host MarkdownText rendered inside the ledger', () => {
  it('renders item bodies and every correction with GFM Markdown semantics', () => {
    const longBody = '## 原文标题\n\n**加粗原文** ' + '很长的原文'.repeat(120) + '\n\n- 项一\n- 项二'
    const markup = renderToStaticMarkup(createElement(LedgerViewContent as never, {
      data: {
        rootSessionId: 'architect-1', sessionId: 'architect-1', role: 'architect', ledgerRevision: 8, balanceRevision: 4,
        initialized: true, recoveryRequired: false, roles: [],
        items: [{
          channel: 'blocking_question', from: 'executor', to: 'commander', fromName: '执行者', toName: '指挥官',
          delivery: null, deliveryLabel: null, createdAt: 1, canConfirmReceipt: true, body: longBody,
          corrections: [
            { at: 2, by: 'commander', byName: '指挥官', content: '### 纠正 1\n\n- 调整 `foo`' },
            { at: 3, by: 'commander', byName: '指挥官', content: '## 纠正 2\n\n**纠正正文**\n\n> 引用' },
          ],
        }],
        personal: null,
      },
      visibleRole: null,
      activeRefreshError: null,
      onSelectRole: () => undefined,
      onRetry: () => undefined,
      onReload: () => undefined,
    } as never))
    expect(markup).toContain('<h2>原文标题</h2>')
    expect(markup).toContain('<strong>加粗原文</strong>')
    expect(markup).toContain('<ul><li>项一</li><li>项二</li></ul>')
    expect(markup).toContain('很长的原文'.repeat(120))
    expect(markup).toContain('<h3>纠正 1</h3>')
    expect(markup).toContain('<code>foo</code>')
    expect(markup).toContain('<h2>纠正 2</h2>')
    expect(markup).toContain('<strong>纠正正文</strong>')
    expect(markup).toContain('<blockquote>')
    expect(markup).not.toContain('<pre class="atledger-body')
    expect(markup).not.toContain('<pre class="atledger-correction-body')
  })

  it('keeps host Markdown safety defaults: no raw HTML, rejected scripts/links, safe HTTP(S) images only', () => {
    const text = [
      '<script>alert(1)</script>',
      '',
      '[危险](javascript:alert(1))',
      '',
      '[安全](https://example.com/docs)',
      '',
      '![图](https://example.com/pic.png)',
    ].join('\n')
    const markup = renderToStaticMarkup(createElement(MarkdownText as never, {
      text, labels, omitHtml: true, textInteractionSource: true,
    }))
    expect(markup).not.toContain('<script')
    expect(markup).not.toContain('javascript:')
    expect(markup).toContain('href="https://example.com/docs"')
    expect(markup).toContain('rel="noopener noreferrer"')
    expect(markup).toContain('src="https://example.com/pic.png"')
    expect(markup).toMatch(/referrerPolicy="no-referrer"|referrerpolicy="no-referrer"/)
    expect(markup).not.toContain('<img src="x')
  })
})
