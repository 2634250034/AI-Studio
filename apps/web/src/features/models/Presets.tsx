import { useState } from 'react'
import { ChevronRight, KeyRound, Settings2 } from 'lucide-react'
import type { ApiPreset } from '@studio/shared'
import { ModelIcon } from '../../components/ModelIcon'
import s from './models.module.scss'

export const presets = {
  openai: { name: 'OpenAI', key: 'https://platform.openai.com/api-keys', hint: 'OpenAI API · 按量计费' },
  claude: { name: 'Claude', key: 'https://platform.claude.com/settings/keys', hint: 'Anthropic · Messages API' },
  gemini: { name: 'Gemini', key: 'https://aistudio.google.com/api-keys', hint: 'Google AI Studio · Gemini API' },
  deepseek: { name: 'DeepSeek', key: 'https://platform.deepseek.com/api_keys', hint: 'DeepSeek 开放平台' }
}
export type Choice = ApiPreset | 'custom'

export function Presets({ choose }: { choose(value: Choice): void }) {
  const [filter, setFilter] = useState('')
  const query = filter.trim().toLowerCase()
  const list = (Object.keys(presets) as ApiPreset[]).filter(key =>
    (presets[key].name + presets[key].hint).toLowerCase().includes(query))
  return <div className={s.form}>
    <input type="search" placeholder="搜索供应商" aria-label="搜索供应商" value={filter} onChange={e => setFilter(e.target.value)} />
    <a className={s.route} href="/connections"><KeyRound size={19} /><span>账号登录<small>ChatGPT 套餐 · Google 授权</small></span><ChevronRight size={16} /></a>
    <div className={s.presetList}>{list.map(key => <button type="button" key={key} onClick={() => choose(key)}>
      <span className={s.logo}><ModelIcon brand={key} size={24} /></span>
      <span>{presets[key].name}<small>{presets[key].hint}</small></span>
    </button>)}</div>
    <button type="button" className={s.route} onClick={() => choose('custom')}><Settings2 size={19} />
      <span>自定义配置<small>OpenAI 兼容或 Anthropic 协议</small></span><ChevronRight size={16} /></button>
  </div>
}
