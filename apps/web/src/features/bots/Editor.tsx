import { GlassSelect } from '../../components/GlassSelect'
import { useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { useQueryClient } from '@tanstack/react-query'
import { Glass } from 'open-glass-ui'
import { BotInput, botTemplates, type Bot, type BotDirectory, type Project, type WorkspaceInfo } from '@studio/shared'
import { ModelIcon } from '../../components/ModelIcon'
import { api, ApiError } from '../../api'
import { Avatar } from './Avatar'
import s from './bots.module.scss'

const tabs = ['身份', '模型', '技能与工具', '项目与记忆'] as const
type Tab = typeof tabs[number]
type Options = { bot?: Bot; directory: BotDirectory; projects: Project[]; info: WorkspaceInfo }

function initial(bot: Bot | undefined, info: WorkspaceInfo): BotInput {
  if (bot) {
    const { id, revision, ...input } = bot
    return input
  }
  return {
    avatar: 'custom', name: '', title: '', department: '', duties: '', style: '', enabled: true,
    models: info.main ? [info.main] : [], defaultModel: info.main, skills: [], tools: [], projects: []
  }
}

function toggle(items: string[], name: string) {
  return items.includes(name) ? items.filter(value => name !== value) : [...items, name]
}

export function BotEditor({ bot, directory, projects, info }: Options) {
  const [draft, setDraft] = useState(() => initial(bot, info))
  const [tab, select] = useState<Tab>('身份')
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const [revision] = useState(bot?.revision)
  const [removedMemories, setRemovedMemories] = useState<Record<string, string>>({})
  const client = useQueryClient()
  const navigate = useNavigate()
  const admin = directory.canManage
  const display = (name: string) => info.modelOptions.find(m => m.name === name)?.displayName ?? name
  const models = info.modelOptions.map(m => m.name)
  const skills = info.skills.map(skill => skill.name)
  const missingModels = draft.models.filter(name => !models.includes(name))
  const missingSkills = draft.skills.filter(name => !skills.includes(name))
  const missingTools = draft.tools.filter(name => !directory.tools.includes(name))
  function change(values: Partial<BotInput>) {
    setDraft(old => ({ ...old, ...values }))
    setError('')
  }
  function chooseModel(name: string) {
    const selected = toggle(draft.models, name)
    change({ models: selected, defaultModel: selected.includes(draft.defaultModel) ? draft.defaultModel : selected[0] ?? '' })
  }
  function invalid(page: Tab, message: string) {
    select(page)
    setError(message)
  }
  async function save() {
    if (!admin || saving) return
    if (!draft.name.trim() || !draft.title.trim() || !draft.duties.trim()) return invalid('身份', '请填写名称、职位和工作职责。')
    if (!draft.models.length || (draft.enabled && missingModels.length)) return invalid('模型', '请至少选择一个可用模型，并取消不可用模型。')
    if (draft.enabled && (missingSkills.length || missingTools.length)) return invalid('技能与工具', '请取消已不可用的技能或工具。')
    if (draft.enabled && !draft.allowNewProjects && !draft.projects.length) return invalid('项目与记忆', '请至少授权一个项目，或允许成员在创建项目时选用。')
    if (draft.collaboration && (draft.models.length < 2 || draft.models.length > 4 || !draft.collaboration.criteria.trim())) {
      return invalid('模型', '请配置一个主脑、1 至 3 个协作模型，并填写验收标准。')
    }
    const result = BotInput.safeParse(draft)
    if (!result.success) return setError('请检查各项设置后再保存。')
    const removed = bot?.projects.some(old => old.memory && !draft.projects.some(p => p.projectId === old.projectId))
    if (removed && !window.confirm('移除项目授权将同时清除该项目的 Bot 记忆，确认保存吗？')) return
    setSaving(true)
    setError('')
    try {
      await api<Bot>(bot ? '/api/bots/' + bot.id : '/api/bots', {
        method: bot ? 'PUT' : 'POST', body: bot ? { revision, bot: result.data } : result.data
      })
      await client.invalidateQueries({ queryKey: ['bots'] })
      void client.invalidateQueries({ queryKey: ['projects'] })
      navigate('/bots', { replace: true })
    } catch (cause) {
      setError(cause instanceof ApiError && cause.code === 'VERSION_CONFLICT'
        ? '此 Bot 已被修改，请刷新页面查看最新设置。' : '保存失败，请核对模型、项目和技能是否仍然可用。')
    } finally { setSaving(false) }
  }

  return <div className={s.editor}>
    <div className={s.toolbar}>
      <div className={s.identity}><Avatar kind={draft.avatar} /><div><h2>{draft.title || '选择一个职位'}</h2>
        <small>{draft.models.length} 个模型 · {draft.projects.length} 个项目</small></div></div>
      {admin && <div className={s.controls}>
        <label><input type="checkbox" checked={draft.enabled} onChange={e => change({ enabled: e.target.checked })} />启用</label>
        <button className={s.primary} onClick={save} disabled={saving}>{saving ? '保存中…' : bot ? '保存设置' : '创建 Bot'}</button>
      </div>}
    </div>
    <Glass className={s.tabs} material="regular" role="group" aria-label="Bot 设置">
      {tabs.map(key => <button key={key} aria-pressed={tab === key} onClick={() => select(key)}>{key}</button>)}
    </Glass>
    {error && <p role="alert" className={s.error}>{error}</p>}
    <fieldset disabled={!admin || saving} className={s.fields}>
      {tab === '身份' && <>
        {admin && <div className={s.templates}>
          {botTemplates.map(([id, title, duties]) => <button key={id} aria-pressed={draft.avatar === id}
            onClick={() => change({ avatar: id, title: duties ? title : '', duties })}>
            <Avatar kind={id} />{title}
          </button>)}
        </div>}
        <div className={s.names}>
          <label>名称<input value={draft.name} maxLength={48} placeholder="给 Bot 起个名字" onChange={e => change({ name: e.target.value })} /></label>
          <label>职位<input value={draft.title} maxLength={48} onChange={e => change({ title: e.target.value })} /></label>
          <label>部门<input value={draft.department} maxLength={48} placeholder="可选" onChange={e => change({ department: e.target.value })} /></label>
        </div>
        <label>工作职责<textarea rows={4} maxLength={2000} value={draft.duties} placeholder="职责范围、预期交付物和验收标准"
          onChange={e => change({ duties: e.target.value })} /></label>
        <label>工作风格<textarea rows={2} maxLength={512} value={draft.style} placeholder="例如，先列出分歧和依赖，再给出建议"
          onChange={e => change({ style: e.target.value })} /></label>
      </>}
      {tab === '模型' && <>
        <label><input type="checkbox" disabled={!admin || saving} checked={!!draft.collaboration}
          onChange={e => change({ collaboration: e.target.checked ? { criteria: '' } : undefined })} />多模型协作</label>
        {draft.collaboration ? <>
          <p>选择一个主脑和 1 至 3 个协作模型。主脑向有权限的模型分发任务并验收，最多返工一次。子任务可能发送到其他供应商并产生额外费用。</p>
          <label>验收标准<textarea rows={3} maxLength={2000} disabled={!admin || saving}
            placeholder="逐条核对需求，给出可验证的依据，标明未验证的结论。"
            value={draft.collaboration.criteria} onChange={e => change({ collaboration: { criteria: e.target.value } })} /></label>
        </> : <p>成员只能使用自己和 Bot 同时获授权的模型。默认模型不可用时，将使用双方均可用的首个模型。</p>}
        <label>{draft.collaboration ? '主脑模型' : '默认模型'}
          <GlassSelect label={draft.collaboration ? '主脑模型' : '默认模型'} value={draft.defaultModel} placeholder="请先分配模型"
            disabled={!admin || saving} onChange={defaultModel => change({ defaultModel })}
            options={draft.models.map(name => ({
              value: name, label: display(name), icon: <ModelIcon brand={info.modelOptions.find(m => m.name === name)?.brand} />
            }))} />
        </label>
        <div className={s.options}>
          {(admin ? [...models, ...missingModels] : draft.models).map(name =>
            <label key={name}><input type="checkbox" checked={draft.models.includes(name)} onChange={() => chooseModel(name)} />
              <ModelIcon brand={info.modelOptions.find(m => m.name === name)?.brand} size={16} />{display(name)}{missingModels.includes(name) && '（不可用）'}</label>)}
        </div>
        {admin && <Link to="/admin/models">打开模型中心</Link>}
      </>}
      {tab === '技能与工具' && <>
        <h3>Skill</h3><p>只允许选中的技能自动触发或手动调用，仍受当前用户角色限制。</p>
        <div className={s.options}>
          {(admin ? [...skills, ...missingSkills] : draft.skills).map(name => <label key={name}>
            <input type="checkbox" checked={draft.skills.includes(name)} onChange={() => change({ skills: toggle(draft.skills, name) })} />
            <span>{name}<small>{info.skills.find(skill => skill.name === name)?.when ?? '不可用'}</small></span>
          </label>)}
          {!admin && !draft.skills.length && <p>未分配技能</p>}
        </div>
        {admin && <>
          <h3>工具与 MCP</h3><p>仅管理员对话可以使用已授权的外部工具。普通成员不会继承管理员工具权限。</p>
          <div className={s.options}>
            {[...directory.tools, ...missingTools].map(name => <label key={name}>
              <input type="checkbox" checked={draft.tools.includes(name)} onChange={() => change({ tools: toggle(draft.tools, name) })} />
              {name}{missingTools.includes(name) && '（不可用）'}
            </label>)}
            {!directory.tools.length && <p>尚未接入外部工具</p>}
          </div>
        </>}
      </>}
      {tab === '项目与记忆' && <>
        {admin && <div className={s.grant}><label><input type="checkbox" checked={!!draft.allowNewProjects}
          onChange={e => change({ allowNewProjects: e.target.checked })} />允许成员创建项目时选用此 Bot</label></div>}
        <p>项目记忆由管理员明确填写，在该项目内跨会话共享。项目成员可见，内容会发送给所选模型，请勿填写凭据。</p>
        {!projects.length && <Link to="/projects">前往本地项目添加项目</Link>}
        {projects.map(project => {
          const grant = draft.projects.find(p => p.projectId === project.id)
          if (!admin && !grant) return null
          return <div key={project.id} className={s.grant}>
            <label><input type="checkbox" checked={!!grant} onChange={() => {
              if (grant) setRemovedMemories(old => ({ ...old, [project.id]: grant.memory }))
              change({ projects: grant ? draft.projects.filter(p => p !== grant)
                : [...draft.projects, { projectId: project.id, memory: removedMemories[project.id] ?? '' }] })
            }} />
              {project.name}</label>
            {grant && <textarea aria-label={project.name + ' 的项目记忆'} placeholder="记录已确认的规范、重要决策和偏好"
              rows={3} maxLength={4000} value={grant.memory} onChange={e => change({
                projects: draft.projects.map(p => p === grant ? { ...p, memory: e.target.value } : p)
              })} />}
          </div>
        })}
      </>}
    </fieldset>
  </div>
}
