import { Glass } from 'open-glass-ui'
import { LoadingState } from './LoadingState'
import { useState } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { X } from 'lucide-react'
import type { Role, Profile } from '@studio/shared'
import { api, ApiError } from '../api'
import s from './profile.module.scss'

const roles = { frontend: '前端', ui: '设计', backend: '后端' } as const
type Versioned = Profile & { revision: number }

function split(value: string) {
  return Array.from(new Set(value.split(/[，,、\n]/).map(part => part.trim()).filter(Boolean)))
}

function ProfileEditor({ close }: { close: () => void }) {
  const [role, setRole] = useState<Role>('frontend')
  const client = useQueryClient()
  const profile = useQuery({
    queryKey: ['profile', role],
    queryFn: ({ signal }) => api<Versioned>('/api/profiles/' + role, { signal })
  })
  const save = useMutation({
    mutationFn: ({ role, ...body }: Versioned) => api<Versioned>('/api/profiles/' + role, { method: 'PUT', body }),
    onSuccess: data => {
      client.setQueryData(['profile', data.role], data)
      close()
    }
  })
  const conflict = save.error instanceof ApiError && save.error.status === 409
  const data = profile.data
  return <>
    <div className={s.switcher} role="group" aria-label="编辑角色">
      {(Object.keys(roles) as Role[]).map(key => <button key={key} disabled={save.isPending}
        aria-pressed={role === key} onClick={() => { save.reset(); setRole(key) }}>{roles[key]}</button>)}
    </div>
    {profile.isError ? <p role="alert">读取失败 <button onClick={() => profile.refetch()}>重试</button></p>
      : !data ? <LoadingState variant="section" label="正在读取画像" />
      : <form key={role + data.revision} onSubmit={event => {
        event.preventDefault()
        const fields = new FormData(event.currentTarget)
        save.mutate({
          role, revision: data.revision,
          focus_areas: split(String(fields.get('focus'))),
          excluded_topics: split(String(fields.get('exclude'))),
          response_bias: String(fields.get('bias')).trim()
        })
      }}>
        <label>关注领域<input name="focus" placeholder="多个关键词用逗号分隔" defaultValue={data.focus_areas.join('，')} /></label>
        <label>排除内容<input name="exclude" placeholder="填写要过滤的关键词" defaultValue={data.excluded_topics.join('，')} /></label>
        <label>回答偏好<textarea name="bias" placeholder="例如，先列行动项，再说明依赖" defaultValue={data.response_bias} rows={3} maxLength={2000} /></label>
        {conflict ? <p role="alert">画像已更新。<button type="button" onClick={() => {
          void profile.refetch(); save.reset()
        }}>重新载入最新版本</button></p> : save.isError && <p role="alert">保存失败，请检查内容和连接。</p>}
        <footer><button type="button" onClick={close}>取消</button>
          <button className={s.primary} disabled={save.isPending || conflict || profile.isFetching}>{save.isPending ? '保存中…' : '保存'}</button></footer>
      </form>}
  </>
}

export function ProfileDialog({ open, close }: { open: boolean; close(): void }) {
  return <Dialog.Root open={open} onOpenChange={value => { if (!value) close() }}>
    <Dialog.Portal>
      <Dialog.Overlay className={s.shade} />
      <Dialog.Content asChild>
        <Glass material="frosted" className={s.modal}>
          <Dialog.Close className={s.close} aria-label="关闭角色画像"><X size={18} /></Dialog.Close>
          <Dialog.Title>角色画像</Dialog.Title>
          <Dialog.Description>保存后会刷新当前打开的同角色总结，可能产生模型费用。</Dialog.Description>
          <ProfileEditor close={close} />
        </Glass>
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>
}
