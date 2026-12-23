import { Bot, ClipboardCheck, CodeXml, FilePenLine, Layers3, ListChecks, MessagesSquare, Palette, Rocket, Server, ShieldCheck } from 'lucide-react'
import type { BotIdentity } from '@studio/shared'
import s from './bots.module.scss'

const icons = {
  manager: ListChecks, product: FilePenLine, design: Palette, frontend: CodeXml, backend: Server,
  architect: Layers3, qa: ClipboardCheck, review: ShieldCheck, ops: Rocket, meeting: MessagesSquare, custom: Bot
}

export function Avatar({ kind }: { kind: BotIdentity['avatar'] }) {
  const Icon = icons[kind]
  return <span className={s.avatar} data-kind={kind} aria-hidden><Icon size={24} /></span>
}
