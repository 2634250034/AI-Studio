import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import * as Dialog from '@radix-ui/react-dialog'
import { Check, ChevronRight, Sparkles, Store, X } from 'lucide-react'
import { useState } from 'react'
import type { Role } from '@studio/shared'
import { api, ApiError } from '../../api'
import type { useChat } from './useChat'
import s from './chat.module.scss'

interface Skill { name: string; when: string; instructions: string; outputFormat: string; roles: Role[] | null }

export function SkillBar({ chat }: { chat: ReturnType<typeof useChat> }) {
  const { settings } = chat
  const [selected, setSelected] = useState<Skill | null>(null)
  const [installOpen, setInstallOpen] = useState(false)
  const [target, setTarget] = useState<'project' | 'agent'>('project')
  const client = useQueryClient()
  const catalog = useQuery({
    queryKey: ['skills-catalog', 'all'], queryFn: ({ signal }) => api<Skill[]>('/api/skills/catalog', { signal }), staleTime: 60_000
  })
  const install = useMutation({
    mutationFn: () => api('/api/skills/install', { method: 'POST', body: {
      name: selected!.name, target, projectId: settings.project?.id, agentId: settings.botId ?? 'default'
    } }),
    onSuccess: () => { setInstallOpen(false); void client.invalidateQueries({ queryKey: ['skills-catalog'] }) }
  })
  const items = catalog.data ?? []
  if (!items.length && !catalog.isPending) return null
  return <>
    <div className={s.skillBar} aria-label="可用 Skills">
      <div className={s.skillScroller}>
        {items.map(item => <button key={item.name} className={s.skillChip} aria-pressed={settings.skill === item.name}
          onClick={() => { chat.settings.setSkill(item.name); setSelected(item) }} title={item.when}>
          <Sparkles size={15} /><span>{item.name}</span>{settings.skill === item.name && <Check size={14} />}
        </button>)}
        <button className={s.skillStore} onClick={() => setSelected(items[0] ?? null)}><Store size={15} />技能商店<ChevronRight size={14} /></button>
      </div>
    </div>
    <Dialog.Root open={!!selected} onOpenChange={open => { if (!open) { setSelected(null); setInstallOpen(false) } }}>
      <Dialog.Portal>
        <Dialog.Overlay className={s.skillShade} />
        <Dialog.Content className={s.skillDialog} aria-describedby={undefined}>
          <Dialog.Title><Sparkles size={18} />{selected?.name}</Dialog.Title>
          <Dialog.Close className={s.skillClose} aria-label="关闭"><X size={18} /></Dialog.Close>
          <p>{selected?.when}</p>
          <h4>适用说明</h4><pre>{selected?.instructions}</pre>
          <h4>输出约束</h4><pre>{selected?.outputFormat}</pre>
          {!installOpen ? <div className={s.skillActions}>
            <button onClick={() => { if (selected) chat.settings.setSkill(selected.name); setSelected(null) }}>用于当前对话</button>
            <button onClick={() => setInstallOpen(true)}>安装 Skill</button>
          </div> : <div className={s.installBox}>
            <strong>安装到</strong>
            <label><input type="radio" checked={target === 'project'} onChange={() => setTarget('project')} disabled={!settings.project} />当前项目</label>
            <label><input type="radio" checked={target === 'agent'} onChange={() => setTarget('agent')} />当前 Agent</label>
            {!settings.project && <small>请先选择项目才能安装到项目目录。</small>}
            {install.error instanceof ApiError && <p role="alert">安装失败：{install.error.code}</p>}
            <button disabled={install.isPending || (target === 'project' && !settings.project)} onClick={() => install.mutate()}>
              {install.isPending ? '安装中…' : '确认安装'}
            </button>
          </div>}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  </>
}
