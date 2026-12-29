# 模块边界与模块化改造建议

> 状态：0.3.1 的路线文档（当前不改运行行为）。目标：所有插件（含 context）按「可积木组合、可拆下单用、接口像弹巢一样可替换」演进；每次拆分一个模块、配契约测试、单步可回滚，现有测试套件（12 suites / 70 tests / 69 pass / 1 skip，0 fail）作为回归基线。

## 当前 lib 模块边界（四层，20 个文件）

| 层 | 模块 | 职责 | 当前耦合点 |
|---|---|---|---|
| ① 无状态底座 | `refs.js` | 消息指纹/文本提取/blockId/hash | 仅 crypto |
| | `estimator.js` | token 估算（chars/1.6）、body 顶层开销、events/chars 估算 | 仅 refs |
| | `sanitize.js` | 脱敏、错误码、200 字截断 | 无 |
| | `prompts.js` | 摘要提示词模板 | 无 |
| | `protocol.js` | messages 提取（chat/completions、responses input）与写回 | 仅 refs |
| | `config.js` | 默认值、校验回退、派生钳制、dataRoot | 无 |
| ② 存储/状态 | `ledger.js` | SQLite 账本（sessions/messages/blocks/coverage/task_links/accounts/block_events/clean_runs、write-once 触发器、事务、对账辅助） | 依赖 refs+estimator；运行时单例透传、无接口契约 |
| | `cache.js` | 7 天缓存区写/查/恢复/purge、路径安全、原子写 | 依赖 refs；ledger 入参 |
| ③ 领域逻辑 | `compress.js` | 构造压缩输入、分块、事务落账、摘要预算/超时 | 依赖 refs+estimator；ledger/summarizer 显式入参（较干净） |
| | `outbound.js` | 出站重写：块摘要注入、最新 user 保底、指针、pending_restore、C1 refs 命中降级 | 依赖 refs+estimator；ledger 入参 |
| | `classifier.js` | 控制消息判定（role=user、≤4000 字、前 600 字行首命令）、任务归属/事件 | 依赖 refs；ledger 入参 |
| | `events.js` | 只读消费 task-events.jsonl（offset 存 accounts） | 依赖 refs；ledger 入参 |
| | `tasksource.js` | 双模式任务分辨：来源过滤、BuiltinTaskSource（特征/控制位/置信度）、MasterTaskSource（插槽/JSONL）、auto/master/builtin、冲突/fallback/degraded 审计、reclassify | 依赖 classifier/events/ledger/refs；globalObj 可注入 |
| | `cleaner.js` | 任务关闭清理、reopen 释放、sweepNontask、tickCleaner | 直接 import compress+cache+sanitize；同时承担生命周期、预算 sweep、缓存写入、节拍调度 |
| ④ 门/接入/编排 | `gate.js` | preflight：软阈值压缩、硬预算强压+归档、422 拒绝、settleRestore、脱敏 | 依赖 compress/outbound/estimator/protocol/refs/sanitize；预算判定与压缩调度混合 |
| | `summarizer.js` | 同会话模型摘要器（chat/responses/anthropic、SSE、2MB 上限、脱敏） | 依赖 prompts；协议分支内嵌；接口隐式 duck typing |
| | `intercept.js` | fetch 链拦截、双拦截检测、会话号派生、原文内存库 LRU、按请求串行调用 classifier→events→cleaner→gate→outbound→summarizer→reconcile | **最大耦合点**：直接 import 8 个模块并持有私有状态；协议分支、编排、内存缓存混合 |
| | `index.js` | 插件入口 apply：配置→开账本→装拦截→注册工具/API/命令；挂 `globalThis.__DSH_CONTEXT_PACK__` | 编排根；暴露全局钩子（隐式契约） |
| | `tools.js` / `api.js` / `gate-plugin.js` | context_* 工具；status/notify-changed/reconcile/HTTP/命令；宿主 compaction 门检查 | 直接 import compress/cache/cleaner；api 与 cleaner/cache 交叉 |

## 九个可替换「弹巢」接口（契约草案）

1. `LedgerBackend`：open/session/ingest/coverage/blocks/taskLinks/accounts/events/transaction/close。默认=`ledger.js`（SQLite），可换内存/只读快照/其他存储。
2. `Summarizer`：`summarize({texts, budgetTokens, sessionId, blockIndex, totalBlocks}) → string`（已是事实接口，补显式契约）；可插同会话模型 / 本地模型 / 规则截断 / 空压缩器（fail-closed）。
3. `TaskClassifier`：`classify(msg, state) → {taskId, event, attribution}`；`TaskEventSource`：消息解析 / 事件文件 / 外部 hook 三源可插拔。**0.3.1 已落地双模式 `TaskSource` 实现**：`apiVersion=1`，`classify({sessionId,messages,state,now}) → {decisions,events,statePatch,source,degraded}`，`ready()`；`BuiltinTaskSource`（自带规则）与 `MasterTaskSource`（in-process 插槽 `globalThis.__DSH_MASTER_TASK_SOURCE__` 优先、`taskEventsFile` JSONL 兼容），`resolveTaskSourceMode(cfg,{globalObj,ledger})` 支持 `auto|master|builtin`；后续可将 Builtin/Master 拆为独立实现包，接口保持不变。
4. `CleanerPolicy`：`onTaskClosed` / `onTaskReopened` / `onTaskCancelled` / `onRequestTick`；预算、上限、保留数、过期天数全部 config 注入，不读全局。
5. `OutboundTransformer`：`(sessionId, messages, ledger, opts) → outbound`，可叠链（摘要/指针/重载/第三方扩展），每步独立可测。
6. `ProtocolAdapter`：extractMessages / writeBack / deriveSessionId / parseSummaryResponse；统一 chat/completions、responses、anthropic messages 为 envelope。
7. `CacheStore`：put/get/search/restore/purge（当前 fs，可换加密/SQLite/对象存储）。
8. `EventBus/Audit`：事件写账本+日志+指标统一出口，sanitize 在总线口做一次。
9. `Runtime/Pipeline`：`intercept.js` 只做「请求→envelope→hooks 链（classify→events→clean→gate→outbound）→写回」编排；`index.js` 变 composition root（读配置、组装默认实现、注册 hooks）。

## 拆分优先级（每步行为不变）

- **P0（低风险，纯抽接口）**：① `ProtocolAdapter` 独立接口；② intercept 内的会话号算法与原文内存库抽成 `SessionContext`；③ 统一 `EventBus` 与脱敏出口；④ config 依赖注入替代全局单例；⑤ `__DSH_CONTEXT_PACK__` 挂版本化槽位对象。
- **P1（中等）**：⑥ `gate` 拆为 PolicyGate + Compressor；⑦ `cleaner` 拆为 TaskLifecycle + SweepPolicy + CacheWriter；⑧ `outbound` 拆为 transformer 链；⑨ `Summarizer` 提供方适配（同会话 chat/responses/anthropic、本地）。
- **P2（架构级）**：⑩ `LedgerBackend` 接口 + SQLite 默认实现；⑪ 插件入口变 composition root + hooks 注册表（带接口版本号与契约测试）；⑫ 包结构拆多入口/子包（core、sqlite、fetch、tools）或包内 plugin manifests 供积木式组合。

## 兼容约束

保留现行目录与默认导出；协议常量（错误码 `dsh-context-pack-reject`、`x-dsh-context-pack` 头、`globalThis.__DSH_CONTEXT_PACK__`、`dsh-context-pack:stop-fold`、数据根 `context-pack/context-pack.db`、出站前缀 `[context-pack · …]`）先不动，由适配层吸收；每次拆分一个模块、配契约测试、单步可回滚。
