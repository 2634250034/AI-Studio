import { useEffect, useRef } from 'react'

// A cosine falloff leaves both the centre and the edge of the wave smooth.
export function dockWeight(distance: number) {
  const radius = 104
  return Math.abs(distance) >= radius ? 0 : (1 + Math.cos(Math.PI * distance / radius)) / 2
}

export function useDockMotion(folded: boolean) {
  const rail = useRef<HTMLElement>(null)
  useEffect(() => {
    const nav = rail.current
    if (!nav) return
    const media = matchMedia('(any-hover: hover) and (any-pointer: fine) and (prefers-reduced-motion: no-preference)')
    let dispose: (() => void) | undefined
    let version = 0

    async function setup() {
      const current = ++version
      dispose?.()
      if (!media.matches || !nav) return
      const { gsap } = await import('gsap')
      if (current !== version) return
      const cursor = { y: 0, amount: 0 }
      const centres = new Map<HTMLElement, number>()
      let inside = false
      function clear(item: HTMLElement) {
        item.style.removeProperty('--dock')
        item.style.removeProperty('--spread')
      }
      // Read stationary button bounds, including rows added by expansion or pagination.
      const measure = () => {
        const list = nav.querySelector('[data-dock-list]')?.getBoundingClientRect()
        const previous = new Set(centres.keys())
        centres.clear()
        nav.querySelectorAll<HTMLElement>('[data-dock], [data-history-dock]').forEach(item => {
          const box = item.getBoundingClientRect()
          if (!box.height) return
          if (list && item.hasAttribute('data-history-dock') && (box.bottom <= list.top || box.top >= list.bottom)) return
          centres.set(item, box.top + box.height / 2)
          previous.delete(item)
        })
        previous.forEach(clear)
      }
      function draw() {
        centres.forEach((centre, item) => {
          const distance = centre - cursor.y
          const strength = cursor.amount * dockWeight(distance)
          if (!strength) {
            if (item.style.getPropertyValue('--dock')) clear(item)
            return
          }
          item.style.setProperty('--dock', String(strength))
          item.style.setProperty('--spread', (distance * strength * (folded ? 0.23 : 0.1)) + 'px')
        })
      }
      const follow = gsap.quickTo(cursor, 'y', { duration: 0.13, ease: 'power2.out', onUpdate: draw })
      const amplify = gsap.quickTo(cursor, 'amount', { duration: 0.22, ease: 'power2.out', onUpdate: draw })
      function move(event: PointerEvent) {
        if (event.pointerType !== 'mouse') return
        if (!inside) {
          measure()
          inside = true
          follow(event.clientY, event.clientY)
          amplify(1)
        } else follow(event.clientY)
      }
      function reset() {
        if (!inside) return
        inside = false
        amplify(0)
      }
      function refresh() {
        if (!inside) return
        measure()
        draw()
      }
      const changes = new MutationObserver(refresh)
      changes.observe(nav, { childList: true, subtree: true })
      nav.addEventListener('pointermove', move)
      nav.addEventListener('pointerleave', reset)
      nav.addEventListener('pointercancel', reset)
      nav.addEventListener('scroll', refresh, true)
      window.addEventListener('resize', refresh)
      window.addEventListener('blur', reset)
      dispose = () => {
        nav.removeEventListener('pointermove', move)
        nav.removeEventListener('pointerleave', reset)
        nav.removeEventListener('pointercancel', reset)
        changes.disconnect()
        nav.removeEventListener('scroll', refresh, true)
        window.removeEventListener('resize', refresh)
        window.removeEventListener('blur', reset)
        gsap.killTweensOf(cursor)
        centres.forEach((_, item) => clear(item))
      }
    }

    void setup()
    media.addEventListener('change', setup)
    return () => {
      version++
      media.removeEventListener('change', setup)
      dispose?.()
    }
  }, [folded])
  return rail
}
