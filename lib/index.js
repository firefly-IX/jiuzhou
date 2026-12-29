// index.js — dsh-context-jz 插件入口（仅 context）
// 职责：加载配置 → 开账本 → 安装 fetch 链拦截（含同会话模型摘要器、任务归属/清理、节拍器）→ 注册工具/API。
import { loadConfig, dataRootOf } from './config.js';
import { openLedger } from './ledger.js';
import { installFetchChain } from './intercept.js';
import { notifySessionChanged, reconcileBlocks, computeStatus, registerApi } from './api.js';
import { estimateEventsTokens, estimateCharsTokens, charsOfEvents } from './estimator.js';
import { registerTools } from './tools.js';
import { sanitizeErrorMessage } from './sanitize.js';
import { taskSourceStatus, reclassifyMessages } from './tasksource.js';

export const PLUGIN_VERSION = '0.3.1';

export const name = 'dsh-context-jz';
// T025：DSH 0.4 宿主经 Cordis inject 提供 service；未声明时 ctx.tools 访问会抛错/不可用，4 个工具零注册。
// 宿主内置插件（如 dsh-agent-tool-presentation）同样用 `export const inject = ['tools']`（见 out/T025/evidence）。
export const inject = ['tools'];

export function apply(ctx, config) {
  const overrides = config && typeof config === 'object' ? config : (ctx?.config ?? {});
  const cfg = loadConfig(overrides || {});
  // T023-D5：loadConfig 的警告放不可枚举 _warnings；原先检查 cfg.warnings 永不成立 → 改为真正输出到宿主日志。
  const cfgWarnings = Array.isArray(cfg._warnings) ? cfg._warnings.slice() : [];
  if (cfgWarnings.length > 0) {
    try { ctx?.logger?.warn?.(`[dsh-context-jz] config warnings: ${cfgWarnings.join('; ')}`); } catch { /* ignore */ }
  }
  if (cfg.enabled === false) {
    ctx?.logger?.info?.('[dsh-context-jz] disabled by config');
    return;
  }
  const dataRoot = dataRootOf(cfg);
  let ledger;
  try {
    ledger = openLedger(dataRoot);
  } catch (e) {
    // T012：dataRoot 只读/损坏/无权限时不让宿主插件加载崩溃：记录错误并禁用本插件（不拦截请求）。
    const safe = sanitizeErrorMessage(e);
    try { if (Array.isArray(cfg._warnings)) cfg._warnings.push(`ledger-open-failed: ${safe}`); } catch { /* ignore */ }
    ctx?.logger?.error?.(`[dsh-context-jz] failed to open ledger at ${dataRoot} (ledger-open-failed): ${safe}`);
    return { ok: false, disabled: true, error: safe };
  }
  let installed;
  try {
    const chainOpts = {
      ledger,
      cfg,
      dataRoot,
      log: (e) => { try { ctx?.logger?.debug?.('[dsh-context-jz]', e); } catch { /* ignore */ } },
    };
    if (typeof cfg.summarizer === 'function') chainOpts.summarizer = cfg.summarizer;
    installed = installFetchChain(chainOpts);
  } catch (e) {
    ledger.close();
    throw e;
  }
  const deps = {
    ledger, cfg, dataRoot,
    getSummarizer: installed.getSummarizer,
    originalsOf: installed.originalsOf,
  };
  try { registerTools({ ctx, deps }); } catch (e) {
    try { ctx?.logger?.warn?.(`[dsh-context-jz] registerTools failed: ${sanitizeErrorMessage(e)}`); } catch { /* ignore */ }
  }
  try { registerApi({ ctx, deps }); } catch { /* host capability optional */ }
  // G3 对接面：dsh-selective-trim 改写会话文件后调用 notifySessionChanged(id, 新 hash, {lazy:true})；
  // 过闸估算用 estimateEventsTokens(events)，与 selective-trim 口径一致（字数/1.6 四舍五入）。
  const hook = {
    version: PLUGIN_VERSION,
    dataRoot,
    estimateEventsTokens,
    estimateCharsTokens,
    charsOfEvents,
    notifySessionChanged: (sessionId, fileHash, opts = {}) => notifySessionChanged({
      sessionId, fileHash, refs: opts?.refs ?? null, lazy: opts?.lazy === true, ledger, now: Date.now(),
    }),
    reconcileSession: (sessionId, refs) => reconcileBlocks({ sessionId, refs, ledger, now: Date.now(), trigger: 'hook' }),
    status: (sessionId = null) => computeStatus({ ledger, cfg, dataRoot, sessionId }),
    taskSourceStatus: (sessionId = null) => taskSourceStatus({ ledger, cfg, sessionId }),
    reclassify: (args = {}) => reclassifyMessages({ ...args, sessionId: args.sessionId ?? null, ledger, cfg }),
  };
  globalThis.__DSH_CONTEXT_PACK__ = hook;

  let disposed = false;
  const dispose = () => {
    if (disposed) return undefined;
    disposed = true;
    if (globalThis.__DSH_CONTEXT_PACK__ === hook) delete globalThis.__DSH_CONTEXT_PACK__;
    try { installed.uninstall(); } catch { /* ignore */ }
    const closeLedger = () => { try { ledger.close(); } catch { /* ignore */ } };
    // T022：在途请求还在用账本时延迟 close；返回 Promise 让 cordis fiber（ctx.effect）等待卸载完成。
    // 卸载后旧 wrapper 已透明直通 pristine，不会再用已关闭账本。
    if (installed.inFlightCount?.() > 0 && typeof installed.whenIdle === 'function') {
      return Promise.resolve(installed.whenIdle()).then(closeLedger, closeLedger);
    }
    closeLedger();
    return undefined;
  };
  if (typeof ctx?.effect === 'function') {
    ctx.effect(() => dispose, 'dsh-context-jz');
  } else if (typeof ctx?.on === 'function') {
    ctx.on('dispose', dispose);
  }
  ctx?.logger?.info?.(`[dsh-context-jz] installed (dataRoot=${dataRoot})`);
}
