import { expect, it } from 'vitest'
import type { Layers } from '@studio/shared'
import { textCounter, textTokens } from '@studio/shared/tokens'
import { createCalibration, estimateTokens } from '../src/context/tokens'

it('keeps incremental edits consistent with local tokenization for mixed languages and special literals', () => {
  const counter = textCounter()
  for (const s of ['中文', '中文🙂', 'const x = "中文🙂"', '<|endoftext|>', '']) {
    expect(counter.update(s)).toBe(textTokens(s))
  }
})

it('discards calibration when model, conversation, replayed prefix or selected skills change', () => {
  const calibration = createCalibration()
  const base: Layers = ['base', { tools: [], skills: [] }, { profile: null, skills: [] },
    { snapshot: null, roleAnchor: null, messages: [{ id: 'a', role: 'user', text: 'test' }] }]
  calibration.record('one', 'm', base, 300)
  expect(calibration.estimate('one', 'm', base)).toBe(300)
  expect(calibration.estimate('two', 'm', base)).toBe(estimateTokens(base))
  expect(calibration.estimate('one', 'second', base)).toBe(estimateTokens(base))
  const changed: Layers = [base[0], { tools: [], skills: [{ name: 'a', when: 'b' }] }, base[2], base[3]]
  expect(calibration.estimate('one', 'm', changed)).toBe(estimateTokens(changed))
  const replaced: Layers = [base[0], base[1], base[2], { ...base[3], messages: [] }]
  expect(calibration.estimate('one', 'm', replaced)).toBe(estimateTokens(replaced))
})
