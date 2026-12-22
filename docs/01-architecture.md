# AI Studio · 阶段 1 架构审查

[返回开发计划](../DEVELOPMENT_PLAN.md)

## 技术与边界

首版为单用户、本机运行的模块化单体。开发时 Vite 代理同源 API，发布时 Fastify 托管构建后的静态资源与接口。服务只绑定本机回环地址，检查 Host 和浏览器 Origin，默认禁止跨域访问。对话由 Fetch POST 建立 SSE 流，历史与 Debug 使用普通 HTTP 查询。暂不提供公网部署或远程多用户权限。

| 板块 | 选择及理由 |
| --- | --- |
| 工作台 | React + TypeScript + Vite。React Router 切换页面，Zustand 保存临时交互状态，TanStack Query 管理服务端数据。一个会话同一时间只显示其当前请求的增量。 |
| 视觉 | Radix Primitives 负责焦点及键盘交互，SCSS Modules 和 CSS 变量统一主题。白色主画布，石墨色夜间画布，系统字体，少量蓝色。只在导航栏、浮层和输入框用玻璃效果。正文、代码和账单保持实色。Lucide React 提供图标，复杂动效按需使用 GSAP。 |
| 服务 | Node.js LTS + Fastify + Pino。模型、工具与 SSE 以异步 I/O 为主。服务与 CLI 直接共享 TypeScript 核心模块，公开事件只需一份 Zod 契约。限制同步数据库操作的体积，避免在事件循环做大型文档运算。 |
| 引擎 | 原生 TypeScript 手写循环。OpenAI 与 Anthropic 官方 SDK 封装于独立适配器。主力、轻量、压缩、裁判由配置选模。首版使用 OpenAI Chat Completions 与 Anthropic Messages 的工具和流式子集。缺失的供应商能力须明确报告。 |
| 扩展 | Skill 管理指令、逻辑工具权限和输出格式。内置函数、HTTP、官方 MCP TypeScript SDK 统一进入工具注册表和执行器。模型只能从当前授权集合选择。 |
| 存储 | SQLite + better-sqlite3 + Drizzle ORM，Drizzle Kit 负责迁移。短事务、分页读取，网络请求在事务外。单人按角色保存画像，未来多人化需要重新设计隔离键与权限。 |
| 测试 | pnpm Workspace 管理依赖。Vitest 做离线测试，Eval CLI 复用引擎与加载器，使用独立测试库和脱敏报告。 |

## 目标目录

下列是五阶段完成后的目录。当前只有阶段 1 设计文件、配置与忽略规则。各工作区按需包含自己的 package.json、tsconfig.json 和 tests/，根目录集中管理锁文件与公共编译选项。

```text
AI Studio/
├── AGENTS.md
├── DEVELOPMENT_PLAN.md
├── docs/
│   ├── 01-architecture.md
│   ├── 01-config.md
│   ├── 01-database.md
│   └── 01-ai-contracts.md
├── .gitignore
├── config.json                       本机私有
├── config.example.json
├── package.json
├── pnpm-workspace.yaml
├── pnpm-lock.yaml
├── tsconfig.base.json
├── vitest.config.ts
├── apps/
│   ├── web/
│   │   ├── index.html
│   │   ├── vite.config.ts
│   │   └── src/
│   │       ├── main.tsx
│   │       ├── router.tsx
│   │       ├── api/                   类型化请求、SSE 解析
│   │       ├── components/ui/         Radix 封装
│   │       ├── features/
│   │       │   ├── chat/
│   │       │   ├── meetings/
│   │       │   └── debug/
│   │       ├── stores/
│   │       └── styles/                主题变量、玻璃、动效与降级
│   └── server/src/
│       ├── main.ts                    配置校验、依赖装配、启动
│       ├── routes/                    chat、meetings、profiles、traces
│       ├── services/                  会话管理、事实抽取、角色投影
│       └── transport/                 SSE、错误映射、断连清理
├── packages/
│   ├── shared/src/                    浏览器安全的 Zod DTO 与事件
│   ├── config/src/                    schema、loader、配置错误
│   ├── ai-core/src/
│   │   ├── agent/                     决策循环、期限与停止条件
│   │   ├── context/                   四层组装、压缩、预算
│   │   ├── memory/                    画像与快照读取接口
│   │   ├── providers/                 官方 SDK 适配及请求采集
│   │   ├── skills/                    索引、路由与加载
│   │   ├── tools/                     注册、执行、HTTP、MCP
│   │   ├── guardrails/                权限、校验与脱敏
│   │   ├── trace/                     Tracer 与计量
│   │   └── runtime.ts                 服务端与 Eval 共用的引擎工厂
│   └── database/
│       ├── drizzle.config.ts
│       ├── migrations/
│       └── src/
│           ├── schema/
│           └── repositories/
├── prompts/                           版本化静态底座及任务模板
├── skills/                            每项独立索引与指令正文
├── eval/
│   ├── src/                           CLI、断言、裁判、报告比较
│   ├── datasets/golden.json
│   └── reports/                       忽略
├── data/studio.sqlite                 忽略
└── logs/                              忽略
```

## 模块怎样协作

- 浏览器只引用 shared 中的公开类型和校验器。配置、数据库、引擎与原始 Trace 均留在服务端。Vite 的静态根限定在 web 目录，禁止把仓库根作为静态目录。Markdown 渲染禁用原始 HTML。
- 服务与 Eval 分别传入运行配置和仓储实现。引擎通过接口读画像、消息和快照并写 Trace，不依赖 Fastify 或具体数据库驱动。数据库适配器仅引用所需的接口类型。API 和 CLI 各自持有生命周期，禁止相互导入入口。
- 用户消息先持久化，获得会话序号，再建立 Trace。按会话串行处理写入，避免并发消息交错。模型选工具后先验证权限、参数与剩余预算，结果写回历史后再组装下一步。收到取消时停止下游调用，清理未完成节点。历史重放排除不完整工具组。
- SSE 事件统一携带 `traceId`、递增 `seq`、类型和经校验的公开数据。开始、增量、能力调用、计量、结束或错误均可关联。只发一次终态。断线后通过历史接口查终态，禁止自动重放有副作用的请求。
- 会议抽取使用无角色、无历史、无工具的专用模板。中立事实入库后，服务先按角色与排除项过滤，再把保留的事实送给投影请求。验证来源引用后按版本写缓存。角色是阅读偏好，个人版 Debug 仍能查本人原始会议，不能把它作为多人权限隔离方案。

更多边界见[配置](01-config.md)、[数据库](01-database.md)和[AI 接口](01-ai-contracts.md)。
