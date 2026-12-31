# 变更记录（CHANGELOG）

## 0.3.1（2026-12-29）

- **T028 occurrence 身份**：拦截器只读本地会话日志（`sessionsRoot`，默认 `<DSH_HOME>/sessions`），把可映射消息的 `event.seq` 附加为 `occ:<seq>:<contentSha256>` ref；同内容不同位置不再碰撞，旧内容哈希块/日志缺失安全回落；不引入关键词/向量。回归：`test/t028-occurrence.test.mjs`（5 tests）。
聚焦「压缩块隔离」与可验证性，功能逻辑向后兼容（数据根/协议常量不变）：

- 修复上下文压缩共享 ref 跨块重复导致 `coverage-conflict` / 请求卡死（T027，版本保持 0.3.1）：
  - 触发：同一内容消息共享同一 ref（如大量重复 `tool_result`/`tool_use`），且该 ref 同时属于多个工具配对原子组。`lib/compress.js` 的 `splitChunks` 原先用 `refs.filter((x) => g.has(x))` 时未排除已分配 ref，导致同一 ref 进入多个压缩块；落账时撞 `coverage UNIQUE`，事务回滚后 `gate.js` 按 fail-closed 返回本地 500，宿主当作上游错误重试，单轮卡约 4 分钟（报告见 2026-12-30）。
  - 修复：`members` 改为 `refs.filter((x) => g.has(x) && !assigned.has(x))`，确保每个 ref 只进入一个块；新增 `test/t027-overlap-ref.test.mjs`（共享 ref 原子组下 `splitChunks` 无重复、`compressRange` 多块落账不冲突），并接入 `npm test`；重生成 `SHA256SUMS.txt`。
- 加固 profile 脚本 Windows 入口判定（L1230-1，版本保持 0.3.1）：新增 `scripts/lib/is-main.mjs`（`isMainEntry`：`realpathSync.native` 失败回退 `realpathSync`、Windows 盘符大小写与斜杠分隔符规范化、解析失败回退原始路径比较、import 无副作用）；`scripts/install-profile.mjs`、`scripts/repair-profile.mjs` 与 `scripts/make-checksums.mjs` 改用该 helper，修复 Windows Node 24 直接运行脚本时 `isMain` 未命中导致无输出；`test/scripts.test.mjs` 增 3 tests（绝对/相对/中文空格路径、Windows 大小写模拟、符号链接/junction 解析）。
- 修复真实宿主（DSH 0.4.0-rc.1）中 4 个 `context_*` 工具零注册（T025，D-T024-1，版本保持 0.3.1）：
  - `lib/index.js` 主入口由 `inject = []` 改为 Cordis 语法 `export const inject = ['tools']`，`ctx.tools` 在真实宿主可用，4 个工具正常注册。
  - `lib/api.js`：`/context` 命令与 HTTP 接口改为经 `ctx.inject(['commands'|'webServer'], cb)` 可选子插件注册（服务缺失不阻塞主插件），保留 `ctx.get` 与简化 mock 回退。
  - `lib/gate-plugin.js`：常开 gate 保持 `inject = []`，改用 `ctx.get('loader')` 无注入读取宿主压缩配置，避免未注入直接读 `ctx.loader` 抛错。
  - 新增 `test/t025.test.mjs`（5 tests，严格 Cordis-like ctx 模拟）；`npm test` 接入后全量 16 suites / 103 tests / 102 pass / 1 skip / 0 fail。
- 适配 dsh-master 权威任务源（T026，版本保持 0.3.1）：master 侧新增 `MasterTaskProvider`（只读 SQLite，`__DSH_MASTER_TASK_SOURCE__` apiVersion=1 插槽 + 可选 `task-events.jsonl` 同步出口），按消息键与权威 events 表输出 `task_started/task_report/task_closed/task_reopened/task_cancelled` 与权威任务/非任务归属，任务块 `task:<id>` 与 `nontask` 块隔离；新增 `test/t026.test.mjs`（5 tests）、dsh-master `test/master-task-provider.test.mjs`（7 tests）与隔离 QA `test/qa-t026.mjs`（20 checks）。
  - G2 加固（`taskSource=master` 严格/auto 双模式、混合隔离与缓存全链路实测）：守卫消息（前情推送/记忆提醒/系统消息）判定先于正文「派活：」格式兜底，避免被引用文本误归任务；`state.skipRefs` 同时兼容 `Set` 与数组（避免已归属消息的事件去重吞掉权威 events 表的 `task_closed`）；坏 SQLite DB 读取前置探测并安全降级（`slot-not-ready`）；`classify` 抛错/失败时严格 master 落账 `degraded=true` 与原因；`api.js` 的 `computeStatus/handleCommand` 支持可选 `globalObj` 以匹配自定义槽位（默认 `globalThis`）。

- 修复 Responses 协议夹带与工具调用配对拆散（T023，版本保持 0.3.1）：
  - D1（Responses 出站夹带）：`lib/protocol.js` 的 `writeBackMessages` responses-input 分支（字符串/数组/未改写/改写四类）统一剥离 `intercept` 预检临时注入的顶层 `messages` 与内部标记（`__origItem`/`__rawItem`/`__inputString`），不再把内部字段发给上游；chat/anthropic 无回归。
  - D2（工具配对原子性）：新增 `lib/pairing.js`（chat `tool_calls`/`role:tool`、anthropic `tool_use`/`tool_result`、responses `function_call`/`function_call_output` 等；`analyzePairing` 校验孤儿/重复/失配 id，`analyzeToolGroups`/`selectAtomicRefs` 按调用配对成原子组）。`lib/compress.js` 分块、`lib/gate.js` 软压尾部保留/硬压/归档、`lib/tools.js` 手动压缩、`lib/cleaner.js` 任务清理均按原子组处理，绝不拆散配对；`lib/outbound.js` 出站前校验配对并在原子组上做「任一成员需原文则整组原文」闭包（旧账本拆散配对自动恢复，不 422 原本合法请求），仅输入请求本身非法配对才由 `lib/gate.js` 本地 fail-closed 返回 422 `tool-pairing`（报告只含类别与位置，不含调用 id/正文）。`lib/cleaner.js` 任务关闭/取消清理接收 `protectedRefs`（当前请求最新 user 及其工具配对原子组），跳过这些 ref 且不清理/不写缓存覆盖它们的既有 active 块；`lib/intercept.js` 调用清理时传入该保护集。覆盖 chat / anthropic / responses 三种协议、硬压把 `tool_result` 作为最新 user、旧账本拆散配对恢复与任务清理保护场景。
  - D3（无消费者配置键）：从 `config.json`/`lib/config.js` 移除 `estimatorDivisor`、`taskCloseDelayMs`、`archiveRetentionDays`（此前无运行时消费者，是假开关）；旧配置中若仍出现会忽略并给出告警。
  - D4（发布校验和）：新增 `scripts/make-checksums.mjs`（`--out`/`--verify`）与仓库根 `SHA256SUMS.txt`（覆盖 npm `files` + package.json/README/LICENSE/CHANGELOG，35 个文件），`package.json` 增 `checksums`/`checksums:verify` 脚本并把 `SHA256SUMS.txt` 加入 `files`。
  - D5（告警落空）：`lib/index.js` 真正输出 `loadConfig` 的 `_warnings`（宿主 `logger.warn`）与账本打开失败（`logger.error`，含 `failed to open ledger` 与 `ledger-open-failed`），不再检查永不存在的 `cfg.warnings`。
  - 新增 `test/t023.test.mjs`（15 tests）；`npm test` 接入后全量 15 suites / 98 tests / 97 pass / 1 skip（t010 设计跳过）/ 0 fail。

- DSH 0.4.0-rc.1 兼容修复（T022，版本保持 0.3.1）：
  - 重载/卸载生命周期：`intercept.js` 新增 disposed 标记，dispose 后旧 fetch wrapper 入口即透明直通其 pristine 上游（不再触碰已关闭 SQLite 账本，消除 `database is not open`）；在途请求按引用计数保护，`index.js` 的 dispose 延迟到 `whenIdle()` 后再 `ledger.close()`；`uninstall()` 幂等且旧层重新露到顶层时仍可恢复；返回 `whenIdle()` / `inFlightCount()` / `isDisposed()`。覆盖外层包装、重装顶替、嵌套、并发多会话 in-flight 与 apply/dispose 端到端。
  - 工具注册：`tools.js` 四个工具补 DSH 0.4 必需的 `output: { schema, render }`（compress/restore 为 object schema，search/cache_search 为 object|array oneOf schema，render 返回 JSON text block）；注册异常改为脱敏 `warn`（工具名 + `sanitizeErrorMessage`），不再静默吞掉。
  - 新增 `test/t022.test.mjs`（8 tests）；`npm test` 接入后全量 14 suites / 83 tests / 82 pass / 1 skip / 0 fail。
  - README 增「DSH 0.4.0-rc.1 兼容与重载安全」段与 `t022.test.mjs` 说明；重申不要用 PowerShell 5 `Set-Content` 改 profile `package.json`（用 `scripts/install-profile.mjs`）。
- 新增 profile 安全安装与去 BOM 修复工具（T021）：
  - `scripts/lib/profile-json.mjs`：UTF-8 BOM 检测/剥离、严格 JSON 校验、备份不覆盖已有备份（`package.json.bak-<时间戳>`，冲突追加 `-2`）、始终 UTF-8 无 BOM 原子写回、解析失败零写入、profile 目录发现与清单结构校验。
  - `scripts/install-profile.mjs`：`--profile-dir` 或 `--dsh-home --profile`（默认 `desktop`）；以无 BOM 方式幂等加入 `dependencies["dsh-context-jz"]`（默认读包内 version，可用 `--spec` 覆盖，已存在则保留）与 `dsh.profile.bundles`（去重）；`--package-dir <path>` 安全复制插件文件到 `<profile>/node_modules/dsh-context-jz`（排除 `.git`/`node_modules`/`.db`/`.log`/`.tgz`/SQLite 附属文件）；写前备份并一并修复原文件 BOM；支持 `--dry-run`、`--json`。
  - `scripts/repair-profile.mjs`：扫描 `--dsh-home` 下 `profiles/*/package.json` 或 `--profile-dir` 指定的多个 profile 根 `package.json`（排除 `node_modules`）；发现 BOM 先备份再去 BOM，坏 JSON 只报告不改，支持 `--dry-run`、`--json`，输出每个文件状态与备份路径。
  - `package.json` 新增 `profile:install` / `profile:repair` 脚本；`npm test` 接入 `test/scripts.test.mjs`（5 tests）。
  - 打包修正：`package.json` 的 `files` 补 `scripts`（安装/去 BOM 修复脚本随包分发）。
  - README 安装节改为推荐安全安装脚本/官方命令 + 警告不要用 PowerShell 5 `Set-Content -Encoding UTF8` 或记事本「UTF-8 带 BOM」保存 JSON；新增「启动报 `Unexpected token '﻿'` 怎么办」排查段（`node scripts/repair-profile.mjs`）。
- Fixed：任务关闭/取消时清理全部已存在的 active 任务预切块（写缓存成功才置 `cleaned`、失败保持 active 并可由 sweep 恢复），修复 D-G2-01（`test/t019.test.mjs`）。
- 新增 `test/isolation.test.mjs`（A–F 矩阵 6 项）：任务关闭清理只动目标 taskId、非任务 sweep 不侵占 task 块、跨任务隔离、出站注入隔离、跨会话隔离、classifier/events 归属不串。
- 修复 4 处隔离缺陷（均有回归覆盖）：
  - `outbound.js`：空 `blockIds` 的任务指针不再注入（需 ref 命中，避免无来源指针）；
  - `outbound.js`：`pending_restore` 缺/空 `refs` 时 fail-closed（不注入、不消费）；
  - `gate.js`：硬门归档只归档 `nontask` 块，不误归档 active task 块；
  - `classifier.js`：重放已归属消息不把 `currentTask` 拨回，task_closed 后重算 currentTask。
- 新增 `test/qa-mixed.mjs`（隔离环境混合任务块+非任务块端到端 QA，mock 摘要器/上游，不调用真实 API）与 `npm run test:qa:mixed`。
- 文档：README 补充隔离测试运行方式与版本变更入口；G2 报告附「模块边界与模块化改造建议」。
- 测试数字（本版验证）：全量 `npm test` 13 suites / 75 tests / 74 pass / 1 skip / 0 fail（exit 0；skip 为 t010 快照用例无外部快照时的设计跳过；含 `t017.test.mjs` 8/8、`t019.test.mjs` 4/4、`scripts.test.mjs` 5/5）；`isolation.test.mjs` 6/6；隔离环境混合场景 `qa-mixed.mjs` 13/13 checks；双模式 taskSource `qa-t017.mjs` 23/23 checks（pass=true，mock 摘要器/上游）。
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
