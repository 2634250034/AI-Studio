import { GlassSelect } from '../../components/GlassSelect'
import { useRef, useState, type FormEvent } from 'react'
import { AccountInfo, modelBrand, ModelEntry, type ModelCenter } from '@studio/shared'
import { ModelIcon } from '../../components/ModelIcon'
import { api } from '../../api'
import { Presets, presets, type Choice } from './Presets'
import s from './models.module.scss'

export type AccountDraft = AccountInfo & { API_KEY?: string; API_URL?: string }
interface FormProps {
  data: ModelCenter
  error: string
  pending: boolean
}

export function AccountForm({ data, entry, save, pending, error, initial }: FormProps & {
  initial?: Choice
  entry?: AccountInfo
  save(account: AccountDraft, model?: ModelEntry): void
}) {
  const [choice, setChoice] = useState<Choice | undefined>(entry ? entry.preset ?? 'custom' : initial)
  const [models, setModels] = useState<string[]>([])
  const [protocol, setProtocol] = useState(entry?.protocol ?? 'openai')
  const [initialModel, setInitialModel] = useState('')
  const [fetching, setFetching] = useState(false)
  const keyInput = useRef<HTMLInputElement>(null)
  const preset = choice && choice !== 'custom' ? choice : undefined
  const vendor = preset && presets[preset]
  const [invalid, setInvalid] = useState('')
  async function discover() {
    if (!preset || fetching) return
    const key = keyInput.current?.value.trim()
    if (!key && !entry && !data.preview) return setInvalid('请先填写 API Key。')
    setInvalid('')
    setFetching(true)
    try {
      const result = await api<{ models: string[] }>('/api/admin/models/discover', {
        method: 'POST', body: { preset, key: key || undefined, id: entry?.id }
      })
      setModels(result.models)
      if (!result.models.includes(initialModel) && result.models.length) setInitialModel(result.models[0])
      if (!result.models.length) setInvalid('未发现可用模型，请手动输入模型 ID。')
    } catch { setInvalid('模型列表读取失败，请检查密钥或手动填写模型 ID。') }
    finally { setFetching(false) }
  }
  if (!choice) return <Presets choose={setChoice} />
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const fields = new FormData(event.currentTarget)
    const account = AccountInfo.safeParse({
      id: entry?.id ?? crypto.randomUUID(), name: fields.get('name'), preset,
      protocol: preset ? (preset === 'claude' ? 'anthropic' : 'openai') : protocol,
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
    const modelId = initialModel.trim()
    if (!modelId) return save(draft)
    const name = draft.name + ' · ' + modelId
    if (name.length > 256 || data.models.some(m => m.name === name)) return setInvalid('请检查模型 ID 长度或重复名称。')
    save(draft, {
      name, modelId, providerId: draft.id, windowTokens: Math.max(32768, data.reserve + 1),
      enabled: true, efforts: [], members: []
    })
  }
  return <form onSubmit={submit} className={s.form} autoComplete="off">
    <div className={s.toolbar}><strong className={s.identity}><ModelIcon brand={preset} size={21} />{vendor?.name ?? '自定义配置'}</strong>
      {!entry && <button type="button" disabled={fetching} onClick={() => {
        setModels([]); setInitialModel(''); setProtocol('openai'); setChoice(undefined); setInvalid('')
      }}>更换预设</button>}
    </div>
    <label>供应商或账号名称<input required maxLength={64} name="name" placeholder="例如 研发团队" defaultValue={entry?.name ?? vendor?.name} /></label>
    {!preset && <label>请求协议
      <GlassSelect<AccountInfo['protocol']> label="请求协议" value={protocol} onChange={setProtocol} options={[
        { value: 'openai', label: 'OpenAI 兼容', icon: <ModelIcon brand="openai" /> },
        { value: 'anthropic', label: 'Anthropic', icon: <ModelIcon brand="claude" /> }
      ]} />
    </label>}
    {data.preview ? <p>演示连接只使用本机模拟服务，无需输入真实地址和密钥。</p> : <>
      {!preset && <label>请求地址<input name="url" type="url" required={!entry} maxLength={1024}
        placeholder={entry ? '已配置，留空保留原地址' : 'HTTPS 服务根地址或 API 基础路径'} /></label>}
      <label>API Key<input name="secret" ref={keyInput} type="password" autoComplete="new-password" minLength={8}
        maxLength={4096} required={!entry} placeholder={entry ? '已配置，留空保留原密钥' : '输入服务商提供的密钥'} /></label>
      {vendor ? <p>使用官方地址，按 API 计费。<a target="_blank" rel="noreferrer" href={vendor.key}>获取 API Key</a></p>
        : <p>仅支持公网 HTTPS 域名。更换地址时需重新输入密钥。</p>}
    </>}
    {!entry && <>
      <label>首个模型 ID（可选）{models.length
        ? <GlassSelect label="首个模型 ID" value={initialModel} onChange={setInitialModel} disabled={fetching}
            options={[{ value: '', label: '稍后添加' }, ...models.map(name => ({
              value: name, label: name, icon: <ModelIcon brand={preset ?? modelBrand(name)} />
            }))]} />
        : <input name="modelId" maxLength={180} value={initialModel} onChange={e => setInitialModel(e.target.value)}
            placeholder="可稍后在模型管理中添加" />}</label>
      {preset && <button className={s.secondary} type="button" disabled={fetching} onClick={discover}>
        {fetching ? '正在获取…' : '获取可用模型'}</button>}
      {!!models.length && <button type="button" onClick={() => setModels([])}>手动填写模型 ID</button>}
      <p>首个模型默认仅管理员可用，其他成员需在模型管理中分配。</p>
    </>}
    <label className={s.check}><input type="checkbox" name="enabled" defaultChecked={entry?.enabled ?? true} />启用此连接</label>
    <Submit error={invalid || error} pending={pending || fetching} />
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
  const [account, setAccount] = useState(entry?.providerId ?? providerId)
  const [modelId, setModelId] = useState(entry?.modelId ?? '')
  const [available, setAvailable] = useState<string[]>([])
  const [fetching, setFetching] = useState(false)
  const source = data.providers.find(item => item.id === account)
  async function loadModels() {
    if (!source?.preset) return
    setFetching(true)
    setInvalid('')
    try {
      const result = await api<{ models: string[] }>('/api/admin/models/discover', {
        method: 'POST', body: { id: account, preset: source.preset }
      })
      setAvailable(result.models)
      if (result.models.length && !result.models.includes(modelId)) setModelId('')
      if (!result.models.length) setInvalid('未发现模型，请手动填写。')
    } catch { setInvalid('无法读取模型列表，可手动填写模型 ID。') }
    finally { setFetching(false) }
  }
  const [access, setAccess] = useState(entry?.members === null ? 'all' : entry?.members.length ? 'selected' : 'admin')
  const [invalid, setInvalid] = useState('')
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const fields = new FormData(event.currentTarget)
    if (!modelId.trim()) return setInvalid('请填写或选择模型 ID。')
    const members = access === 'all' ? null : access === 'admin' ? [] : fields.getAll('member')
    if (access === 'selected' && !members?.length) return setInvalid('请至少选择一名成员。')
    const [input, output, cachedInput] = ['input', 'output', 'cachedInput'].map(key =>
      fields.get(key) ? Number(fields.get(key)) : undefined)
    const model = ModelEntry.safeParse({
      name: fields.get('name'), modelId, providerId: account,
      maxInputTokens: fields.get('inputLimit') ? Number(fields.get('inputLimit')) : undefined,
      windowTokens: Number(fields.get('window')), members, enabled: fields.has('enabled'), efforts: fields.getAll('effort'),
      price: input === undefined && output === undefined && cachedInput === undefined ? undefined : { input, output, cachedInput }
    })
    if (!model.success) return setInvalid('请检查模型信息。配置价格时，输入和输出单价都需要填写。')
    if ((model.data.maxInputTokens ?? 0) > model.data.windowTokens) return setInvalid('最大输入不能超过上下文窗口。')
    if (data.models.some(m => m !== entry && m.name === model.data.name)) return setInvalid('显示名称已被使用。')
    setInvalid('')
    save(model.data)
  }
  return <form className={s.form} onSubmit={submit}>
    <label>供应商
      <GlassSelect label="供应商" value={account} disabled={fetching} onChange={next => {
        setAccount(next)
        setAvailable([])
      }} options={[
        ...(!data.systemDisabled ? [{ value: 'system', label: '系统连接', icon: <ModelIcon /> }] : []),
        ...data.providers.map(p => ({ value: p.id, label: p.name, hint: p.enabled ? undefined : '已停用',
          icon: <ModelIcon brand={p.preset} /> }))
      ]} />
    </label>
    <div className={s.pair}>
      <label>显示名称<input name="name" required maxLength={256} defaultValue={entry?.name} placeholder="对话选择器中的名称" /></label>
      <label>模型 ID{available.length
        ? <GlassSelect label="模型 ID" value={modelId} onChange={setModelId} placeholder="请选择模型"
            options={available.map(id => ({ value: id, label: id, icon: <ModelIcon brand={source?.preset ?? modelBrand(id)} /> }))} />
        : <input name="modelId" required maxLength={256} value={modelId} onChange={e => setModelId(e.target.value)} placeholder="服务商的模型标识" />}</label>
    </div>
    {source?.preset && <button type="button" className={s.secondary} disabled={fetching}
      onClick={() => available.length ? setAvailable([]) : loadModels()}>
      {fetching ? '读取中…' : available.length ? '手动填写模型 ID' : '获取可用模型'}</button>}
    <label>上下文窗口（Token）<input name="window" type="number" min={data.reserve + 1} max={100_000_000} required
      defaultValue={entry?.windowTokens ?? Math.max(32768, data.reserve + 1)} /></label>
    <label>最大输入（Token，可选）<input name="inputLimit" type="number" min={1} max={100_000_000}
      defaultValue={entry?.maxInputTokens} placeholder="默认按窗口扣除输出预留" /></label>
    <fieldset><legend>可选思考深度</legend>
      <div className={s.choices}>{([['low', '低'], ['medium', '中'], ['high', '高']] as const).map(([id, label]) =>
        <label key={id} className={s.check}><input name="effort" value={id} type="checkbox"
          defaultChecked={entry?.efforts.includes(id)} />{label}</label>)}</div>
    </fieldset>
    <label>对话使用权限
      <GlassSelect label="对话使用权限" value={access} onChange={setAccess} options={[
        { value: 'admin', label: '仅管理员' }, { value: 'selected', label: '指定成员' }, { value: 'all', label: '所有成员' }
      ]} />
    </label>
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
    <Submit error={invalid || error} pending={pending || fetching} />
  </form>
}
