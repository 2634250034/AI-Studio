import * as Dialog from '@radix-ui/react-dialog'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { Undo2 } from 'lucide-react'
import type { FileChange } from '@studio/shared'
import { api, ApiError } from '../../api'
import s from './inspector.module.scss'

const errors: Record<string, string> = {
  VERSION_CONFLICT: '文件已变化或此轮已撤销。为保护后续修改，本次没有覆盖文件。',
  CONVERSATION_BUSY: '项目中仍有任务正在执行，请在结束后再撤销。',
  ROLLBACK_INCOMPLETE: '撤销遇到异常，部分文件未能恢复。请检查项目文件和 Git 差异。'
}

export function UndoTurn({ traceId, changes, disabled }: { traceId: string; changes: FileChange[]; disabled?: boolean }) {
  const client = useQueryClient()
  const [open, setOpen] = useState(false)
  const paths = [...new Set(changes.map(item => item.path))]
  const mutation = useMutation({
    retry: false,
    mutationFn: () => api('/api/traces/' + traceId + '/revert', {
      method: 'POST', body: { ids: changes.map(c => c.id), confirmed: true }
    }),
    onSuccess: () => setOpen(false),
    onSettled: () => Promise.all(['chat', 'files', 'git', 'git-diff', 'change'].map(key =>
      client.invalidateQueries({ queryKey: [key] })))
  })
  if (mutation.isSuccess || changes.every(c => c.revertedAt != null)) return <span>已撤销</span>
  const error = mutation.error instanceof ApiError ? errors[mutation.error.code] : null
  return <Dialog.Root open={open} onOpenChange={value => {
    if (mutation.isPending) return
    mutation.reset()
    setOpen(value)
  }}>
    <Dialog.Trigger disabled={disabled}><Undo2 size={14} />撤销本轮</Dialog.Trigger>
    <Dialog.Portal>
      <Dialog.Overlay className={s.shade} />
      <Dialog.Content className={s.confirm}>
        <Dialog.Title>撤销本轮的文件修改？</Dialog.Title>
        <Dialog.Description>
          将 {paths.length} 个文件恢复到本轮首次修改前的内容，删除本轮新建的文件，并恢复本轮删除的文件。不会改动 Git 暂存区。
        </Dialog.Description>
        <ul>{paths.map(path => <li key={path}><bdi dir="ltr">{path}</bdi></li>)}</ul>
        {mutation.isError && <p role="alert">{error ?? '撤销未确认，请刷新并核对文件状态。'}</p>}
        <div>
          <Dialog.Close disabled={mutation.isPending}>取消</Dialog.Close>
          <button disabled={mutation.isPending || disabled} onClick={() => mutation.mutate()}>
            {mutation.isPending ? '正在撤销…' : '确认撤销'}
          </button>
        </div>
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>
}
