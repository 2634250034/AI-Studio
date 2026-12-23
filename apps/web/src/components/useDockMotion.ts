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
      const items = Array.from(nav.querySelectorAll<HTMLElement>('[data-dock]'))
      const cursor = { y: 0, amount: 0 }
      let centres: number[] = []
      function draw() {
        items.forEach((item, i) => {
          const distance = centres[i] - cursor.y
          const strength = cursor.amount * dockWeight(distance)
          item.style.setProperty('--dock', String(strength))
          item.style.setProperty('--spread', (distance * strength * (folded ? 0.23 : 0.1)) + 'px')
        })
      }
      const follow = gsap.quickTo(cursor, 'y', { duration: 0.13, ease: 'power2.out', onUpdate: draw })
      const amplify = gsap.quickTo(cursor, 'amount', { duration: 0.22, ease: 'power2.out', onUpdate: draw })
      let inside = false
      function move(event: PointerEvent) {
        if (event.pointerType !== 'mouse') return
        // Measure the untransformed hit targets so magnification never moves the hover centre.
        centres = items.map(item => {
          const box = item.getBoundingClientRect()
          return box.top + box.height / 2
        })
        if (!inside) {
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
      nav.addEventListener('pointermove', move)
      nav.addEventListener('pointerleave', reset)
      nav.addEventListener('pointercancel', reset)
      nav.addEventListener('scroll', reset)
      window.addEventListener('blur', reset)
      dispose = () => {
        nav.removeEventListener('pointermove', move)
        nav.removeEventListener('pointerleave', reset)
        nav.removeEventListener('pointercancel', reset)
        nav.removeEventListener('scroll', reset)
        window.removeEventListener('blur', reset)
        gsap.killTweensOf(cursor)
        items.forEach(item => {
          item.style.removeProperty('--dock')
          item.style.removeProperty('--spread')
        })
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
