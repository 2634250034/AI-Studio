# AI Studio

支持项目协作的 AI 工作台。阶段 4 已接通登录、项目授权、排期、代码仓库、React 对话与会议。[界面设计与交互](docs/04-design.md) · [开发计划](DEVELOPMENT_PLAN.md) · [架构](docs/01-architecture.md) · [配置](docs/01-config.md) · [数据库](docs/01-database.md) · [AI 契约](docs/01-ai-contracts.md)

## 登录和项目协作

首次正式部署请先读[登录与企业授权](docs/04-auth.md)。管理员配置是正式服务的必填项。企业微信、钉钉和飞书按需接入，未配置的平台不会跳转到授权页。离线预览通过独立的演示成员和演示管理员体验两种身份。

- 登录用户都可以在「本地项目」中创建项目。项目创建者与管理员在「驾驶舱 → 项目详情 → 项目成员」管理已登录过的账号。普通用户的列表、汇总、项目内容、成员名单与 Git 记录受成员权限约束。管理员可管理全部项目，旧项目归管理员。
- 项目成员共同维护项目状态、任务与五阶段排期。个人对话、会议原文、角色画像和 Trace 按账号隔离。成员被移除后也不能继续读取该项目下的旧会话。服务端注册目录、全局余额与配置的外部工具仅向管理员开放。
- 在「项目甘特图」点击日期修改计划，默认从项目创建当天开始，每阶段一天。成员可按原型设计、UI 设计、测试、验收、上线/打包的顺序点击「标记已完成」。服务记录操作者与时间，禁止跳步和重复确认。完成最后一项不会自动部署、打包或修改任务完成率。
- 桌面收起导航后保留图标栏，悬停可查看功能名称。手机端使用抽屉。

### 从代码创建项目

- **GitHub 克隆**支持 GitHub 公开仓库。使用仓库 HTTPS 地址、SSH 形式地址或所有者和仓库名。服务端统一匿名 HTTPS 克隆指定基线分支，留空则克隆远端默认分支，不接受内嵌令牌，不递归克隆子模块。服务器需安装 Git。离线演示关闭外部克隆。
- **本地上传**支持选择文件夹或多个文件。服务保留相对路径，总计上限 50 MiB，最多 1,000 个文件。会过滤隐藏文件、Git 元数据、依赖目录和常见凭据，仍请在上传前自行确认不含敏感信息。导入失败会清理本次临时目录。
- **本机目录**只允许管理员关联服务所在机器上的既有目录。关联已有仓库时请选 Git 工作区根目录，基线分支只作为项目设置，不改变当前分支或暂存区。
- **默认 Bot** 可留空，新对话将直接使用默认模型。管理员可以从已启用且有可用模型的 Bot 中选择。普通成员只能选择管理员已开放给新项目且自己有可用模型的 Bot。新项目不会复制原项目的记忆。切换到普通对话不改变项目默认设置。
- **初始化本地 Git** 默认关闭。勾选后，仅为没有 Git 元数据的目录创建仓库，使用填写的基线分支，留空取 `main`。首次提交会跳过受保护路径、疑似凭据、链接和被忽略的文件。没有合适文件时只建仓库。不会推送到远端。
- **大文件保护** 默认启用。AI Studio 按暂存版本检查大小，超过 10 MiB 时取消暂存，保留工作区文件。对新增文件写入仓库本地的 `.git/info/exclude`，已跟踪文件保留原有版本并继续显示本地修改。此设置只作用于平台操作，不安装 Git 钩子。
- 项目详情的「Git 提交」按当前本机分支分页展示作者、时间、提交说明和短哈希。刷新只重新读取本地记录，不拉取远端变更。纯文件上传不含提交历史。服务不会自动执行导入的项目代码。
- 正式导入保存到私有的 `data/repositories/`，不会通过前端静态服务发布。升级前停服备份整个 `data/`，包括主 SQLite、账号隔离库及导入目录。服务端会话保存在内存，重启后重新登录。

## 项目工作台

从「本地项目」选择项目后开启会话，也可切到 Workflow 免选项目。旧会话先阅读，归档时再绑定。模型、思考深度与每轮工具审核都在输入区调整。[项目、模型、审核和额度说明](docs/04-projects.md)

## 工作区标签

左上角「对话、文件、Git、行为、预览、模型」分别有独立页面，切换当前会话内的标签保留草稿。文件只读，Git 支持查看差异、暂存、取消暂存、确认提交和快进拉取。「行为」按轮显示本人 AI 的技能和工具活动。「模型」承接 Debug 的完整请求与账单。见[项目预览授权、Git 边界和验收说明](docs/04-workspace-tabs.md)。

演示时打开「本地项目」，选择「预览实验室」。可查看文件、提交临时改动和启动示例网页。正式项目需由管理员在 `config.json` 配置 `previewCommands`，只为可信代码授权。所有获得项目权限的成员都可以执行上述 Git 操作和启动已授权的预览。

## 驾驶舱与项目导航

- 打开「驾驶舱」查看全部项目和任务汇总。点击项目，在任务清单中新增、编辑、勾选或删除任务。删除前需确认。项目状态可单独设置为未开始、进行中、已暂停、受阻或已完成。
- 完成率按已完成任务数除以任务总数计算。总览按所有项目的任务数汇总，空清单显示「暂无任务」。完成任务不会改动项目状态。最近活动按项目创建、任务变更、状态更新和会话活动中的最新时间排序。
- 打开「本地项目」查看自动换行的卡片，点首张加号卡片添加项目，点项目名选择项目，点「项目详情」进入驾驶舱。卡片和输入框项目切换器都支持按项目名称或路径搜索，可输入多个以空格分隔的关键词。
- 「项目对话」按项目独立展开和分页。Workflow、待归档各自成组。标题和外观选择器使用胶囊布局，界面接入 [OpenGlass UI](https://github.com/moekoelueker/open-glass-ui)，支持浅色、深色与跟随系统。
- 服务启动时执行 SQLite 增量迁移。原有项目初始为未开始，任务清单为空。项目任务由用户维护，对话和会议不会自动添加任务。

## 先看工作台

安装依赖后运行 `pnpm preview`，打开本机回环地址的 4173 端口。先选择「以演示成员登录」查看一个授权项目，或切换至「管理员登录」查看三个项目。以演示管理员身份可从左侧打开示例周会，切换三个角色、点击数字查看原文，或选择「在对话中整理」带入草稿。点击回复下的「本轮详情」检查时间线、脱敏请求和用量。

演示模式有独立的内存 SQLite、本机模拟模型与演示余额。选择项目并启用人工审核后，输入「查询进度」可验证一次性审核。模型使用预设回答及关键词规则，Token 为示例估算。聊天、会议、画像和 Trace 在重启时清空。此入口不读取私有配置，不使用真实模型和外部服务。设备外观偏好保存在当前浏览器。

## 安装与离线验证

使用 Node.js 22.14+、pnpm 10.16.1。在仓库根目录运行以下命令。依赖安装需要访问软件仓库，之后的验证只使用本机资源。

```sh
pnpm install --frozen-lockfile
pnpm check
pnpm test:http
pnpm demo
pnpm demo:meetings
pnpm preview
```

- `pnpm check` 执行严格类型检查和自动化测试。SQLite 使用真实驱动，模型响应来自测试夹具。
- `pnpm test:http` 用临时回环端口验证 Anthropic 请求、流式文本、并发拒绝、客户端断开及上游取消。
- `pnpm demo` 用 OpenAI 官方 SDK 请求本机模拟端点，使用独立内存库，不读取私有配置。模拟模型第一次传错参数，读取错误后纠正，再根据工具返回回答。演示程序会逐一比较实际收到的请求与记录的快照。
- `pnpm demo:meetings` 启动本机模拟模型和工具服务，验证两类外部调用、会话清理、三角色隔离及缓存。使用临时端口和内存数据库，不读取私人纪要。
- [查看一次完整演示记录](docs/02-demo.json)。可按 `trace.spans` 查看 3 次请求与生成、2 次工具调用和根节点。第一个工具节点失败是预期行为。模型回复与用量均为模拟数据。

## 启动本地服务

可运行 `pnpm setup:studio` 在本机交互式补齐系统连接、主模型和管理员信息。所有输入不回显，已配置项会保留。请在服务停止时初始化。已有完整配置可以跳过此步。

保留已有的 `config.json`。首次创建时可参考 [config.example.json](config.example.json)。设置 `API_KEY`、`API_URL`、`protocol`、`models.main`、`auth.publicOrigin` 和 `auth.admin`。不用的企业登录配置整段删除。无需单独指定的辅助模型字段请直接省略。示例中的占位符无法通过校验。协议可选 `openai` 或 `anthropic`。按实际模型能力核对上下文窗口与预留输出。密钥和中转地址只保存在本机私有配置，勿粘贴进对话、文档或提交记录。

```sh
pnpm build
pnpm start
```

打开本机回环地址的 8787 端口。Fastify 仅从 `apps/web/dist` 提供构建后的网页。修改前端后需要重新构建并重启，未构建时仍可使用后端 API。手动修改配置文件后需重启。开发时可用两个终端分别运行 `pnpm dev` 和 `pnpm dev:web`，从 5173 端口访问 Vite 和同源 API 代理。启动时会发现已启用的外部能力。聊天、抽取和生成角色总结均可能产生模型费用。首次启动先校验配置，通过后才创建 `data/studio.sqlite`、执行迁移、补齐三份空白角色画像并恢复未结束的 Trace。每个数据库只允许一个运行实例。遇到 `DATABASE_BUSY` 时应先确认其他实例是否在运行。

## 模型中心

模型中心将平台供应商、个人授权和模型权限分开。平台管理员可以使用 OpenAI、Claude、Gemini、DeepSeek 预设或自定义连接。选择官方预设后填写密钥，可以请求服务商的模型清单并同时添加首个模型。点击供应商卡片进入该连接的模型管理。切换供应商会把其首个可用模型设为平台默认，星标可以指定具体模型。

### 个人授权

- 已配置服务可直接从「授权中心」登录。若尚未配置主模型，可在停止服务后运行 `pnpm setup:personal`，设置本地管理员，然后运行 `pnpm build` 和 `pnpm start`。该入口显式启用 `personalOnly`，已有的完整系统连接不用重新初始化。未配置系统连接时会议提取、角色总结不可用。
- **ChatGPT** 使用本机正式服务的 HTTP 回环地址，`auth.publicOrigin` 的主机必须是 `127.0.0.1`，保持浏览器和服务端口一致。点击「Continue with ChatGPT」，在官方页面确认套餐授权，返回后选择模型并启用。实际可用性由应用、账号和工作区资格决定。参见 [OpenAI 本机应用授权](https://developers.openai.com/siwc/token-sharing-open-source) 及 [当前限制](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations)。
- **Gemini** 由管理员在 Google Cloud 启用 Generative Language API，创建 Web 应用 OAuth 客户端，将 `auth.publicOrigin` 加上路径 `/api/connections/google/callback` 注册为回调。将客户端 ID、密钥和项目 ID 分别填入 `config.json` 的 `modelAuth.google.clientId`、`clientSecret`、`projectId`，重启服务。授权会请求 Google Cloud 平台访问权限，调用使用该项目的配额和计费。参见 [Google 授权说明](https://ai.google.dev/gemini-api/docs/oauth)。
- 个人模型只对发起授权的用户可用。授权中心可以刷新列表、调整个人默认模型、恢复平台默认或断开账号。个人账号凭据保存在服务端 `data/.model-accounts.json`，以文件权限限制访问，未额外加密。请保护本机账户、数据目录与备份，避免向预览脚本或工具开放。退出平台登录不会撤销供应商授权。断开后保留再次登录所需的注册标识，清除本机令牌。远端撤销未确认时请在服务商账号中检查。
- `pnpm preview` 只提供内存中的模拟授权和模型调用，不会向真实账号发起授权。

### 平台模型

管理员可以从侧栏进入「模型中心」。首次打开时，对话模型沿用 `models.main` 和 `modelOptions`。首次保存后，`config.json` 的 `modelCenter` 保存独立的对话目录。界面保存实时生效，系统连接、会议提取及总结继续使用原有配置。请将配置文件只授权给运行服务的用户，密钥在文件中以明文保存。

1. 添加供应商，选择 OpenAI 兼容或 Anthropic 协议并输入公网 HTTPS 基础地址和密钥。连接可按账号分别创建。更换地址需重新填写密钥。原系统连接保留在原配置中。
2. 选中供应商，添加模型。显示名称需全局唯一，模型 ID 使用上游的原始标识。新模型默认仅管理员可用。可选择特定成员或全员，并设置窗口、思考深度和价格。
3. 点击试管图标确认短请求测试，可能产生费用。测试不会携带业务对话。通过星标选择默认模型，未获授权的成员使用其可见列表中的第一个模型。停用供应商会同时暂停该连接下所有对话模型。清空关联模型后可移除供应商。
4. 在 `pnpm preview` 中以演示管理员查看此流程。演示连接不接收真实凭据，所有模型都指向本地模拟服务，重启即重置。

## Bots

管理员在「Bots」中选择职位模板或自行填写名称、职责和风格，分配模型及默认模型，按需启用技能和工具，再选择项目。未启用的 Bot 可以暂不分配项目。管理员可以为同一个 Bot 在不同项目中分别填写记忆。记忆对相应项目的成员可见，会发送给选中的模型。请勿填入密钥或私人信息。移除项目授权会清除该项目的 Bot 记忆，不会删除已存的对话和请求记录。

成员可从卡片选择项目开始对话，也可以在项目会话中切换 Bot。切换将新开会话，原会话继续绑定原 Bot。用户画像与 Bot 职位独立，项目权限、模型授权和技能约束同时生效。普通成员不会继承管理员的外部工具权限。停用 Bot 后原会话保留供查看。Workflow 不绑定 Bot。

Bot 动物头像来自 [Microsoft Fluent Emoji](https://github.com/microsoft/fluentui-emoji/tree/1ffb34c752ecf5d402f04cfb4b392c77f57c54bc)，使用 [MIT 许可证](apps/web/public/animals/LICENSE.txt)，本地提供 PNG 资源。

模型和账号标志取自 [Lobe Icons](https://github.com/lobehub/lobe-icons) 的静态 SVG 包（1.107.0），[许可声明](apps/web/public/brands/LICENSE.txt)随应用分发。品牌标志仅用于标识对应的服务商和模型。

## HTTP 接口

以下路径相对于本机服务。开发时通过同源代理访问。工作区 API 要求登录会话。浏览器写操作需来自同源页面，除文件上传外请求体为 JSON。

| 方法与相对路径 | 参数 | 返回 |
| --- | --- | --- |
| GET `/api/health` | 无 | 服务存活状态，不验证模型网络 |
| GET `/api/conversations` | 可选 offset 和 limit，默认 0 和 30，最多 100。可按 projectId 或 mode 过滤，两者互斥 | 按最近更新排序，返回 items 和 nextOffset。标题截取首条已脱敏消息，空会话隐藏 |
| GET `/api/workspace` | 无 | 可选模型、深度、技能索引与默认审核模式 |
| GET `/api/quota` | 无 | 服务商余额、本地用量与剩余预算 |
| GET 或 POST `/api/projects` | 管理员关联目录提交 name 和 path | 当前用户的可见项目或新增项目 |
| POST `/api/projects/clone` | name、url | 从公开 GitHub 仓库创建 |
| POST `/api/projects/upload` | multipart，name 和 files | 从文件或文件夹创建 |
| GET `/api/projects/{id}/commits` | offset、limit | 当前分支提交记录 |
| GET `/api/projects/{id}/access` | 项目 ID | 成员与阶段，管理者可见可选账号 |
| PUT `/api/projects/{id}/members` | userId、enabled | 授权或移除成员 |
| PATCH `/api/projects/{id}/stages/{index}` | start、end，格式 YYYY-MM-DD | 修改第 0 至 4 阶段排期 |
| POST `/api/projects/{id}/stages/{index}/complete` | 当前阶段序号 | 确认完成并进入下一阶段 |
| GET `/api/projects/overview` | 无 | 各项目状态、完成率、任务数、对话数与最近活动 |
| PATCH `/api/projects/{id}` | status | 更新项目状态并返回最新汇总 |
| GET 或 POST `/api/projects/{id}/tasks` | 新增时提交 title | 任务列表或新增任务 |
| PATCH 或 DELETE `/api/projects/{id}/tasks/{taskId}` | 编辑时提交 title 或 done | 更新或删除当前项目的指定任务 |
| POST `/api/conversations` | role 和 mode，project 模式必填 projectId，workflow 模式不绑定 | 201，返回会话 ID、角色与归属 |
| PUT `/api/conversations/{id}/project` | projectId | 仅允许旧会话一次性归档 |
| POST `/api/traces/{traceId}/reviews/{requestId}` | approved 布尔值 | 单次审核决定，失效或重复返回 409 |
| POST `/api/chat` | `conversationId`、`text`，可选 `skill`、`model`、`effort`、`review`、`followUp` | SSE 流，每条数据含 traceId、seq、type、atMs |
| GET `/api/conversations/{id}` | 可选 after 和 limit，默认 0 和 50，最多 100 | 按消息序号分页、下一游标及本会话 Trace 索引 |
| GET `/api/traces/{id}` | Trace ID | 按 parentSpanId 可还原的节点列表和脱敏详情 |

同一会话仅允许一轮运行，第二个请求返回 409。SSE 首条为 `trace.start`，中间包含文本、用量和工具事件，终态为 `trace.end` 或 `error`。中途断开会中止任务，客户端可通过历史接口回查。不要收到错误后自动重放工具操作。

聊天页按真实事件展示上下文组装、模型请求、Skill、工具和审核步骤。生成时的等待时间从页面发起请求起算，字符速度取已显示正文的估计值。完成后的模型首字延迟取 SDK 收到首个可见文本的耗时，平均速度按接口返回的输出 Token 除以模型请求总时长计算，包含首字等待。公开推理摘要仅在服务商提供时展示。

停止或异常中断时，收到的公开正文经脱敏后按 `partial` 保存，未确认安全的尾部会隐藏。普通新问题不重放未完成的轮次。最后一轮可通过 `followUp` 指定该轮 `traceId` 和 `action`，选择 `regenerate` 用当前模型重答原问题，或 `continue` 参考上次回答发起续写。两者都会创建新的计费请求，保留原记录并强制工具审核。前端刷新可回看已保存内容，暂不支持后台生成或断点续传。

## 会议与画像

[阶段 3 接口设计及验收样例](docs/03-design.md) · [共享数据契约](packages/shared/src/meetings.ts)

1. 向 `POST /api/meetings` 发送 `title` 和 `rawMinutes`。成功返回 201 和 `{meeting, traceId}`，保留 `meeting.id` 与 `revision`。抽取调用轻量模型，未指定时回退到主模型。若原文已保存但抽取失败，错误响应中含 `meetingId` 和 `traceId`，用 `POST /api/meetings/{id}/extract` 重试。
2. 通过 `GET /api/meetings?offset=0&limit=20` 分页查看 `items` 和 `nextOffset`。用 `GET /api/meetings/{id}` 查看原文及事实。更新使用 `PUT /api/meetings/{id}`，提交标题、原文及当前版本号 `revision`。过期写入返回 409。
3. 无需请求体即可调用 `POST /api/meetings/{id}/summaries/{role}`。返回 `summary`、已筛选的 `facts`、`traceId`、`cached` 和 `source`。每条行动项、依赖和决定用 `factIds` 关联证据。来源标记分别为新生成 `generated`、持久缓存 `cache`、复用并发生成 `shared` 和无匹配事实 `empty`。共享请求可在根 Span 的 `sharedTraceId` 查询原始生成。
4. `GET /api/profiles/{role}` 读取角色画像。向同一路径 PUT 时仅提交 `revision`、`focus_areas`、`excluded_topics` 和 `response_bias`。更新后该角色的总结与历史快照重新计算。

点击会议列表项、录入会议或切换角色时可能触发生成，刷新详情页只读取已有事实，手动选择角色才请求总结。选择左下角「个人工作区」可编辑三个角色的画像。

会议专用请求禁止执行工具。角色筛选依赖模型的目标角色标签，排除项按规范化后不区分大小写的子串匹配。服务验证引文确实出现在原文中、总结引用的事实属于当前视角。引用成立并不保证每条推论准确，重要结论仍需回查原文。角色用于个性化展示，账号拥有者仍能读取自己的完整会议和 Trace。

## Skill 与外部接入

- 每个 Skill 的索引和正文分别存放于独立目录。显式选择优先，未指定时按授权范围内的最长匹配触发语选择。一次对话只激活一个 Skill。未命中时可使用本轮全部已授权工具，命中时只可使用交集。正文首次命中后在该服务实例中复用，修改后重启生效。
- 私有配置的 `tools`、`mcpServers` 均默认空。只有 `enabled` 显式为 true 才启用。启动器会连接已启用的远程服务或运行本地程序，只配置可信来源。实际字段见[当前 Zod 定义](packages/config/src/schema.ts)。
- 输入结构必须是对象。出参缺少声明时可用 `mcpServers[].outputSchemas` 以原始名称补充。只支持[可验证的 Schema 子集](packages/ai-core/src/tools/schema.ts)。启用项的契约缺失、未知约束、命名冲突或发现失败都会阻止启动。调用过程中失败会以安全错误码反馈并记入 Trace。

## 运行边界

- 输入框以最近一次主请求的接口输入用量为基准，在浏览器中对可见回复和草稿增量分词。切换模型后，发送前的数字仅供参考。缺少用量时显示本地估算。用量面板单独统计每次模型调用，包含压缩等额外请求。
- 服务端使用本地 o200k_base 分词估算，供应商分词和消息封装可能不同。当前会话的历史前缀、模型和规则保持一致时，使用接口返回的输入 Token 校准，再估算新增消息。重启后首次请求重新估算。
- 在模型中心填写总窗口 `windowTokens` 和可选的最大输入 `maxInputTokens`。可用输入取最大输入和总窗口扣除 `context.outputReserveTokens` 后的较小值。默认达到可用输入的 80% 时尝试压缩，比例可通过 `context.compressionThresholdRatio` 调整。保留旧字段 `compressionThresholdTokens` 会额外按历史长度触发压缩。压缩仅覆盖已结束的完整轮次。失败的轮次仍可查，不重放未完成的调用组。压缩失败且原文也装不下时返回 `CONTEXT_OVERFLOW`。
- 默认开启脱敏追踪。详细内容关闭时仍保留状态、时间和关联关系。未知的 Token、费用和首字延迟为 null。成本按实际模型名查配置。以供应商报告为准。仅收集公开文本、工具及用量，未公开的推理不可用。
- 保存与展示前处理常见敏感字段及已知配置值。含结构化片段或疑似凭据的增量可能暂存到终态再发送。SQLite 为本地明文存储，仍会包含业务内容，不适合存放秘密。
