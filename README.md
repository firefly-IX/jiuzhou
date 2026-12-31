# dsh-context-jz

DeepSeek Harness（DSH）的独立上下文压缩插件（仅 context）：用自持 SQLite 账本把长会话的旧消息压缩成**写一次**摘要块，带软阈值压缩、硬预算本地拒绝（fail-closed）、任务归属/清理、7 天缓存区与一次性重载、同会话模型摘要器、工具/API 与状态查询。

零第三方依赖（Node 内置 `node:sqlite` / `fetch`）。默认值按实测调优（见下表）。

## 功能

- 写一次摘要块（`blocks` 不可更新）+ 覆盖表（`coverage` 防重复压缩/禁套娃）
- 出站重写：摘要注入一次、最新 user 原文始终逐字保留、stale/reopened 原文回填、任务清理指针、缓存一次性重载
- 预算闸门：超过软阈值 `T_soft` 压缩旧消息；超过硬预算 `B` 强制压缩+归档，仍超则本地 422 拒绝（不向上游发超窗请求）
- 摘要器：复用当前会话的 url / model / headers（chat/completions、responses、anthropic messages 响应格式，含 SSE 解析与 2MB 上限）；可注入 `config.summarizer`
- 任务归属与清理：仅识别 `role=user`、短控制消息、行首命令（`派活：` / `验收：` / `任务到此结束` 等）；关闭时压任务块并写缓存、重开时回填原文
- 非任务定时清扫：超 20 活跃块 / 30 天 / 预算时归档；最近 2 块与尾部受保护
- 7 天缓存区：清理/归档前写 cache JSON；到期删内容、只留元数据；搜索/重载/清理
- 工具与 API：`context_compress` / `context_search` / `context_cache_search` / `context_cache_restore`、状态/对账 HTTP 路由、`/context` 命令
- 错误脱敏：日志、响应与事件中的 token/key/Authorization/URL query 等敏感片段统一掩码

## 安装（DSH 插件）

推荐用本仓库自带的安全安装脚本（始终写 UTF-8 **无 BOM**、幂等、写前备份、可预演），或 DSH 官方 plugin 命令；**不要**手工用 PowerShell 5 `Set-Content -Encoding UTF8` / `Out-File` 或记事本「UTF-8 带 BOM」保存 profile 的 `package.json`（BOM 会让宿主 `JSON.parse` 抛 `Unexpected token '﻿'`，DSH 启动崩溃）：

```powershell
# 预演（不写）：把 dsh-context-jz 加入指定 profile 的 dependencies 与 dsh.profile.bundles
node scripts/install-profile.mjs --profile-dir <profileDir> --dry-run

# 实装并同时把插件文件复制到 <profile>/node_modules/dsh-context-jz（排除 .git/.db/日志/node_modules）
node scripts/install-profile.mjs --profile-dir <profileDir> --package-dir .

# 或按 DSH_HOME + profile 名（默认 desktop）：
node scripts/install-profile.mjs --dsh-home <dshHome> --profile desktop --package-dir .
```

脚本入口判定由 `scripts/lib/is-main.mjs` 负责（Windows 下相对路径、盘符大小写、中文/空格路径与符号链接/junction 均能命中真实入口；`install-profile.mjs`、`repair-profile.mjs`、`make-checksums.mjs` 共用）。若在 Windows Node 24 下运行这些脚本无输出，请确认使用当前版本而非旧的 `import.meta.url === pathToFileURL(resolve(argv[1])).href` 判定。

等价的手动步骤（脚本会做的事）：

1. 将本包放入（或 `npm pack` 后安装到）使用的 DSH profile 下的 `node_modules/dsh-context-jz`，并在 profile 的 `package.json` 中把 `dsh-context-jz` 加入 `dependencies` 与 `dsh.profile.bundles`（JSON 必须 UTF-8 无 BOM）。
2. 本包通过 `package.json` 的 `dsh.bundle.patch` 指向 `cordis.patch.yml`，装载层会注入两条插件行：
   - `context-jz` → `dsh-context-jz`（主插件）
   - `context-jz-gate` → `dsh-context-jz/gate`（`disabled:false` 常开守卫，仅校验日志）
3. `cordis.patch.yml` 同时把宿主压缩行 `compaction-basic` 设为 `auto: false`、`command-compact` 设为 `disabled: true`。
4. **先在隔离 profile 验证**（独立的 `DSH_HOME` / profile 目录与 mock 上游），确认后再考虑用于常用 profile；使用前备份会话与 profile。
5. 写前脚本会自动备份 `package.json.bak-<时间戳>`（不覆盖已有备份）；若原文件已带 BOM，安装时会一并去掉。

> 若原先使用其他上下文压缩插件（如 billion-context），需关闭/停用其压缩相关行与 `billion-context` bundle，避免双重拦截（本插件检测到外来 fetch 包装会拒绝安装，报 `dual-intercept`）。

### DSH 0.4.0-rc.1 兼容与重载安全

- **工具注册**：`context_compress` / `context_search` / `context_cache_search` / `context_cache_restore` 均声明 DSH 0.4 必需的 `output: { schema, render }`；注册失败不再静默吞掉，会记录脱敏的 `warn` 日志（含工具名与脱敏错误）。
- **宿主服务注入（T025）**：主入口按 Cordis 语法声明 `export const inject = ['tools']`，真实宿主里 `ctx.tools` 才可用、4 个 `context_*` 工具才会注册（此前 `inject = []` 导致真实宿主 0 注册）；`/context` 命令与 HTTP 接口通过 `ctx.inject(['commands'|'webServer'], cb)` 可选注入，服务缺失时不阻塞主插件；常开 gate 用 `ctx.get('loader')` 无注入读取宿主压缩配置，避免未注入直接读 `ctx.loader` 抛错。回归见 `test/t025.test.mjs`。
- **重载/卸载生命周期**：插件 dispose 后旧 fetch wrapper 永久透明直通其 pristine 上游，不再访问已关闭的 SQLite 账本（不会出现 `database is not open` 重试 5 次失败）；在途请求用引用计数保护，账本延迟到在途请求全部完成后再 `close()`。重装（新实例顶掉旧实例）、外层存在其他 fetch 包装、嵌套与并发场景均有回归测试（`test/t022.test.mjs`）。
- 若宿主/其他插件在全局 `fetch` 上还有未标记的外来包装，本插件仍按双拦截保护拒绝安装（`dual-intercept`）；请先停用其他 fetch 拦截插件或重启 DSH 后再装载。

### 与 dsh-master 适配（T026）

- master 侧权威 provider 在 `tools/repos/dsh-master/lib/master-task-provider.js`（`MasterTaskProvider`，只读 master SQLite，`apiVersion=1`，安装到 `globalThis.__DSH_MASTER_TASK_SOURCE__`；可选 `syncEventsToFile()` 写 `task-events.jsonl` 兼容出口），不改 dsh-master 安装包原件。
- provider 按 dsh-master 消息键（`dispatch:`/`review:`/`report:`/`user-完成`/`user-取消`）与权威 `events` 表映射 5 类生命周期事件（task_started/task_report/task_closed/task_reopened/task_cancelled），给出权威任务/非任务归属；守卫消息与无活跃任务的会话为 nontask，冲突时 master 赢（`task_source_conflict` 审计）。
- 任务块（`task:<id>`）与非任务块（`nontask`）按 class key 隔离不混装。回归：`test/t026.test.mjs`（5 tests，与 provider 真实实现联测）、`tools/repos/dsh-master/test/master-task-provider.test.mjs`（7 tests）与隔离 QA `test/qa-t026.mjs`（20 checks：真实临时 SQLite + 插槽 + 五种生命周期事件 + 混合隔离/缓存/坏 DB/坏 slot/JSONL/冲突/降级全链路；需设置隔离 `DSH_HOME` 与 `DSH_PROFILE_DIR`）。

### 协议兼容与工具调用配对（Responses / Chat / Anthropic）

- **Responses 出站不夹带**：`responses-input` 协议写回 `input` 时不会把内部预检用的顶层 `messages` 或 `__origItem`/`__rawItem`/`__inputString` 等内部字段传给上游（字符串/数组/无改写/有改写四类均已覆盖）。
- **工具调用配对原子性**：chat `tool_calls` + `role:tool`、anthropic `tool_use` + `tool_result`、responses `function_call` + `function_call_output` 等工具调用与结果作为一个原子组：压缩分块、软阈值尾部保留（4 条）、硬压、归档、任务清理、手动 `context_compress` 和出站摘要注入都不会把一组拆到两个块/一个覆盖一个原文；如果账本已出现非法配对，出站前本地 fail-closed（HTTP 422 `tool-pairing`），不会发给上游。
- **发布校验和**：`SHA256SUMS.txt` 列出发布文件 SHA256；可用 `npm run checksums` 重新生成、`npm run checksums:verify` 校验。

### 会话日志 occurrence 身份（T028，解决同内容消息碰撞）

- 账本的消息 ref 现在优先采用「会话日志事件序号 + 内容哈希」：本地 `session.v4.jsonl.zstd`（按 `sessionsRoot` 查找 `<sessionsRoot>/<workspace>/<sessionId>/session.v4.jsonl.zstd`，缺省 `<DSH_HOME>/sessions`）里每个可映射消息事件的 `event.seq` 附加到请求消息上，ref 形如 `occ:<event.seq>:<contentSha256>`。
- 两条内容完全相同、但位于不同历史位置的消息因此拥有不同 ref，不会再在原子组/coverage/ledger 里被合并或互相覆盖；压缩块内仍可一起压入并分别覆盖。
- 内容哈希仍保留为 `contentRefOf(msg)`，作为校验与回落：会话日志缺失、损坏或某条消息是合成/重写消息无法对齐时，不附加 occurrence，ref 回落为原来的 64 位内容哈希；旧版本按内容哈希创建的块也能通过内容哈希回退继续覆盖。
- 日志映射按请求尾部反向贪心对齐（支持历史被截断/前缀压缩后的请求），只读本地日志、不修改 DSH 会话文件；不引入关键词或向量索引。

### 排查：启动报 `Unexpected token '﻿'`（UTF-8 BOM）

profile 根 `package.json` 开头带了 UTF-8 BOM 时，宿主 `readProfileManifest` 直接 `JSON.parse` 会抛 `SyntaxError: Unexpected token '﻿'`，表现为 DSH 启动崩溃。用修复脚本扫描并自动备份、去 BOM（坏 JSON 只报告不改）：

```powershell
# 预演（不写）
node scripts/repair-profile.mjs --dsh-home <dshHome> --dry-run

# 修复 <dshHome>/profiles/*/package.json（或加 --profile-dir <dir> 指定一个或多个 profile）
node scripts/repair-profile.mjs --dsh-home <dshHome>

# 只处理指定 profile
node scripts/repair-profile.mjs --profile-dir <profileDir>
```

脚本只处理 profile 根 `package.json`（不扫 `node_modules`），修复前备份为 `package.json.bak-<时间戳>`，输出每个文件是「已修复 / 坏 JSON（未改）/ 正常 / 缺失」及备份路径。修复后重启 DSH。

## 配置

默认值在 `config.json`，可由插件行 `config` 覆盖（浅合并；`nontask` 按键合并）。非法类型/值会回退默认并记录警告；派生值（预留/硬预算/软阈值）有钳制。

| 键 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | `false` 时不安装拦截 |
| `windowTokens` | `1048576` | 模型窗口 W |
| `outputReserveTokens` | `262144` | 输出预留 R（默认 W/4） |
| `hardBudgetTokens` | `786432` | 硬预算 B（默认 W−R） |
| `softThresholdTokens` | `726432` | 软阈值 T_soft（默认 B−maxBlockTokens） |
| `maxBlockTokens` | `60000` | 单块原文 token 上限 |
| `summaryBudgetRatio` | `0.2` | 摘要预算比例 |
| `maxSummaryTokens` | `12000` | 摘要上限 |
| `summaryTimeoutMs` | `60000` | 摘要器超时 |
| `nontask.budgetTokens` | `78643` | 非任务摘要预算 |
| `nontask.maxActiveBlocks` | `20` | 非任务活跃块上限 |
| `nontask.keepDays` | `30` | 非任务保留天数 |
| `nontask.keepRecentBlocks` | `2` | 最近保留块数 |
| `tickMs` / `tickTurns` | `86400000` / `200` | 清扫节拍（请求驱动） |
| `cacheRetentionDays` | `7` | 缓存区保留天数 |
| `taskSource` | `auto` | 任务分辨模式：`auto`（有 master 用 master，否则自带规则并记 fallback）/ `master`（严格，无 master 时 degraded 不清理）/ `builtin`（仅自带规则） |
| `dataRoot` | `<DSH_HOME>/context-pack` | 账本/缓存根目录 |
| `sessionsRoot` | `<DSH_HOME>/sessions` | 本地 DSH 会话日志根目录（T028 occurrence 身份映射，只读） |

估算口径：`ceil(字符数 / 1.6) + 4`（与 selective-trim 统一）。`config.summarizer` 为函数时用于摘要（测试/自定义注入）；显式 `summarizer: undefined` 关闭自动摘要（压缩不可用 → fail-closed）。

> 已移除的无消费者键：`estimatorDivisor`、`taskCloseDelayMs`、`archiveRetentionDays`（旧配置若保留会被忽略并给出日志警告）。

任务分辨（`taskSource`）：来源过滤先排除 `system-reminder`、`[memsearch]`、`[dsh-master 前情]`、时间提醒、巡检消息、压缩摘要等非用户正文。生命周期事件（`task_started`/`task_report`/`task_closed`/`task_reopened`/`task_cancelled`）只允许 T0 master 或 T1 控制位/任务书/`master_report` 工具触发；短确认（`好`/`可以`/`行`/`OK`）仅当存在 open 任务且上轮 agent 就绪/等待验收时才算 `task_closed`。`auto`：`globalThis.__DSH_MASTER_TASK_SOURCE__`（`apiVersion=1`，含 `ready()` 与 `classify({sessionId,messages,state,now})`）或 `taskEventsFile`（`task-events.jsonl`，offset 去重）可用时 master 权威，否则降级 builtin 并记 `task_source_fallback`；`master`：严格模式，无 master 时 `degraded`（不归任务、不清理、fail-closed）；`builtin`：仅自带规则（来源/结构/语义/行为/上下文/否决特征与置信度，仅作 hint 审计）。冲突时 master 赢、builtin 仅记 `task_source_conflict`。审计（`source`/`ruleIds`/`score`/`reasons`）落账本事件 `task_audit`；压缩按 `task:<id>` / `nontask` / `unassigned` 分块不混装；`/context task-source`、`/context reclassify` 与 `POST /dsh-context-jz/reclassify` 可查状态、重分类。

## 数据与隐私

- 账本（`context-pack.db`）只存消息 ref/角色/归属、块摘要、覆盖、事件与任务链接，**不存原文正文**。
- 拦截器为 T028 只读本地会话日志（`sessionsRoot`）以取得消息事件序号；日志缺失/损坏时安全回落内容哈希，不写改会话文件。
- 缓存区（`cache/`）存已清理/归档块的摘要与元数据，默认保留 7 天，到期删除内容只留元数据。
- 不主动联网、无遥测；摘要调用复用当前会话模型与配置，由用户自己的 provider 处理。
- API key/Authorization 等凭据不写入账本、缓存、日志或错误响应；错误出口经 `lib/sanitize.js` 脱敏。
- 拦截器只改写发往模型的请求出站上下文（摘要注入/指针/重载），不修改 DSH 会话文件。

## 回滚 / 卸载

1. **临时停用**：把 `context-jz` 行的 `config.enabled` 设为 `false`（保留账本）；或直接移除 `cordis.patch.yml` 引入的两条行（宿主压缩行会被恢复为默认——如你曾用其他压缩解析器，请按原配置恢复）。
2. **完全卸载**：从 profile 的 `package.json` 依赖与 bundles 中移除 `dsh-context-jz`，删除 `node_modules/dsh-context-jz`，恢复原压缩插件行（如 `billion-context` 行）与 `compaction-basic` / `command-compact` 配置。
3. 账本与缓存位于 `<DSH_HOME>/context-pack/`；确认不再需要后可手动删除该目录（会丢失所有压缩块与缓存，但会话文件本身不受影响）。
4. 回滚后若出现异常，可在隔离 profile 复现并核对是否有其他插件的 fetch 包装（`dual-intercept` 检测）。

## 组合使用与模块化（路线）

- **standalone**：本包只做 context 压缩（拦截出站 + 账本/摘要/任务清理/缓存 + 工具/API），可单独安装，不依赖其他 jz 插件。
- **可组合**：与其他 jz 插件按 profile 行/包独立装载、积木式组合；数据根与协议常量保持兼容（见上）。
- **接口插槽**：`lib/` 分四层（无状态底座 / 存储 / 领域 / 门与接入），预留 9 个可替换插槽（LedgerBackend、Summarizer、TaskClassifier+TaskEventSource、CleanerPolicy、OutboundTransformer、ProtocolAdapter、CacheStore、EventBus、Runtime/Pipeline）与 P0–P2 拆分优先级；接口契约草案见 `docs/MODULARITY.md`（当前为文档建议，运行时行为不变）。

## 测试

在仓库根目录执行（Node >= 22.19）：

```powershell
npm test
```

单独运行：`node test/unit.test.mjs`、`node test/t1-t5.test.mjs`、`node test/p1.test.mjs`、`node test/g3.test.mjs`、`node test/t007.test.mjs`、`node test/t008.test.mjs`、`node test/t010.test.mjs`、`node test/t012.test.mjs`、`node test/t013.test.mjs`、`node test/isolation.test.mjs`（隔离矩阵 A–F）、`node test/t017.test.mjs`（双模式 taskSource）、`node test/t019.test.mjs`（任务 terminal 清理预切块）、`node test/scripts.test.mjs`（profile 安全安装/去 BOM 修复脚本）、`node test/t022.test.mjs`（DSH 0.4 重载生命周期与工具 output 字段）、`node test/t023.test.mjs`（Responses 夹带与工具调用配对、配置清理、校验和、日志告警）、`node test/t025.test.mjs`（Cordis inject 宿主服务注入与工具注册）、`node test/t026.test.mjs`（dsh-master 任务源适配）、`node test/t027-overlap-ref.test.mjs`（同内容 ref 重叠/原子组）、`node test/t028-occurrence.test.mjs`（会话日志 occurrence 身份）。

校验发布文件：`npm run checksums:verify`（重新生成：`npm run checksums`）。

QA 脚本需要**隔离环境**（不要把 `DSH_HOME` 指向真实 `~/.dsh`）：

```powershell
$env:DSH_HOME = '<tmp>/dsh-home'
$env:DSH_PROFILE_DIR = '<tmp>/dsh-home/profiles/qa-merge'   # 目录需存在
node test/qa-t1t5.mjs
node test/qa-p1.mjs
node test/qa-g3.mjs <out.json> <qaHome>
node test/qa-mixed.mjs <out.json>   # 混合任务块+非任务块端到端（mock 摘要器/上游）
node test/qa-t017.mjs <out.json>    # 双模式 taskSource 三模式端到端（23 checks；auto/master/builtin + 插槽/JSONL/冲突/reclassify）
```

版本与变更见 [CHANGELOG.md](CHANGELOG.md)（当前 0.3.1：T025 宿主服务注入修复 + T023 Responses 夹带与工具配对修复 + 校验和 + DSH 0.4.0-rc.1 兼容 + 重载安全 + 压缩块隔离测试 + 双模式 taskSource + profile 安全安装/去 BOM 脚本）。

## 已知限制（请按需评估）

1. 节拍器（tick）与缓存到期清理只在收到模型请求时驱动，没有独立后台定时器。
2. 拦截器识别 `messages` 与 `responses` 的 `input` 形态（含 tool/tool_result/image/developer 等消息结构）；其他协议或畸形 JSON 请求原样透传。
3. 摘要失败或压缩失败时 fail-closed（500/422 本地拒绝，当轮不向上游发送）；这是有意行为，可能让当轮对话失败。
4. 跨会话任务清理在对方原始消息缺失时记 `task_clean_failed`、不清原文（fail-safe）。
5. 错误脱敏为确定性启发式（常见 token/key 形态），非上述形态的自定义密钥可能漏脱敏；错误文本截断 200 字。
6. 数据库只读/损坏时插件记录错误并降级禁用，不阻断 DSH 启动；恢复后需重启。
7. 仅做 context 压缩，不处理成本/记忆/界面等其他功能。
8. 双模式任务的 master 写侧插槽（`__DSH_MASTER_TASK_SOURCE__`）由 dsh-master 侧实现，本包只消费；`taskSource=master` 且 master 不可用时会 degraded（不归任务、不清理，状态可查）。

## 兼容常量说明

品牌与插件名已改为 `dsh-context-jz`；下列内部协议常量与数据路径为兼容既有账本、测试与 selective-trim 集成而保留：

- 数据根 `<DSH_HOME>/context-pack`、账本 `context-pack.db`、缓存目录 `cache/`
- `globalThis.__DSH_CONTEXT_PACK__`（selective-trim 对接面）
- 错误码 `dsh-context-pack-reject` / `dsh-context-pack-intercept-error`、响应头 `x-dsh-context-pack`
- 守卫标记 `Symbol.for('dsh-context-pack.gate')`
- 出站消息前缀 `[context-pack · block|task|restored ...]`
- selective-trim 补丁标记 `dsh-context-pack:stop-fold`

## 与 dsh-selective-trim 集成（可选）

`integrations/selective-trim/patch.mjs` 可把工作区内副本的「重置折叠账」改为「停用折叠」（`UPDATE blocks SET active=0`，不删行/快照）并通知对账（匹配块保留、失配块 stale 不注入、原文回填）。用法与回滚见 `integrations/selective-trim/README.md`。只应作用于已备份的副本。

## 防御性说明

- 本软件为**实验性**项目，按现状（AS IS）提供，不附带任何明示或默示担保，包括但不限于适销性、特定用途适用性与不侵权担保。
- 使用前请**备份会话数据与 DSH profile**；建议先在隔离环境验证。
- 上下文压缩与任务清理会改变发送给模型的上下文以及本地账本/缓存状态，**可能改变模型回答质量或产生不可预期的上下文行为**；本地拒绝（422/500）会导致当轮请求失败。
- 本插件只在本地处理会话与账本，**无遥测**；摘要请求复用当前会话的模型配置（由你选择的 provider 处理），**凭据不落盘**，日志与错误响应已做脱敏。
- 使用即表示你理解并自行承担相关风险；作者不对数据丢失、服务中断或由此产生的任何直接/间接损失负责。

## 许可证

MIT，见 `LICENSE`。
