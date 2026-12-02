import { describe, expect, it } from 'vitest'
import { renderMarkdown } from '../markdown-renderer'

describe('passive Markdown snapshot rendering', () => {
  it('renders headings and emphasis without activating URLs, images or code actions', () => {
    const text = '# 会议纪要\n\n**重点** [链接](https://example.com/private) ![截图](https://example.com/pixel.png)\n\n```txt\nsample\n```\n\n<script>alert(1)</script>'
    const html = renderMarkdown(text, { passive: true, codeBlockCopy: false })
    expect(html).toContain('<h1>会议纪要</h1>')
    expect(html).toContain('<strong>重点</strong>')
    expect(html).toContain('链接')
    expect(html).toContain('截图')
    expect(html).toContain('sample')
    expect(html).not.toMatch(/<a\s|<img\b|https:\/\/example\.com|<button\b|<script\b/)
    expect(renderMarkdown(text)).toContain('<img src="https://example.com/pixel.png"')
  })
})
