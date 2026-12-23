import { createElement as h } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { GlassSelect } from '../src/components/GlassSelect'

const options = [{ value: '', label: '普通对话' }, { value: 'id', label: '小乔', hint: '产品经理' }]
const props = { label: '助手', value: '', options, onChange: () => {} }

it('treats the empty string as a valid choice and does not submit its containing form', () => {
  const html = renderToStaticMarkup(h(GlassSelect, props))
  expect(html).toContain('助手 · 普通对话')
  expect(html).toContain('type="button"')
  expect(html).toContain('aria-expanded="false"')
  expect(html).not.toContain('<select')
  expect(html).not.toContain('disabled')
})

it('keeps empty lists disabled unless an alternate action is available', () => {
  const empty = { ...props, options: [], placeholder: '还没有项目' }
  expect(renderToStaticMarkup(h(GlassSelect, empty))).toContain('disabled')
  const action = { label: '添加项目', icon: null, run: () => {} }
  const html = renderToStaticMarkup(h(GlassSelect, { ...empty, action }))
  expect(html).toContain('还没有项目')
  expect(html).not.toContain('disabled')
})

it('renders only the selected icon and label when closed, including in read-only mode', () => {
  const html = renderToStaticMarkup(h(GlassSelect, {
    ...props, value: 'id', disabled: true, options: [options[0], { ...options[1], icon: h('img', { alt: 'avatar' }) }]
  }))
  expect(html).toContain('助手 · 小乔')
  expect(html).toContain('alt="avatar"')
  expect(html).toContain('disabled')
  expect(html).not.toContain('普通对话')
})
