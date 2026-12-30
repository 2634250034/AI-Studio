import { useEffect, useState } from 'react'
import { Link, useLocation, useNavigate } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import * as Dialog from '@radix-ui/react-dialog'
import { Check, CirclePlus, FlaskConical, Pencil, Plus, Search, Server, Star, Trash2, X } from 'lucide-react'
import { Glass } from 'open-glass-ui'
import { LoadingState } from '../../components/LoadingState'
import { modelBrand, type AccountInfo, type ApiPreset, type ModelCenter, type ModelEntry } from '@studio/shared'
import { ModelIcon } from '../../components/ModelIcon'
import { api, ApiError } from '../../api'
import { useWorkspace } from '../../workspace'
import { AccountForm, ModelForm, type AccountDraft } from './Editor'
import { CenterTabs } from './Connections'
import { presets } from './Presets'
import s from './models.module.scss'

const path = '/api/admin/models'
const queryKey = ['admin', 'models']
const errors: Record<string, string> = {
  INVALID_CATALOG: '请检查名称、窗口大小、密钥和地址。仅支持公网 HTTPS 域名。',
  KEY_REQUIRED: '请填写完整的地址和密钥。',
  CONFIG_WRITE_FAILED: '配置写入失败，请检查服务端配置文件权限。',
  VERSION_CONFLICT: '配置已变更，请关闭弹窗并刷新页面，确认最新配置后再保存。',
  INVALID_MEMBER: '成员列表已变化，请刷新页面。',
  TEST_BUSY: '已有连接测试正在运行，请稍后再试。',
  MODEL_TEST_FAILED: '测试失败，请检查密钥、网络、协议与模型 ID。'
}

type Panel = { type: 'provider'; entry?: AccountInfo; preset?: ApiPreset } | { type: 'model'; entry?: ModelEntry }
  | { type: 'test'; entry: ModelEntry } | { type: 'remove'; entry: ModelEntry | AccountInfo }

function enabled(model: ModelEntry, providers: AccountInfo[]) {
  return model.enabled && (model.providerId === 'system' || providers.some(p => p.id === model.providerId && p.enabled))
}

export function ModelsPage() {
  const { pathname, search } = useLocation()
  const navigate = useNavigate()
  const { setTitle, setTrace } = useWorkspace()
  useEffect(() => { setTitle('模型中心'); setTrace(null) }, [setTitle, setTrace])
  const { data, isError, refetch } = useQuery({
    queryKey, queryFn: ({ signal }) => api<ModelCenter>(path, { signal }), refetchOnWindowFocus: false
  })
  if (isError) return <button className={s.empty} onClick={() => refetch()}>模型目录读取失败，点击重试</button>
  return data ? <CatalogView data={data} key={pathname + search}
    section={pathname.endsWith('/catalog') ? 'catalog' : 'providers'}
    initial={new URLSearchParams(search).get('provider') ?? ''}
    go={id => navigate('/admin/models/catalog?provider=' + encodeURIComponent(id))} /> : <LoadingState variant="page" label="正在读取模型目录" />
}

export function CatalogView({ data, section, initial = '', go }: {
  data: ModelCenter; section?: 'catalog' | 'providers'; initial?: string; go?(id: string): void
}) {
  const client = useQueryClient()
  const [selected, setSelected] = useState(initial)
  const [filter, setFilter] = useState('')
  const [panel, setPanel] = useState<Panel>()
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const { providers, models, defaultModel } = data
  const accounts: AccountInfo[] = [
    ...(data.systemDisabled ? [] : [{ id: 'system', protocol: data.systemProtocol, name: '系统连接', enabled: true }]), ...providers
  ]
  const current = providers.find(p => p.id === selected)
  const shown = models.filter(m => (!selected || m.providerId === selected) &&
    [m.name, m.modelId].some(value => value.toLowerCase().includes(filter.trim().toLowerCase())))

  function open(value?: Panel) {
    setPanel(value)
    setError('')
    setNotice('')
  }
  async function act(job: () => Promise<string>) {
    if (pending) return
    setPending(true)
    setNotice('')
    setError('')
    try {
      const result = await job()
      setPanel(undefined)
      setNotice(result)
    } catch (cause) {
      setError((cause instanceof ApiError && errors[cause.code]) || '操作失败，请检查输入或稍后再试。')
    } finally { setPending(false) }
  }
  function save(nextModels: ModelEntry[], nextProviders: AccountDraft[], main = defaultModel, select = selected) {
    const active = nextModels.filter(m => enabled(m, nextProviders))
    const nextDefault = active.find(m => m.name === main)?.name ?? active[0]?.name ?? null
    return act(async () => {
      const result = await api<ModelCenter>(path, { method: 'PUT', body: {
        revision: data.revision, models: nextModels, providers: nextProviders, defaultModel: nextDefault
      } })
      client.setQueryData(queryKey, result)
      if (nextDefault !== defaultModel) useWorkspace.getState().setModel('')
      void client.invalidateQueries({ queryKey: ['workspace'] })
      setSelected(select)
      setFilter('')
      return nextDefault !== defaultModel ? '已保存 · 默认模型 ' + (nextDefault ?? '暂无') : '设置已保存'
    })
  }
  function saveModel(model: ModelEntry, old?: ModelEntry) {
    const list = old ? models.map(m => m === old ? model : m) : [...models, model]
    return save(list, providers, old?.name === defaultModel ? model.name : defaultModel, selected ? model.providerId : '')
  }
  function remove(entry: AccountInfo | ModelEntry) {
    return 'modelId' in entry ? save(models.filter(m => m !== entry), providers)
      : save(models, providers.filter(p => p.id !== entry.id), defaultModel, '')
  }
  function test(item: ModelEntry) {
    return act(async () => {
      const result = await api<{ elapsedMs: number; preview: boolean }>(path + '/test', {
        method: 'POST', body: { name: item.name, revision: data.revision }
      })
      return item.name + (result.preview ? ' · 模拟连接成功' : ' · 连接成功') + ' · ' + result.elapsedMs + ' ms'
    })
  }
  const title = panel?.type === 'provider' ? panel.entry ? '编辑供应商' : '添加供应商'
    : panel?.type === 'model' ? panel.entry ? '编辑模型' : '添加模型'
    : panel?.type === 'test' ? '测试连接' : '确认移除'
  const form = { data, pending, error }

  return <div className={s.scroll}><div className={s.page}>
    {section && <CenterTabs section={section} />}
    {section !== 'catalog' && <>
      <header className={s.toolbar}>
        <div><h2>供应商</h2><p>{accounts.length} 个连接 · {models.filter(m => enabled(m, providers)).length} 个可用模型</p></div>
        <button className={s.primary} onClick={() => open({ type: 'provider' })}><CirclePlus size={16} />添加供应商</button>
      </header>
      {section && <Link className={s.quick} to="/connections"><span className={s.logo}>↗</span>
        <div><strong>使用个人账号</strong><small>连接 ChatGPT 套餐或 Google Cloud 项目</small></div>
        <span>前往授权中心</span></Link>}
      {section && <div className={s.shortcuts}>{(Object.keys(presets) as ApiPreset[]).map(key =>
        <button key={key} disabled={pending} onClick={() => open({ type: 'provider', preset: key })}>
          <span className={s.logo}><ModelIcon brand={key} size={24} /></span>
          <span>{presets[key].name}<small>API Key</small></span><Plus size={15} />
        </button>)}</div>}
      <div className={s.accounts}>
        {accounts.map(p => {
          const assigned = models.filter(m => m.providerId === p.id)
          const active = assigned.find(m => m.name === defaultModel)
          const first = active ?? assigned.find(m => enabled(m, providers))
          const brand = p.preset ?? modelBrand(p.name) ?? modelBrand(first?.modelId ?? '')
          return <Glass key={p.id} material="regular" className={s.provider} data-selected={!!active}>
            <button className={s.accountButton} onClick={() => go ? go(p.id) : setSelected(selected === p.id ? '' : p.id)}>
              <span className={s.logo}>{p.id === 'system' && !brand ? <Server size={19} /> :
                <ModelIcon brand={brand} size={24} />}</span>
              <span><strong>{p.name}</strong><small>{p.preset ? presets[p.preset].name : p.protocol === 'openai' ? 'OpenAI 兼容' : 'Anthropic'}
                {' · '}{p.enabled ? assigned.length + ' 个模型' : '已停用'}</small></span>
            </button>
            <div className={s.connectionActions}>
              {first && <button disabled={pending} onClick={() => open({ type: 'test', entry: first })}
                title={'测试 ' + first.name}><FlaskConical size={15} />测试</button>}
              {p.id !== 'system' && <button disabled={pending} onClick={() => open({ type: 'provider', entry: p })}><Pencil size={14} />编辑</button>}
              {first ? <button className={s.secondary} disabled={pending || !!active} data-active={!!active}
                title={first.name} onClick={() => save(models, providers, first.name)}>{active ? '平台默认' : '切换'}</button>
                : <button className={s.secondary} disabled={!p.enabled}
                  onClick={() => { setSelected(p.id); open({ type: 'model' }) }}>添加模型</button>}
            </div>
          </Glass>
        })}
      </div>
      {!!accounts.length && <p className={s.note}>点击卡片管理模型。切换供应商会将该连接的首个可用模型设为平台默认，个人默认设置优先。</p>}
    </>}
    {data.preview && <p className={s.note}>离线演示仅连接本机模拟服务，配置将在重启后清空。</p>}
    {notice && <p className={s.success} role="status"><Check size={16} />{notice}</p>}
    {!panel && error && <p className={s.error} role="alert">{error}</p>}
    {section !== 'providers' && <>
      <div className={s.toolbar}>
        <h2>对话模型</h2>
        <label className={s.search}><Search size={15} /><input type="search" aria-label="搜索模型" placeholder="名称或模型 ID"
          value={filter} onChange={e => setFilter(e.target.value)} /></label>
        <button className={s.primary} disabled={!accounts.length} onClick={() => open({ type: 'model' })}><Plus size={16} />添加模型</button>
      </div>
      {selected && <div className={s.filter}>
        <button onClick={() => setSelected('')}>{current?.name ?? '系统连接'} <X size={14} /></button>
        {current ? <>
          <button onClick={() => open({ type: 'provider', entry: current })}>编辑供应商</button>
          {!models.some(m => m.providerId === selected) && <button onClick={() => open({ type: 'remove', entry: current })}>移除连接</button>}
        </> : <span>原始连接由服务端配置管理</span>}
      </div>}
      <Glass material="regular" className={s.list}>
        {!shown.length && <p className={s.empty}>{filter ? '没有匹配的模型' : '还没有模型，点击「添加模型」配置。'}</p>}
        {shown.map(m => {
          const account = accounts.find(p => p.id === m.providerId)!
          const active = enabled(m, providers)
          const preferred = defaultModel === m.name
          return <div className={s.row} key={m.name}>
            <div className={s.identity}><ModelIcon brand={account.preset ?? modelBrand(m.modelId)} size={21} /><span><strong>{m.name}</strong><small>{account.name} · {m.modelId}</small></span></div>
            <div className={s.meta}><span>{m.windowTokens.toLocaleString()} tokens</span>
              <small>{!account.enabled ? '供应商已停用' : m.members === null ? '所有成员' : m.members.length ? m.members.length + ' 名成员及管理员' : '仅管理员'}</small></div>
            <div className={s.actions}>
              <button disabled={pending || !active || preferred} aria-label={(preferred ? '默认模型 ' : '设为默认 ') + m.name}
                title={preferred ? '默认模型' : '设为默认'} data-default={preferred} onClick={() => save(models, providers, m.name)}>
                <Star size={16} fill={preferred ? 'currentColor' : 'none'} /></button>
              <button title="测试连接" aria-label={'测试连接 ' + m.name} disabled={pending} onClick={() => open({ type: 'test', entry: m })}><FlaskConical size={16} /></button>
              <button title="编辑" aria-label={'编辑 ' + m.name} disabled={pending} onClick={() => open({ type: 'model', entry: m })}><Pencil size={15} /></button>
              <button title="移除" aria-label={'移除 ' + m.name} disabled={pending} onClick={() => open({ type: 'remove', entry: m })}><Trash2 size={15} /></button>
              <button role="switch" aria-checked={m.enabled} disabled={pending} aria-label={'启用 ' + m.name}
                className={s.switch} onClick={() => saveModel({ ...m, enabled: !m.enabled }, m)} />
            </div>
          </div>
        })}
      </Glass>
      <p className={s.note}>星标为平台默认对话模型。{data.systemDisabled
        ? '当前未配置系统连接，会议提取和总结暂不可用。' : '会议等系统任务仍使用原有配置。'}</p>

    </>}
    <Dialog.Root open={!!panel} onOpenChange={value => { if (!value && !pending) open() }}>
      <Dialog.Portal><Dialog.Overlay className={s.overlay} />
        <Dialog.Content className={s.dialog} aria-describedby={undefined}>
          <div className={s.toolbar}><Dialog.Title>{title}</Dialog.Title>
            <Dialog.Close aria-label="关闭" disabled={pending}><X size={18} /></Dialog.Close></div>
          {panel?.type === 'provider' && <AccountForm {...form} initial={panel.preset} entry={panel.entry} save={(draft, model) =>
            save(model ? [...models, model] : models, panel.entry ? providers.map(p => p === panel.entry ? draft : p) : [...providers, draft], defaultModel, draft.id)} />}
          {panel?.type === 'model' && <ModelForm {...form} entry={panel.entry} providerId={selected || accounts[0]?.id || 'system'}
            save={model => saveModel(model, panel.entry)} />}
          {panel?.type === 'test' && <div className={s.form}>
            <p>向「{panel.entry.name}」发送一条简短测试消息。{data.preview ? '仅使用模拟服务。' : '可能产生少量费用，不携带对话和项目数据。'}</p>
            <button className={s.primary} disabled={pending} onClick={() => test(panel.entry)}>{pending ? '正在测试…' : '开始测试'}</button>
          </div>}
          {panel?.type === 'remove' && <div className={s.form}>
            <p>移除「{panel.entry.name}」后，已有对话和历史记录仍会保留。</p>
            <button className={s.primary} disabled={pending} onClick={() => remove(panel.entry)}>确认移除</button>
          </div>}
          {(panel?.type === 'test' || panel?.type === 'remove') && error && <p className={s.error} role="alert">{error}</p>}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  </div></div>
}
