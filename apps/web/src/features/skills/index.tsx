import { useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import * as Dialog from '@radix-ui/react-dialog'
import { FileDown, Plus, Sparkles, X } from 'lucide-react'
import { Glass } from 'open-glass-ui'
import { LoadingState } from '../../components/LoadingState'
import { api, ApiError } from '../../api'
import s from './skills.module.scss'

interface Skill { name: string; when: string; instructions: string; outputFormat: string; roles: string[] | null }

export function SkillsPage() {
  const queryClient = useQueryClient()
  const file = useRef<HTMLInputElement>(null)
  const [detail, setDetail] = useState<Skill | null>(null)
  const [adding, setAdding] = useState(false)
  const [error, setError] = useState('')
  const catalog = useQuery({ queryKey: ['skills-catalog', 'all'], queryFn: ({ signal }) => api<Skill[]>('/api/skills/catalog', { signal }), staleTime: 60_000 })
  const save = useMutation({
    mutationFn: (payload: unknown) => api('/api/skills/import', { method: 'POST', body: payload }),
    onSuccess: () => { setAdding(false); setError(''); void queryClient.invalidateQueries({ queryKey: ['skills-catalog'] }) },
    onError: cause => setError(cause instanceof ApiError ? cause.code : '保存失败')
  })
  const create = useMutation({
    mutationFn: (payload: unknown) => api('/api/skills/create', { method: 'POST', body: payload }),
    onSuccess: () => { setAdding(false); setError(''); void queryClient.invalidateQueries({ queryKey: ['skills-catalog'] }) },
    onError: cause => setError(cause instanceof ApiError ? cause.code : '保存失败')
  })
  function importSkill(input: HTMLInputElement) {
    const selected = input.files?.[0]
    input.value = ''
    if (!selected) return
    selected.text().then(text => {
      try { save.mutate(JSON.parse(text)) } catch { setError('导入文件不是合法 JSON') }
    }).catch(() => setError('读取导入文件失败'))
  }
  return <main className={s.page}>
    <header className={s.header}><div><h1>Skills</h1><p>浏览、查看和管理本地 Skill 包。</p></div>
      <div className={s.actions}><input ref={file} hidden type="file" accept="application/json,.json" onChange={e => importSkill(e.currentTarget)} />
        <button onClick={() => file.current?.click()}><FileDown size={16} />导入 Skill</button>
        <button className={s.primary} onClick={() => { setError(''); setAdding(true) }}><Plus size={16} />新增 Skill</button></div>
    </header>
    {error && <p className={s.error} role="alert">{error}</p>}
    {catalog.isPending ? <LoadingState variant="section" rows={3} label="正在读取 Skills" /> : catalog.isError ? <p role="alert">读取 Skill 目录失败。</p> :
      <div className={s.cards}>{catalog.data?.map(skill => <button key={skill.name} className={s.card} onClick={() => setDetail(skill)}>
        <span className={s.icon}><Sparkles size={20} /></span><strong>{skill.name}</strong><p>{skill.when}</p>
        <small>{skill.roles?.join(' · ') ?? '会议流程'}</small>
      </button>)}</div>}
    <Dialog.Root open={!!detail} onOpenChange={open => !open && setDetail(null)}><Dialog.Portal>
      <Dialog.Overlay className={s.overlay} /><Dialog.Content className={s.dialog} aria-describedby={undefined}>
        <Dialog.Title><Sparkles size={18} />{detail?.name}</Dialog.Title><Dialog.Close className={s.close} aria-label="关闭"><X size={18} /></Dialog.Close>
        <p>{detail?.when}</p><h3>指令</h3><pre>{detail?.instructions}</pre><h3>输出格式</h3><pre>{detail?.outputFormat}</pre>
        <p className={s.hint}>可以在对话输入区选择此 Skill，或从详情中安装到项目 / Agent。</p>
      </Dialog.Content>
    </Dialog.Portal></Dialog.Root>
    <Dialog.Root open={adding} onOpenChange={setAdding}><Dialog.Portal>
      <Dialog.Overlay className={s.overlay} /><Dialog.Content className={s.dialog} aria-describedby={undefined}>
        <Dialog.Title>新增 Skill</Dialog.Title><Dialog.Close className={s.close} aria-label="关闭"><X size={18} /></Dialog.Close>
        <form onSubmit={event => { event.preventDefault(); const data = new FormData(event.currentTarget); create.mutate({ name: data.get('name'), when: data.get('when'), instructions: data.get('instructions'), outputFormat: data.get('outputFormat'), triggers: String(data.get('triggers') || '').split(',').map(x => x.trim()).filter(Boolean) }) }}>
          <label>名称<input name="name" pattern="[a-z][a-z0-9_-]{0,63}" required placeholder="例如 code-review" /></label>
          <label>适用场景<input name="when" required placeholder="一句话说明何时使用" /></label>
          <label>触发词<input name="triggers" placeholder="用逗号分隔，可选" /></label>
          <label>指令<textarea name="instructions" required rows={5} /></label>
          <label>输出格式<textarea name="outputFormat" required rows={3} /></label>
          <button className={s.primary} disabled={create.isPending}>{create.isPending ? '保存中…' : '确认新增'}</button>
        </form>
      </Dialog.Content>
    </Dialog.Portal></Dialog.Root>
  </main>
}
