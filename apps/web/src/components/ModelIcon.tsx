import { Cpu } from 'lucide-react'
import type { ApiPreset } from '@studio/shared'
import s from './modelIcon.module.scss'

interface Props {
  brand?: ApiPreset | 'google'
  size?: number
}

export function ModelIcon({ brand, size = 18 }: Props) {
  if (!brand) return <Cpu size={size} aria-hidden />
  return <img className={s.mark} data-brand={brand} src={'/brands/' + brand + '.svg'}
    width={size} height={size} alt="" aria-hidden />
}
