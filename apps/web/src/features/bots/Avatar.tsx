import type { BotIdentity } from '@studio/shared'
import s from './bots.module.scss'

// Preserve existing avatar IDs so saved Bots use the new artwork without a migration.
const animals = {
  manager: 'lion', product: 'fox', design: 'cat', frontend: 'raccoon', backend: 'bear',
  architect: 'owl', qa: 'rabbit', review: 'wolf', ops: 'tiger', meeting: 'koala', custom: 'panda'
}

export function animalImage(kind: BotIdentity['avatar']) {
  return '/animals/' + animals[kind] + '.png'
}

export function Avatar({ kind }: { kind: BotIdentity['avatar'] }) {
  return <span className={s.avatar} data-kind={kind} aria-hidden>
    <img src={animalImage(kind)} alt="" width={40} height={40} />
  </span>
}
