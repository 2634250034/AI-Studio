import { useState, type FormEvent } from 'react'
import { AccountInfo, ModelEntry, type ModelCenter } from '@studio/shared'
import s from './models.module.scss'

export type AccountDraft = AccountInfo & { API_KEY?: string; API_URL?: string }
interface FormProps {
  data: ModelCenter
  error: string
  pending: boolean
}

export function AccountForm({ data, entry, save, pending, error }: FormProps & {
  entry?: AccountInfo
  save(account: AccountDraft): void
}) {
  const [invalid, setInvalid] = useState('')
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const fields = new FormData(event.currentTarget)
    const account = AccountInfo.safeParse({
      id: entry?.id ?? crypto.randomUUID(), name: fields.get('name'), protocol: fields.get('protocol'),
      enabled: fields.has('enabled')
    })
    if (!account.success) return setInvalid('请填写名称和协议。')
    const draft: AccountDraft = account.data
    if (data.providers.some(p => p.id !== draft.id && p.name === draft.name) || draft.name === '系统连接') {
      return setInvalid('名称已使用，请为这个账号设置独立名称。')
    }
    const url = String(fields.get('url') ?? '').trim()
    const key = String(fields.get('secret') ?? '').trim()
    if (url && !key) return setInvalid('更换地址时请重新输入密钥。')
    if (url) draft.API_URL = url
    if (key) draft.API_KEY = key
    setInvalid('')
    save(draft)
  }
  return <form onSubmit={submit} className={s.form} autoComplete="off">
    <label>供应商或账号名称<input required maxLength={64} name="name" placeholder="例如 研发团队" defaultValue={entry?.name} /></label>
    <label>请求协议<select name="protocol" defaultValue={entry?.protocol ?? 'openai'}>
      <option value="openai">OpenAI 兼容</option>
      <option value="anthropic">Anthropic</option>
    </select></label>
    {data.preview ? <p>演示连接只使用本机模拟服务，无需输入真实地址和密钥。</p> : <>
      <label>请求地址<input name="url" type="url" required={!entry} maxLength={1024}
        placeholder={entry ? '已配置，留空保留原地址' : 'HTTPS 服务根地址或 API 基础路径'} /></label>
      <label>API Key<input name="secret" type="password" autoComplete="new-password" minLength={8}
        maxLength={4096} required={!entry} placeholder={entry ? '已配置，留空保留原密钥' : '输入服务商提供的密钥'} /></label>
      <p>仅支持公网 HTTPS 域名。地址和密钥保存到服务端配置，保存后不可查看。更换地址时需重新输入密钥。</p>
    </>}
    <label className={s.check}><input type="checkbox" name="enabled" defaultChecked={entry?.enabled ?? true} />启用此连接</label>
    <Submit error={invalid || error} pending={pending} />
  </form>
}

function Submit({ error, pending }: Pick<FormProps, 'error' | 'pending'>) {
  return <>
    {error && <p className={s.error} role="alert">{error}</p>}
    <button className={s.primary} disabled={pending} type="submit">{pending ? '正在保存…' : '保存设置'}</button>
  </>
}

export function ModelForm({ data, entry, providerId, save, pending, error }: FormProps & {
  entry?: ModelEntry
  providerId: string
  save(model: ModelEntry): void
}) {
  const [access, setAccess] = useState(entry?.members === null ? 'all' : entry?.members.length ? 'selected' : 'admin')
  const [invalid, setInvalid] = useState('')
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const fields = new FormData(event.currentTarget)
    const members = access === 'all' ? null : access === 'admin' ? [] : fields.getAll('member')
    if (access === 'selected' && !members?.length) return setInvalid('请至少选择一名成员。')
    const [input, output, cachedInput] = ['input', 'output', 'cachedInput'].map(key =>
      fields.get(key) ? Number(fields.get(key)) : undefined)
    const model = ModelEntry.safeParse({
      name: fields.get('name'), modelId: fields.get('modelId'), providerId: fields.get('providerId'),
      windowTokens: Number(fields.get('window')), members, enabled: fields.has('enabled'), efforts: fields.getAll('effort'),
      price: input === undefined && output === undefined && cachedInput === undefined ? undefined : { input, output, cachedInput }
    })
    if (!model.success) return setInvalid('请检查模型信息。配置价格时，输入和输出单价都需要填写。')
    if (data.models.some(m => m !== entry && m.name === model.data.name)) return setInvalid('显示名称已被使用。')
    setInvalid('')
    save(model.data)
  }
  return <form className={s.form} onSubmit={submit}>
    <label>供应商<select name="providerId" defaultValue={entry?.providerId ?? providerId}>
      <option value="system">系统连接</option>
      {data.providers.map(p => <option key={p.id} value={p.id}>{p.name}{!p.enabled && '（已停用）'}</option>)}
    </select></label>
    <div className={s.pair}>
      <label>显示名称<input name="name" required maxLength={256} defaultValue={entry?.name} placeholder="对话选择器中的名称" /></label>
      <label>模型 ID<input name="modelId" required maxLength={256} defaultValue={entry?.modelId} placeholder="服务商的模型标识" /></label>
    </div>
    <label>上下文窗口（Token）<input name="window" type="number" min={data.reserve + 1} max={100_000_000} required
      defaultValue={entry?.windowTokens ?? Math.max(32768, data.reserve + 1)} /></label>
    <fieldset><legend>可选思考深度</legend>
      <div className={s.choices}>{([['low', '低'], ['medium', '中'], ['high', '高']] as const).map(([id, label]) =>
        <label key={id} className={s.check}><input name="effort" value={id} type="checkbox"
          defaultChecked={entry?.efforts.includes(id)} />{label}</label>)}</div>
    </fieldset>
    <label>对话使用权限<select value={access} onChange={e => setAccess(e.target.value)}>
      <option value="admin">仅管理员</option><option value="selected">指定成员</option><option value="all">所有成员</option>
    </select></label>
    {access === 'selected' && <div className={s.users}>
      {!data.members.length && <p>暂无已登录成员</p>}
      {data.members.map(user => <label key={user.id} className={s.check}>
        <input type="checkbox" name="member" value={user.id} defaultChecked={entry?.members?.includes(user.id)} />
        {user.name} · {user.provider} · {user.id.slice(-6)}
      </label>)}
    </div>}
    <details><summary>价格（美元 / 百万 Token，可选）</summary>
      <div className={s.prices}>{([['input', '输入'], ['output', '输出'], ['cachedInput', '缓存输入']] as const).map(([key, title]) =>
        <label key={key}>{title}<input type="number" min={0} step="any" key={key} name={key} defaultValue={entry?.price?.[key]} /></label>)}</div>
    </details>
    <label className={s.check}><input name="enabled" type="checkbox" defaultChecked={entry?.enabled ?? true} />启用模型</label>
    <Submit error={invalid || error} pending={pending} />
  </form>
}
