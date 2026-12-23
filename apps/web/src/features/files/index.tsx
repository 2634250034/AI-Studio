import { useEffect, useId, useRef, useState } from 'react'
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query'
import { ChevronLeft, ChevronRight, FileCode2, FileText, Folder, FolderOpen, LockKeyhole, RotateCw, WrapText } from 'lucide-react'
import { Glass } from 'open-glass-ui'
import { z } from 'zod'
import { api } from '../../api'
import s from './files.module.scss'

const directory = z.object({
  entries: z.array(z.object({ name: z.string().min(1), kind: z.enum(['directory', 'file']) })),
  nextOffset: z.int().positive().nullable()
})
const content = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('text'), text: z.string(), size: z.int().nonnegative() }),
  z.object({ kind: z.enum(['large', 'binary']), size: z.int().nonnegative() }),
  z.object({ kind: z.literal('protected') })
])

interface TreeProps {
  projectId: string
  path: string
  selected: string
  select(path: string): void
}

function fileUrl(projectId: string, path: string, offset?: number) {
  const endpoint = '/api/projects/' + encodeURIComponent(projectId) + '/files'
  const query = new URLSearchParams({ path })
  if (offset === undefined) return endpoint + '/content?' + query
  query.set('offset', String(offset))
  return endpoint + '?' + query
}

function FolderItem({ name, ...tree }: TreeProps & { name: string }) {
  const [expanded, setExpanded] = useState(false)
  const id = useId()
  const Icon = expanded ? FolderOpen : Folder
  return <li>
    <button className={s.entry} aria-expanded={expanded} aria-controls={id} title={name}
      onClick={() => setExpanded(!expanded)} onKeyDown={e => {
        if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
          e.preventDefault()
          setExpanded(e.key === 'ArrowRight')
        }
      }}>
      <ChevronRight size={13} className={s.arrow} /><Icon size={16} className={s.folder} />
      <span>{name}</span>
    </button>
    <div id={id} hidden={!expanded} className={s.nested}>{expanded && <Directory {...tree} />}</div>
  </li>
}

function Directory(props: TreeProps) {
  const { projectId, path, selected, select } = props
  const query = useInfiniteQuery({
    queryKey: ['files', projectId, 'tree', path],
    initialPageParam: 0,
    queryFn: async ({ pageParam, signal }) =>
      directory.parse(await api(fileUrl(projectId, path, pageParam), { signal })),
    getNextPageParam: page => page.nextOffset,
    refetchOnWindowFocus: true,
    gcTime: 0
  })
  const entries = query.data?.pages.flatMap(page => page.entries) ?? []
  if (query.isError) return <button className={s.retry} onClick={() => query.refetch()}>目录不可用，重试</button>
  if (query.isPending) return <p className={s.empty} role="status">正在读取…</p>
  return <>
    {entries.length === 0 && !query.hasNextPage && <p className={s.empty}>无可显示的文件</p>}
    <ul>{entries.map(({ name, kind }) => {
      const file = path ? path + '/' + name : name
      if (kind === 'directory') return <FolderItem key={file} {...props} path={file} name={name} />
      const Icon = /\.(?:[jt]sx?|css|s[ac]ss|json|py|html|go|rs|vue|java|sh)$/i.test(name) ? FileCode2 : FileText
      return <li key={file}>
        <button className={s.entry} aria-current={selected === file ? 'true' : undefined}
          title={name} onClick={() => select(file)}><Icon size={16} /><span>{name}</span></button>
      </li>
    })}</ul>
    {query.hasNextPage && <button className={s.retry} disabled={query.isFetching}
      onClick={() => query.fetchNextPage()}>加载更多</button>}
  </>
}

export function FileContent({ value, wrap }: { value: z.infer<typeof content>; wrap: boolean }) {
  if (value.kind === 'protected') return <p className={s.message}>文件可能含敏感信息，已隐藏内容。</p>
  if (value.kind === 'large') return <p className={s.message}>文件超过 512 KiB，无法在线查看。</p>
  if (value.kind !== 'text') return <p className={s.message}>仅支持 UTF-8 文本，无法显示二进制或其他编码的文件。</p>
  if (!value.text.length) return <p className={s.message}>这是一个空文件。</p>
  const lines = value.text.split(/\r\n?|\n/).length
  return <pre className={s.text} data-wrap={wrap}>
    {!wrap && lines <= 5000 && <span className={s.lines} aria-hidden>
      {Array.from({ length: lines }, (_, i) => i + 1).join('\n')}
    </span>}
    <code>{value.text}</code>
  </pre>
}

function Explorer({ projectId }: { projectId: string }) {
  const [selected, select] = useState('')
  const [wrap, setWrap] = useState(false)
  const back = useRef<HTMLButtonElement>(null)
  const tree = useRef<HTMLElement>(null)
  const client = useQueryClient()
  const file = useQuery({
    queryKey: ['files', projectId, 'content', selected],
    queryFn: async ({ signal }) => content.parse(await api(fileUrl(projectId, selected), { signal })),
    enabled: !!selected,
    refetchOnWindowFocus: true,
    gcTime: 0,
    retry: false
  })
  useEffect(() => {
    if (selected && back.current?.offsetWidth) back.current.focus({ preventScroll: true })
    if (!selected) tree.current?.querySelector<HTMLButtonElement>('li button')?.focus({ preventScroll: true })
  }, [selected])
  return <section className={s.page} aria-label="项目文件" data-reading={!!selected}>
    <div className={s.layout}>
      <nav className={s.tree} aria-label="文件树" ref={tree}>
        <header>
          <h2>文件目录</h2>
          <button className={s.icon} aria-label="刷新目录与文件" title="刷新目录与文件"
            onClick={() => client.invalidateQueries({ queryKey: ['files', projectId] })}><RotateCw size={15} /></button>
        </header>
        <div className={s.browser}>
          <Directory projectId={projectId} path="" selected={selected} select={select} />
        </div>
        <div className={s.note}><LockKeyhole size={13} />已隐藏受保护的文件</div>
      </nav>
      <div className={s.reader}>
        {!selected ? <div className={s.placeholder}>
          <Glass className={s.symbol} material="regular"><FileText size={27} /></Glass>
          <h2>选择文件</h2><p>从左侧目录打开文本文件，只读查看。</p>
        </div> : <>
          <header>
            <button ref={back} className={s.back} aria-label="返回文件目录" onClick={() => select('')}>
              <ChevronLeft size={18} />
            </button>
            <div className={s.path} title={selected}><bdi dir="ltr">{selected}</bdi></div>
            <button className={s.icon} aria-pressed={wrap} aria-label="自动换行" title="自动换行"
              onClick={() => setWrap(!wrap)}><WrapText size={16} /></button>
          </header>
          {file.isError ? <p className={s.message} role="alert">文件不可用或无权限。
            <button className={s.retry} onClick={() => file.refetch()}>重新读取</button></p>
            : file.isPending ? <p className={s.message} role="status">正在读取文件…</p>
              : <FileContent key={selected} value={file.data} wrap={wrap} />}
        </>}
      </div>
    </div>
  </section>
}

export function FilesPage({ projectId }: { projectId: string }) {
  return <Explorer key={projectId} projectId={projectId} />
}
