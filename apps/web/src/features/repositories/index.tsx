import { useInfiniteQuery } from '@tanstack/react-query'
import { GitCommitHorizontal, RefreshCw } from 'lucide-react'
import { api } from '../../api'
import { LoadingState } from '../../components/LoadingState'
import s from './repositories.module.scss'

export { ProjectImport } from './ProjectImport'

interface Commit {
  hash: string
  author: string
  time: string
  subject: string
}
interface Page {
  items: Commit[]
  nextOffset: number | null
  repository: boolean
}
const date = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
})

export function CommitHistory({ projectId }: { projectId: string }) {
  const query = useInfiniteQuery({
    queryKey: ['commits', projectId], initialPageParam: 0,
    queryFn: ({ pageParam, signal }) =>
      api<Page>('/api/projects/' + encodeURIComponent(projectId) + '/commits?offset=' + pageParam, { signal }),
    getNextPageParam: page => page.nextOffset,
    retry: false
  })
  const all = query.data?.pages.flatMap(page => page.items) ?? []
  const commits = [...new Map(all.map(item => [item.hash, item])).values()]

  return <section className={s.history} aria-label="Git 提交记录">
    <header>
      <h2><GitCommitHorizontal size={19} />Git 提交记录</h2>
      <button disabled={query.isFetching} onClick={() => query.refetch()}><RefreshCw size={14} />刷新</button>
    </header>
    {query.isPending ? <LoadingState variant="section" rows={3} label="正在读取提交记录" /> : query.isError ?
      <p role="alert">无法读取提交记录，请检查仓库及项目权限。</p>
      : !query.data.pages[0].repository ? <p>此项目未关联 Git 仓库。上传文件不包含提交历史。</p>
      : !commits.length ? <p>仓库尚无提交。</p> : <>
        <p>当前分支 · 本机记录</p>
        <ol>{commits.map(item => <li key={item.hash}>
          <strong>{item.subject || '无提交说明'}</strong>
          <div><code title={item.hash}>{item.hash.slice(0, 8)}</code>
            <span>{item.author || '未知作者'}</span><time dateTime={item.time}>{date.format(new Date(item.time))}</time>
          </div>
        </li>)}</ol>
        {query.hasNextPage && <button disabled={query.isFetching} onClick={() => query.fetchNextPage()}>
          {query.isFetchingNextPage ? '读取中…' : '查看更多提交'}
        </button>}
      </>}
  </section>
}
