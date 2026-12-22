# 阶段 1 · SQLite 数据库设计

本稿供架构审查。阶段 2 用 Drizzle 管理表结构和迁移。下面的 SQL 可以在空白内存库中验证约束。服务每次打开连接都要开启外键。所有 ID 使用文本，时间使用 UTC Unix 毫秒。JSON 用 TEXT 存储，数据库检查基本形状，读写边界用 Zod 验证字段、元素类型和业务规则。

## 会议与角色画像

个人版每个角色一份画像。一次会议只保留一版当前事实，每个角色最多缓存一份总结。先保存原文，抽取成功后才写事实。用 NULL 表示尚无可用底稿，用空数组表示已确认没有事实。

```sql
PRAGMA foreign_keys = ON;

CREATE TABLE user_memory_profiles (
  role TEXT PRIMARY KEY NOT NULL CHECK (role IN ('frontend','ui','backend')),
  focus_areas TEXT NOT NULL CHECK (json_type(focus_areas) = 'array'),
  excluded_topics TEXT NOT NULL CHECK (json_type(excluded_topics) = 'array'),
  response_bias TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
  updated_at INTEGER NOT NULL
);

CREATE TABLE meetings (
  id TEXT PRIMARY KEY NOT NULL,
  title TEXT NOT NULL,
  raw_minutes TEXT NOT NULL,
  facts TEXT CHECK (facts IS NULL OR json_type(facts) = 'array'),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE meeting_role_summaries (
  meeting_id TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
  role TEXT NOT NULL REFERENCES user_memory_profiles(role) ON DELETE CASCADE,
  meeting_revision INTEGER NOT NULL,
  profile_revision INTEGER NOT NULL,
  projection_version TEXT NOT NULL,
  summary TEXT NOT NULL CHECK (json_type(summary) = 'object'),
  generated_at INTEGER NOT NULL,
  PRIMARY KEY (meeting_id, role)
);
```

- **底稿**。每条事实包含唯一的 `id`、`text`、可回查原文的 `source` 和非空角色数组 `target_roles`。跨角色依赖标记全部相关角色。提取时使用中立视角，投影时先筛选角色，再应用画像排除项。总结的行动项和依赖都要引用本次筛选保留的事实 ID。
- **缓存命中**。按主键查找，同时比对会议版本、画像版本和投影版本。投影版本覆盖模型、提示词、Skill 与输出结构的变更。修改原文要清空底稿并增加会议版本，重新抽取成功也要增加版本。更改画像任一字段都递增画像版本。同一角色修改偏好后，旧总结立即失效。
- **并发写入**。对相同主键与版本的并发请求复用进行中的任务。等待模型时不持有事务。写回前在短写事务中重查版本，版本仍匹配才按主键 UPSERT。抽取底稿同样校验原文版本，避免迟到的结果覆盖新内容。

## 会话、消息与历史压缩

会话绑定一个角色，切换角色开启独立会话。会议页面可以直接切换投影视角，彼此不共享对话历史。

```sql
CREATE TABLE conversations (
  id TEXT PRIMARY KEY NOT NULL,
  role TEXT NOT NULL REFERENCES user_memory_profiles(role),
  title TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE messages (
  id TEXT PRIMARY KEY NOT NULL,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL CHECK (seq > 0),
  role TEXT NOT NULL CHECK (role IN ('user','assistant','tool')),
  body TEXT NOT NULL CHECK (json_type(body) = 'object'),
  created_at INTEGER NOT NULL,
  UNIQUE (conversation_id, seq)
);

CREATE TABLE context_snapshots (
  conversation_id TEXT NOT NULL,
  through_seq INTEGER NOT NULL,
  profile_revision INTEGER NOT NULL,
  slots TEXT NOT NULL CHECK (
    json_type(slots, '$.rules') IS 'array' AND
    json_type(slots, '$.facts') IS 'array' AND
    json_type(slots, '$.progress') IS 'array' AND
    json_type(slots, '$.todos') IS 'array'
  ),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (conversation_id, through_seq, profile_revision),
  FOREIGN KEY (conversation_id, through_seq)
    REFERENCES messages(conversation_id, seq) ON DELETE CASCADE
);
```

消息按会话内递增的 `seq` 追加，时间相同也能稳定排序。`body` 保留文本、工具调用与对应结果的关联标识。压缩只覆盖完整轮次，保留原始消息。快照四槽依次为已确认约束、事实与结论、进度、待办，均为字符串数组。加载当前画像版本下覆盖范围最大的快照，再读取 `seq > through_seq` 的消息，显式重挂最新角色锚点。画像变更后从原消息重建，压缩失败时沿用上次有效边界，禁止覆盖有效快照。

## Trace 与 Span 树

每轮交互对应一条 Trace，通过会话和发起本轮请求的用户消息序号定位。独立后台任务的这两个字段均为空。Trace 和根 Span 在同一事务创建，先插入父节点再插入子节点。创建后不允许变更父节点。任意完成、取消或失败路径都应关闭未结束节点和整条 Trace。

```sql
CREATE TABLE traces (
  trace_id TEXT PRIMARY KEY NOT NULL,
  conversation_id TEXT,
  user_seq INTEGER,
  status TEXT NOT NULL CHECK (status IN ('running','succeeded','failed','cancelled')),
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  CHECK ((conversation_id IS NULL) = (user_seq IS NULL)),
  FOREIGN KEY (conversation_id, user_seq)
    REFERENCES messages(conversation_id, seq) ON DELETE CASCADE,
  CHECK ((status = 'running') = (ended_at IS NULL)),
  CHECK (ended_at >= started_at)
);
CREATE INDEX traces_by_conversation ON traces(conversation_id, started_at DESC);

CREATE TABLE spans (
  span_id TEXT PRIMARY KEY NOT NULL,
  trace_id TEXT NOT NULL REFERENCES traces(trace_id) ON DELETE CASCADE,
  parent_span_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN (
    'AgentRun','PromptAssembly','SkillActivation','ToolCall','LLMGeneration'
  )),
  status TEXT NOT NULL CHECK (status IN ('running','succeeded','failed','cancelled')),
  payload TEXT NOT NULL CHECK (json_type(payload) = 'object'),
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  UNIQUE (trace_id, span_id),
  FOREIGN KEY (trace_id, parent_span_id) REFERENCES spans(trace_id, span_id),
  CHECK ((kind = 'AgentRun') = (parent_span_id IS NULL)),
  CHECK (parent_span_id <> span_id),
  CHECK ((status = 'running') = (ended_at IS NULL)),
  CHECK (ended_at >= started_at)
);
CREATE UNIQUE INDEX spans_one_root ON spans(trace_id) WHERE parent_span_id IS NULL;
CREATE INDEX spans_timeline ON spans(trace_id, started_at, span_id);

CREATE TRIGGER spans_parent_exists BEFORE INSERT ON spans
WHEN NEW.parent_span_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM spans WHERE trace_id = NEW.trace_id AND span_id = NEW.parent_span_id
)
BEGIN
  SELECT RAISE(ABORT, 'parent must already exist in this trace');
END;

CREATE TRIGGER spans_identity_fixed BEFORE UPDATE OF span_id, trace_id, parent_span_id, kind ON spans
WHEN NEW.span_id IS NOT OLD.span_id OR NEW.trace_id IS NOT OLD.trace_id
  OR NEW.parent_span_id IS NOT OLD.parent_span_id OR NEW.kind IS NOT OLD.kind
BEGIN
  SELECT RAISE(ABORT, 'span identity and parent are immutable');
END;
```

复合外键阻止跨 Trace 挂载，部分唯一索引限制每棵树最多一个根。触发器要求父节点先存在，禁止改挂父节点形成环。仓储只按顺序插入节点，结束时只更新状态、时间和载荷，禁用替换式写入。列表页只取元数据，展开节点再取 `payload`。按节点类型保存最终请求 JSON、激活内容、工具入参与结果、供应商公开输出和用量。TTFT、缓存命中与成本等未知指标保留为空，避免计为零。写库前统一脱敏，禁止保存鉴权头，展示前再次检查。清理整轮数据时按 Trace 级联删除。

## Eval 隔离

每次评估使用独立的临时 SQLite 库和测试画像。批次与用例结果写入 `eval/reports/` 下按运行 ID 区分的脱敏 JSON 报告，记录数据集版本、策略版本、用例 ID、断言、裁判结论、通过率、Token 和耗时。按相同数据集版本及用例 ID 比较两次结果。个人库不保存测试会话或测试账单。
