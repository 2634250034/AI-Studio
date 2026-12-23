import { useQuery } from '@tanstack/react-query'
import { FileDiff } from 'lucide-react'
import { api } from '../../api'
import { explain, type Selection } from './state'
import s from './git.module.scss'

export function Patch({ text }: { text: string }) {
  const lines = text.split('\n')
  let before = 0
  let after = 0
  let hunk = false
  return <pre className={s.patch} aria-label="统一差异">{lines.map((line, i) => {
    const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(line)
    if (header) {
      before = Number(header[1])
      after = Number(header[2])
      hunk = true
    }
    const kind = hunk && line.startsWith('+') ? 'add' : hunk && line.startsWith('-') ? 'remove'
      : hunk && line.startsWith(' ') ? 'context' : 'meta'
    return <span key={i} className={s.codeLine} data-kind={kind}>
      <i aria-hidden>{kind === 'remove' || kind === 'context' ? before++ : ''}</i>
      <i aria-hidden>{kind === 'add' || kind === 'context' ? after++ : ''}</i>
      <code>{line}</code>
    </span>
  })}</pre>
}

export function DiffView({ base, selection, revision }: {
  base: string; selection: Selection; revision: string
}) {
  const { file, side } = selection
  const query = useQuery({
    queryKey: ['git-diff', base, revision, side, file],
    queryFn: ({ signal }) => api<{text: string}>(base + 'diff?' + new URLSearchParams({ file, side }), { signal }),
    gcTime: 0
  })
  return <div className={s.diff}>
    <div className={s.diffTitle}><FileDiff size={16} /><strong>{file}</strong></div>
    <p className={s.hint}>{side === 'staged' ? '已暂存 · HEAD → 暂存区' : '未暂存 · 暂存区 → 工作区'}</p>
    {query.isPending ? <p className={s.hint}>正在获取差异…</p> : query.isError
      ? <p role="alert">{explain(query.error)}</p> : query.data.text
        ? <Patch text={query.data.text} /> : <p className={s.hint}>没有可显示的文本差异。</p>}
  </div>
}
