import { expect, it } from 'vitest'
import { dockWeight } from '../src/components/useDockMotion'

it('magnifies a centred icon and its neighbours in both sidebar layouts', () => {
  for (const gap of [42, 46]) {
    expect(dockWeight(0)).toBe(1)
    expect(dockWeight(gap)).toBeGreaterThan(dockWeight(2 * gap))
    expect(dockWeight(2 * gap)).toBeGreaterThan(0)
    expect(dockWeight(3 * gap)).toBe(0)
    expect(dockWeight(-gap / 2)).toBe(dockWeight(gap / 2))
  }
})

it('decays smoothly to zero without overshooting or favouring a direction', () => {
  for (let distance = 1; distance <= 150; distance++) {
    expect(dockWeight(distance)).toBe(dockWeight(-distance))
    expect(dockWeight(distance)).toBeLessThanOrEqual(dockWeight(distance - 1))
    expect(dockWeight(distance)).toBeGreaterThanOrEqual(0)
  }
  expect(dockWeight(104)).toBe(0)
  expect(dockWeight(103)).toBeLessThan(0.001)
})
