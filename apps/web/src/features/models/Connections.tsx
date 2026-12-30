import { GlassSelect } from '../../components/GlassSelect'
import { LoadingState } from '../../components/LoadingState'
import { useContext, useEffect, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowUpRight, Check, ExternalLink, KeyRound, RefreshCw, Unplug } from 'lucide-react'
import * as Dialog from '@radix-ui/react-dialog'
import { Glass } from 'open-glass-ui'
import type { Connections, LoginService, PersonalAccount } from '@studio/shared'
import { ModelIcon } from '../../components/ModelIcon'
import { Account } from '../../account'
import { api, ApiError } from '../../api'
import { useWorkspace } from '../../workspace'
import s from './models.module.scss'

export const usage = 'https://chatgpt.com/settings/usage'
const path = '/api/connections'
const messages: Record<string, string> = {
  invalid: '本次授权已失效，请重新发起。',
  cancelled: '已取消登录，未更改其他账号。',
  scope: '未获得模型调用权限。请核对账号资格及授权范围。',
  connected: '授权完成。请选择模型并启用。',
  catalog: '已完成授权，模型列表暂时无法读取。请在账号旁刷新列表。',
  empty: '账号已连接，但没有可供选择的模型。',
  failed: '授权或模型列表获取失败。请检查网络和账号权限，已连接的账号可刷新模型列表。',
  ACCOUNT_EXPIRED: '授权已失效，请重新登录。',
  ACCOUNT_FORBIDDEN: '账号或项目无权访问此模型资源，请检查权限或切换模型。登录已保留。',
  ACCOUNT_UNAUTHORIZED: '续期后请求仍被拒绝，请检查账号授权。登录已保留。',
  ACCOUNT_REFRESH_FAILED: '暂时无法续期，请稍后重试。登录已保留。',
  ACCOUNT_LIMIT: '已达到额度或账号数量限制。',
  LOGIN_NOT_CONFIGURED: '当前部署尚未配置此登录方式。',
  PROVIDER_NETWORK_ERROR: '暂时无法连接授权服务，请稍后重试。',
  MODEL_LIST_FAILED: '模型列表读取失败，请检查账号权限和项目设置。'
}
type Section = 'providers' | 'connections' | 'catalog'
export function CenterTabs({ section }: { section: Section }) {
  const admin = useContext(Account)?.user.admin
  if (!admin) return null
  const links = [
    ['providers', '/admin/models', '供应商'], ['connections', '/connections', '授权中心'],
    ['catalog', '/admin/models/catalog', '模型管理']
  ] as const
  return <Glass as="nav" className={s.segments} aria-label="模型中心分区" material="regular">
    {links.map(([id, url, label]) => <Link key={id} to={url} aria-current={id === section ? 'page' : undefined}>{label}</Link>)}
  </Glass>
}

function AccountRow({ account, active, pending, canLogin, onSelect, onRefresh, onLogin, onRemove }: {
  account: PersonalAccount; active: string | null; pending: boolean; canLogin: boolean
  onSelect(name: string): void; onRefresh(): void; onLogin(): void; onRemove(): void
}) {
  const selected = account.models.find(m => m.name === active)
  const [choice, setChoice] = useState('')
  const model = account.models.find(m => m.name === choice) ?? selected ?? account.models[0]
  const connected = account.status === 'connected'
  return <div className={s.connection}>
    <div><strong className={s.accountName}><ModelIcon brand={account.service === 'chatgpt' ? 'openai' : 'google'} />{account.label}</strong>
      <small>{connected ? selected ? '当前使用' : '已连接' : account.status === 'expired' ? '需重新授权' : '已断开'}
        {connected && ' · ' + account.models.length + ' 个模型'}</small>
      {connected && account.expiresAt && <small>访问令牌有效至 {new Date(account.expiresAt).toLocaleString()} · 到期前自动续期</small>}</div>
    {connected ? <div className={s.userActions}>
      <GlassSelect label={'账号模型 · ' + account.label} value={model?.name ?? ''} placeholder="未发现模型"
        className={s.accountModel} disabled={pending} onChange={setChoice}
        options={account.models.map(m => ({
          value: m.name, label: m.label, icon: <ModelIcon brand={account.service === 'chatgpt' ? 'openai' : 'gemini'} />
        }))} />
      <button className={s.primary} disabled={pending || !model || selected?.name === model.name}
        onClick={() => onSelect(model.name)}>{selected && model.name === selected.name ? '使用中' : '启用'}</button>
      <button title="刷新模型列表" aria-label="刷新模型列表" disabled={pending} onClick={onRefresh}><RefreshCw size={16} /></button>
    </div> : canLogin ? <button className={s.secondary} disabled={pending} onClick={onLogin}>重新登录</button>
      : <small>重新授权需使用本机登录入口。</small>}
    {account.status !== 'signedOut' && <button className={s.unlink} title="断开账号" aria-label={'断开 ' + account.label}
      disabled={pending} onClick={onRemove}><Unplug size={16} /></button>}
  </div>
}

export function ConnectionsPage() {
  const admin = useContext(Account)?.user.admin
  const { setTitle, setTrace, setModel } = useWorkspace()
  const client = useQueryClient()
  const [params, setParams] = useSearchParams()
  const result = params.get('result') ?? ''
  const [notice, setNotice] = useState(messages[result] ?? '')
  const [welcome, setWelcome] = useState(result === 'welcome')
  const [pending, setPending] = useState(false)
  const [remove, setRemove] = useState<PersonalAccount>()
  const { data, isError, refetch } = useQuery({
    queryKey: ['connections'], refetchInterval: 60_000, queryFn: ({ signal }) => api<Connections>(path, { signal })
  })
  useEffect(() => {
    setTitle(admin ? '模型中心' : '授权中心')
    setTrace(null)
    if (result) setParams({}, { replace: true })
  }, [admin, result, setParams, setTitle, setTrace])

  async function act(fn: () => Promise<string>) {
    if (pending) return
    setPending(true)
    setNotice('')
    try {
      const message = await fn()
      setNotice(message)
      await Promise.all([refetch(), client.invalidateQueries({ queryKey: ['workspace'] }),
        client.invalidateQueries({ queryKey: ['bots'] })])
    } catch (e) {
      if (e instanceof ApiError && e.code === 'ACCOUNT_EXPIRED') void refetch()
      setNotice((e instanceof ApiError && messages[e.code]) || '操作失败，请检查网络后重试。')
    } finally { setPending(false) }
  }
  async function login(service: LoginService, id?: string) {
    return act(async () => {
      if (data?.preview) {
        await api(path + '/simulate', { method: 'POST', body: { service } })
        return '已建立本机模拟连接，可选择模型并启用。'
      }
      const { url } = await api<{ url: string }>(path + '/start', { method: 'POST', body: { service, id } })
      window.location.assign(url)
      return '正在前往官方授权页面…'
    })
  }
  function choose(name: string | null) {
    return act(async () => {
      await api(path + '/selection', { method: 'PUT', body: { name } })
      setModel('')
      return name ? '已切换个人默认模型。' : '已恢复平台默认设置。'
    })
  }
  if (isError) return <button className={s.empty} onClick={() => refetch()}>加载失败，点击重试</button>
  if (!data) return <LoadingState variant="page" label="加载授权账号" />
  return <div className={s.scroll}><div className={s.page}>
    <CenterTabs section="connections" />
    <div className={s.toolbar}><div><h2>个人账号</h2><p>授权仅供当前用户使用。共享模型的权限保持不变。</p></div>
      {data.selected && <button className={s.secondary} disabled={pending} onClick={() => choose(null)}>恢复平台默认</button>}
    </div>
    {data.preview && <p className={s.note}>离线演示仅模拟连接和切换，不会访问外部账号或使用套餐。</p>}
    {notice && <p role="status" className={s.note}>{notice}</p>}
    {!!data.accounts.length && <Glass material="regular" className={s.list}>
      {data.accounts.map(a => <AccountRow key={a.id} account={a} pending={pending} active={data.selected}
        canLogin={data.preview || (a.service === 'chatgpt' ? data.chatgpt : data.google)}
        onSelect={choose} onLogin={() => login(a.service, a.id)} onRemove={() => setRemove(a)}
        onRefresh={() => act(async () => {
          await api(path + '/' + a.id + '/refresh', { method: 'POST' })
          return '模型列表已更新。'
        })} />)}
    </Glass>}
    <div className={s.signins}>
      <Glass material="regular" className={s.signin}>
        <h3><ModelIcon brand="openai" size={24} />ChatGPT</h3><p>符合条件的 Plus 或 Pro 账号可以授权使用套餐。额度与其他应用共享。</p>
        {!data.preview && !data.chatgpt && <p>公网可使用已保存的授权。新增或重新授权需使用本机登录入口。</p>}
        <a href={usage} target="_blank" rel="noreferrer">管理套餐用量 <ExternalLink size={13} /></a>
        <button className={s.primary} disabled={pending || (!data.chatgpt && !data.preview)} onClick={() => login('chatgpt')}>
          {data.preview ? '模拟 ChatGPT 授权' : 'Continue with ChatGPT'}<ArrowUpRight size={15} /></button>
      </Glass>
      <Glass material="regular" className={s.signin}>
        <h3><ModelIcon brand="gemini" size={24} />Gemini</h3><p>使用 Google Cloud 项目的 API 额度和计费。授权将请求云平台访问权限。</p>
        {!data.preview && !data.google && <p>需管理员配置 Google OAuth 客户端和项目。</p>}
        <a href="https://ai.google.dev/gemini-api/docs/oauth" target="_blank" rel="noreferrer">查看配置说明 <ExternalLink size={13} /></a>
        <button className={s.secondary} disabled={pending || (!data.google && !data.preview)} onClick={() => login('google')}>
          <ModelIcon brand="google" size={17} />{data.preview ? '模拟 Google 授权' : '使用 Google 账号登录'}<ArrowUpRight size={15} /></button>
      </Glass>
    </div>
    <div className={s.keyGuide}><KeyRound size={18} /><p>Claude 和 DeepSeek 通过官方 API Key 接入，按 API 用量计费。</p>
      {admin && <Link to="/admin/models">添加供应商</Link>}</div>
    <Dialog.Root open={welcome || !!remove} onOpenChange={value => { if (!value) { setWelcome(false); setRemove(undefined) } }}>
      <Dialog.Portal><Dialog.Overlay className={s.overlay} />
        <Dialog.Content className={s.dialog}>
          <Dialog.Title>{welcome ? '已连接 ChatGPT' : '断开账号'}</Dialog.Title>
          <Dialog.Description>{welcome ? '使用此账号的模型会消耗 ChatGPT 套餐额度。你可以在 ChatGPT 设置中管理用量和授权。'
            : '断开后，该账号的模型将停止可用。已有对话将保留。'}</Dialog.Description>
          <div className={s.controls}>
            <Dialog.Close className={s.secondary}>{welcome ? '知道了' : '取消'}</Dialog.Close>
            {remove && <button className={s.primary} onClick={() => {
              setRemove(undefined)
              void act(async () => {
                const response = await api<{ revoked: boolean }>(path + '/' + remove.id, { method: 'DELETE' })
                setModel('')
                return response.revoked ? '已断开授权。' : '本机已清除凭据，远程撤销未确认，请在供应商账号设置中检查。'
              })
            }}>确认断开</button>}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  </div></div>
}
