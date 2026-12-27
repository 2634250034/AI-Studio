import { z } from 'zod'

export const botTemplates = [
  ['manager', '项目经理', '拆解目标，标明负责人、依赖、里程碑与交付风险，列出待确认事项。'],
  ['product', '产品经理', '整理需求和业务边界，输出用户故事、验收标准与待确认问题。'],
  ['design', 'UI 设计师', '设计界面布局与交互状态，兼顾响应式、可访问性与视觉一致性。'],
  ['frontend', '前端工程师', '分析页面结构、交互、接口依赖与前端实现方案，给出验证步骤。'],
  ['backend', '后端工程师', '分析接口、数据结构、权限与异常处理，给出服务端实现方案。'],
  ['architect', '架构师', '评估技术选型、模块边界、演进成本与系统风险。'],
  ['qa', '测试工程师', '从验收标准提取正常、边界与异常用例，标注验证方法和预期结果。'],
  ['review', '代码审查员', '按严重程度报告代码问题，给出依据、影响范围与回归建议。'],
  ['ops', '运维工程师', '制定构建、部署、监控和回滚计划，明确操作风险与审批节点。'],
  ['meeting', '会议助理', '整理会议事实、决策和行动项，区分明确结论与推测。'],
  ['custom', '自定义', '']
] as const

const names = z.array(z.string().trim().min(1).max(256)).max(256)
  .refine(values => new Set(values).size === values.length)
export const BotIdentity = z.strictObject({
  name: z.string().trim().min(1).max(48),
  avatar: z.enum(botTemplates.map(([id]) => id)),
  title: z.string().trim().min(1).max(48),
  department: z.string().trim().max(48),
  duties: z.string().trim().min(1).max(2000),
  style: z.string().trim().max(512)
})
export const BotInput = BotIdentity.extend({
  enabled: z.boolean(),
  allowNewProjects: z.boolean().optional(),
  models: names.min(1),
  collaboration: z.strictObject({ criteria: z.string().trim().min(1).max(2000) }).optional(),
  defaultModel: z.string().min(1).max(256),
  skills: names,
  tools: names,
  projects: z.array(z.strictObject({ projectId: z.uuid(), memory: z.string().trim().max(4000) })).max(256)
}).refine(b => b.models.includes(b.defaultModel) && (!b.collaboration || (b.models.length >= 2 && b.models.length <= 4))
  && new Set(b.projects.map(p => p.projectId)).size === b.projects.length
  && (!b.enabled || b.allowNewProjects || b.projects.length > 0))

export type BotInput = z.infer<typeof BotInput>
export type BotIdentity = z.infer<typeof BotIdentity>
export type Bot = BotInput & { id: string; revision: number }
export type BotContext = BotIdentity & { id: string; memory: string; revision: number }
export interface BotDirectory {
  bots: Bot[]
  tools: string[]
  canManage: boolean
}
export type BotChoice = Pick<Bot, 'id' | 'name' | 'avatar' | 'title'>
export interface BotRepository {
  assignable(): (BotChoice & Pick<Bot, 'models'>)[]
  list(): Bot[]
  save(input: BotInput, update?: { id: string; revision: number }): Bot
  require(id: string, projectId: string): Bot
}
