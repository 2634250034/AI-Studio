import { FileMinus2, FilePenLine, FilePlus2 } from 'lucide-react'
import type { FileChange } from '@studio/shared'
import { useContext } from 'react'
import { OpenChanges } from '../inspector/tabs'
import { UndoTurn } from '../inspector/UndoTurn'
import s from './steps.module.scss'

const actions = {
  create: { title: '新增', Icon: FilePlus2 },
  modify: { title: '修改', Icon: FilePenLine },
  delete: { title: '删除', Icon: FileMinus2 }
}

export function ChangedFiles({ changes, traceId, busy }: { changes: FileChange[]; traceId?: string; busy?: boolean }) {
  const open = useContext(OpenChanges)
  const count = new Set(changes.map(item => item.path)).size
  return <section className={s.changes} aria-label="本轮文件变更">
    <header><strong>已变更 {count} 个文件{changes.length > count && ' · ' + changes.length + ' 次操作'}</strong>
      {traceId && open && <>
        {changes.length > 1 && <button onClick={() => open(traceId, changes)}>查看全部</button>}
        <UndoTurn changes={changes} traceId={traceId} disabled={busy} />
      </>}
    </header>
    <ul>
      {changes.map(change => {
        const { id, path, kind, added, removed } = change
        const { title, Icon } = actions[kind]
        return <li key={id}><button disabled={!traceId || !open}
          onClick={() => traceId && open?.(traceId, [change])} title={'查看变更 · ' + path}>
          <Icon size={15} /><span>{title}</span><bdi dir="ltr">{path}</bdi>
          <span>+{added}</span><span>−{removed}</span>
        </button></li>
      })}
    </ul>
  </section>
}
