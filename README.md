# AI Studio

个人版 AI 工作台。当前交付阶段 2 的本地服务、Agent 循环、SQLite 和 Trace API。工作台界面安排在阶段 4。[开发计划](DEVELOPMENT_PLAN.md) · [架构](docs/01-architecture.md) · [配置](docs/01-config.md) · [数据库](docs/01-database.md) · [AI 契约](docs/01-ai-contracts.md)

## 无密钥体验

使用 Node.js 22.14+、pnpm 10.16.1。在仓库根目录运行以下命令。依赖安装需要访问软件仓库，之后的验证只使用本机资源。

```sh
pnpm install --frozen-lockfile
pnpm check
pnpm test:http
pnpm demo
```

- `pnpm check` 执行严格类型检查和自动化测试。SQLite 使用真实驱动，模型响应来自测试夹具。
- `pnpm test:http` 用临时回环端口验证 Anthropic 请求、流式文本、并发拒绝、客户端断开及上游取消。
- `pnpm demo` 用 OpenAI 官方 SDK 请求本机模拟端点，使用独立内存库，不读取私有配置。模拟模型第一次传错参数，读取错误后纠正，再根据工具返回回答。演示程序会逐一比较实际收到的请求与记录的快照。
- [查看一次完整演示记录](docs/02-demo.json)。可按 `trace.spans` 查看 3 次请求与生成、2 次工具调用和根节点。第一个工具节点失败是预期行为。模型回复与用量均为模拟数据。

## 启动本地服务

保留已有的 `config.json`。首次创建时可参考 [config.example.json](config.example.json)。设置 `API_KEY`、`API_URL`、`protocol` 和 `models.main`。无需单独指定的辅助模型字段请直接省略。示例中的占位符无法通过校验。协议可选 `openai` 或 `anthropic`。按实际模型能力核对上下文窗口与预留输出。密钥和中转地址只保存在本机私有配置，勿粘贴进对话、文档或提交记录。

```sh
pnpm start
```

服务在本机回环地址的 8787 端口运行。配置修改后需要重启。开发时可用 `pnpm dev`。启动本身不请求模型，向正式服务发送聊天消息会使用实际配置并可能产生费用。首次启动先校验配置，通过后才创建 `data/studio.sqlite`、执行迁移、补齐三份空白角色画像并恢复未结束的 Trace。每个数据库只允许一个运行实例。遇到 `DATABASE_BUSY` 时应先确认其他实例是否在运行。

## HTTP 接口

以下路径相对于本机服务。开发时通过同源代理访问。服务无多人认证，应保持本机使用。请求体为 JSON。

| 方法与相对路径 | 参数 | 返回 |
| --- | --- | --- |
| GET `/api/health` | 无 | 服务存活状态，不验证模型网络 |
| POST `/api/conversations` | `role` 取 frontend、ui 或 backend | 201，返回 conversationId 和角色 |
| POST `/api/chat` | `conversationId`、`text` | SSE 流，每条数据含 traceId、seq、type |
| GET `/api/conversations/{id}` | 可选 after 和 limit，默认 0 和 50，最多 100 | 按消息序号分页、下一游标及本会话 Trace 索引 |
| GET `/api/traces/{id}` | Trace ID | 按 parentSpanId 可还原的节点列表和脱敏详情 |

同一会话仅允许一轮运行，第二个请求返回 409。SSE 首条为 `trace.start`，中间包含文本、用量和工具事件，终态为 `trace.end` 或 `error`。中途断开会中止任务，客户端可通过历史接口回查。不要收到错误后自动重放工具操作。

## 运行边界

- 四层组装和历史压缩按字符数和 UTF-8 字节估算预算，不能保证与供应商分词完全一致。压缩仅覆盖已结束的完整轮次。失败的轮次仍可查，不重放未完成的调用组。压缩失败且原文也装不下时返回 `CONTEXT_OVERFLOW`。
- 默认开启脱敏追踪。详细内容关闭时仍保留状态、时间和关联关系。未知的 Token、费用和首字延迟为 null。成本按实际模型名查配置。以供应商报告为准。仅收集公开文本、工具及用量，未公开的推理不可用。
- 保存与展示前处理常见敏感字段及已知配置值。含结构化片段或疑似凭据的增量可能暂存到终态再发送。SQLite 为本地明文存储，仍会包含业务内容，不适合存放秘密。
- 阶段 2 仅在测试和演示注入工具。正式服务尚未开放外部工具、MCP、Skill 与会议接口，启用尚未支持的配置时启动器会拒绝启动。
