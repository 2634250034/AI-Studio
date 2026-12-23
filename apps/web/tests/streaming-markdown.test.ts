import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { it, expect } from 'vitest'
import Answer, { streamingBlocks } from '../src/features/chat/MarkdownAnswer'

it('keeps a multi-line code fence, table and ordinary paragraphs intact', () => {
  const text = '说明\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n~~~ts\nconst a = 1\n\nconst b = 2'
  const blocks = streamingBlocks(text)
  expect(blocks.join('')).toBe(text)
  expect(blocks).toHaveLength(3)
  const html = renderToStaticMarkup(createElement(Answer, { text, streaming: true }))
  expect(html).toContain('<table>')
  expect(html).toContain('<pre>')
  expect(html).toContain('const b = 2')
})
