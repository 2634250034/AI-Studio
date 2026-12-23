import { FileMinus2, FilePenLine, FilePlus2 } from 'lucide-react'
import type { FileChange } from '@studio/shared'
import s from './steps.module.scss'

const actions = {
  create: { title: '新增', Icon: FilePlus2 },
  modify: { title: '修改', Icon: FilePenLine },
  delete: { title: '删除', Icon: FileMinus2 }
}

export function ChangedFiles({ changes }: { changes: FileChange[] }) {
  const count = new Set(changes.map(item => item.path)).size
  return <section className={s.changes} aria-label="本轮文件变更">
    <strong>已变更 {count} 个文件{changes.length > count && ' · ' + changes.length + ' 次操作'}</strong>
    <ul>
      {changes.map(({ id, path, kind, added, removed }) => {
        const { title, Icon } = actions[kind]
        return <li key={id}>
          <Icon size={15} /><span>{title}</span><bdi dir="ltr">{path}</bdi>
          <span>+{added}</span><span>−{removed}</span>
        </li>
      })}
    </ul>
  </section>
}
