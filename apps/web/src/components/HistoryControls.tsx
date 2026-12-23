import { useLayoutEffect, useState } from 'react'
import { ArrowLeft, ArrowRight } from 'lucide-react'
import { Glass } from 'open-glass-ui'
import { useLocation, useNavigate, useNavigationType } from 'react-router-dom'
import styles from '../App.module.scss'

interface Trail {
  keys: string[]
  index: number
}

// Only allow travel between entries seen since this workspace mounted.
export function visit(trail: Trail, action: 'PUSH' | 'REPLACE' | 'POP', key: string): Trail {
  const { keys, index } = trail
  if (keys[index] === key) return trail
  if (action === 'PUSH') return { keys: [...keys.slice(0, index + 1), key], index: index + 1 }
  if (action === 'REPLACE') return { keys: keys.map((entry, i) => i === index ? key : entry), index }
  const target = keys.indexOf(key)
  return target < 0 ? { keys: [key], index: 0 } : { keys, index: target }
}

export function HistoryControls() {
  const navigate = useNavigate()
  const { key } = useLocation()
  const action = useNavigationType()
  const [trail, setTrail] = useState<Trail>({ keys: [key], index: 0 })
  useLayoutEffect(() => {
    setTrail(previous => visit(previous, action, key))
  }, [action, key])

  return <Glass className={styles.history} material="regular" role="group" aria-label="浏览历史">
    <button type="button" aria-label="后退" title="后退" disabled={trail.index === 0}
      onClick={() => navigate(-1)}><ArrowLeft size={16} /></button>
    <button type="button" aria-label="前进" title="前进" disabled={trail.index === trail.keys.length - 1}
      onClick={() => navigate(1)}><ArrowRight size={16} /></button>
  </Glass>
}
