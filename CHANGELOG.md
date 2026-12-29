# 变更记录（CHANGELOG）

## 0.3.1（2026-12-29）

聚焦「压缩块隔离」与可验证性，功能逻辑向后兼容（数据根/协议常量不变）：

- Fixed：任务关闭/取消时清理全部已存在的 active 任务预切块（写缓存成功才置 `cleaned`、失败保持 active 并可由 sweep 恢复），修复 D-G2-01（`test/t019.test.mjs`）。
- 新增 `test/isolation.test.mjs`（A–F 矩阵 6 项）：任务关闭清理只动目标 taskId、非任务 sweep 不侵占 task 块、跨任务隔离、出站注入隔离、跨会话隔离、classifier/events 归属不串。
- 修复 4 处隔离缺陷（均有回归覆盖）：
  - `outbound.js`：空 `blockIds` 的任务指针不再注入（需 ref 命中，避免无来源指针）；
  - `outbound.js`：`pending_restore` 缺/空 `refs` 时 fail-closed（不注入、不消费）；
  - `gate.js`：硬门归档只归档 `nontask` 块，不误归档 active task 块；
  - `classifier.js`：重放已归属消息不把 `currentTask` 拨回，task_closed 后重算 currentTask。
- 新增 `test/qa-mixed.mjs`（隔离环境混合任务块+非任务块端到端 QA，mock 摘要器/上游，不调用真实 API）与 `npm run test:qa:mixed`。
- 文档：README 补充隔离测试运行方式与版本变更入口；G2 报告附「模块边界与模块化改造建议」。
- 测试数字（本版验证）：全量 `npm test` 12 suites / 70 tests / 69 pass / 1 skip / 0 fail（exit 0；skip 为 t010 快照用例无外部快照时的设计跳过；含 `t017.test.mjs` 8/8、`t019.test.mjs` 4/4）；`isolation.test.mjs` 6/6；隔离环境混合场景 `qa-mixed.mjs` 13/13 checks；双模式 taskSource `qa-t017.mjs` 23/23 checks（pass=true，mock 摘要器/上游）。
- 双模式任务分辨 `taskSource`（`auto`/`master`/`builtin`，默认 `auto`）：master 权威（`globalThis.__DSH_MASTER_TASK_SOURCE__` apiVersion=1 插槽优先，`taskEventsFile` JSONL offset 去重兼容），standalone 用自带规则（BuiltinTaskSource 来源/结构/语义/行为/上下文/否决特征 + 置信度）；auto 无 master 降级 builtin 并记 `task_source_fallback`，master 严格模式无 master 记 `task_source_degraded` 且 fail-closed（不归任务、不清理）；冲突 master 赢并记 `task_source_conflict`（builtin 仅 hint 审计）。
- 来源过滤（system/developer、`system-reminder`、`[memsearch]`、前情提醒、时间提醒、巡检、压缩摘要等不参与任务判定）；生命周期事件只允许 T0 master 或 T1 控制位/任务书/`master_report` 工具触发；新增 `task_cancelled`（取消命令）清理 + 缓存 + 指针「已取消并清理」；短确认（好/可以/行/OK）仅在 open 任务且上轮 agent 就绪/等待验收时算 `task_closed`。
- 压缩按 class key `task:<id>` / `nontask` / `unassigned` 分块不混装（`blocks.class_key` 增列，旧库自动迁移并备份 `context-pack.db.bak-t017-*`；`task_links` 状态加 `cancelled` 自动重建迁移）。
- 审计 `task_audit`（source/ruleIds/score/reasons）落账本事件；`/context task-source`、`/context reclassify`、`POST /dsh-context-jz/reclassify`（`pending`/立即带 messages 重分类）支持查看与重分类；`status` 增加 `taskSource{configured,source,degraded,fallback,...}` 与块 `classKey`。
- 新增 `test/t017.test.mjs`（8 tests）与 `test/qa-t017.mjs`（隔离环境三模式端到端 23 checks）。
- standalone / 组合与接口插槽：本包可单独作为「仅 context 压缩」插件使用（standalone），也可与其他 jz 插件积木式组合；`lib/` 按无状态底座（refs/estimator/sanitize/prompts/protocol/config）→ 存储（ledger/cache）→ 领域（compress/outbound/classifier/events/cleaner）→ 门与接入（gate/summarizer/intercept/index/tools/api/gate-plugin）分层，预留 9 个可替换弹巢插槽（LedgerBackend/Summarizer/TaskClassifier+TaskEventSource/CleanerPolicy/OutboundTransformer/ProtocolAdapter/CacheStore/EventBus/Runtime-Pipeline），接口契约草案与 P0–P2 拆分优先级见 `docs/MODULARITY.md`（当前版本为文档建议，不改运行行为）。

## 0.3.0（2026-12-28）

- 更名发布包 `dsh-context-pack` → `dsh-context-jz`（package.json name、cordis.patch.yml 插件行、日志/路由前缀）。
- 补充公开发布材料：README（功能/安装/配置/回滚/已知限制/中文防御性说明）、LICENSE（MIT）、`.gitignore`、敏感信息扫描报告。
- 兼容保留：数据根 `context-pack/`、账本 `context-pack.db`、`globalThis.__DSH_CONTEXT_PACK__`、错误码 `dsh-context-pack-reject`、出站前缀 `[context-pack · …]`、selective-trim 集成标记 `dsh-context-pack:stop-fold`。
- QA 脚本去除本机绝对路径依赖，可指向任意隔离 `DSH_HOME`。
