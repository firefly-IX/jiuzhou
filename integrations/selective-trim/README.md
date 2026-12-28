# selective-trim 对接补丁（G3）

目标：让 `dsh-selective-trim` 在「重置折叠账」时不再删除 bili 折叠行/快照，而是只把折叠标为停用（`UPDATE blocks SET active=0`），并通知 `dsh-context-jz` 新会话文件 hash，由后者在下一个模型请求里按内容 ref 对账（匹配块保留、失配块 stale 不注入、原文回填）。

## 改动文件

补丁只改目标 selective-trim 副本的：
- `lib/ledger.mjs`：`重置折叠账` 函数体替换为调用 `停用折叠`（保留行/快照，不 DELETE、不重命名 snapshot）；`重置折叠账` 保留兼容别名；`估体tokens` 优先用 `globalThis.__DSH_CONTEXT_PACK__.estimateEventsTokens`，否则原公式。
- `lib/clean.mjs`：导入与两处调用点（dedupe / clean）改走 `停用折叠(s.id, …, s)`。

`停用折叠` 做两件事：
1. `UPDATE blocks SET active = 0`（仅停用，不删 blocks/messages/refs/dead_refs/conversations，不动快照）；
2. 若全局挂有 `__DSH_CONTEXT_PACK__.notifySessionChanged`，调用它通知新文件 hash（lazy 对账）。

## 用法（工作区内副本；未来应用）

```powershell
# 查看/应用/回滚（target = 工作区内 selective-trim 安装副本目录）
node integrations/selective-trim/patch.mjs status  <target>
node integrations/selective-trim/patch.mjs apply   <target>
node integrations/selective-trim/patch.mjs rollback <target>
```

- `apply` 前会把原 `lib/*.mjs` 备份到 `<target>\lib.bak-g3\`（如已存在则拒绝重复 apply）；`rollback` 从备份还原。
- 只应作用于工作区内的 selective-trim 副本；不要在未备份的情况下直接改真实用户 profile 下的已安装插件。
- 真实应用前请先备份对应 profile，并按需用 `patch.mjs apply <安装目录>` 执行，回滚用 `rollback`。
- 补丁依赖保留的协议常量 `globalThis.__DSH_CONTEXT_PACK__` 与标记 `dsh-context-pack:stop-fold`。
