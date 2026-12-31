// intercept.js — fetch 链拦截：ingest → 任务归属 → 清理 → 硬门 → 发 pristine；拦截失败 fail-closed。
// P1：同会话模型摘要器、任务归属与清理、事件文件只读消费、节拍器。
import { createHash } from 'node:crypto';
import { refOf, textOfContent } from './refs.js';
import { preflight } from './gate.js';
import { applyTaskClassification } from './tasksource.js';
import { cleanTaskClosed, cleanTaskCancelled, cleanTaskReopened, tickCleaner } from './cleaner.js';
import { resolveSummarizer } from './summarizer.js';
import { reconcileBlocks } from './api.js';
import { extractBodyMessages } from './protocol.js';
import { annotateOccurrences } from './occurrence.js';
import { analyzeToolGroups } from './pairing.js';
import { sanitizeErrorMessage, sanitizeErrorDetail } from './sanitize.js';

export const FETCH_MARKER = '__DSH_CONTEXT_PACK_FETCH__';
const MODEL_PATH_RE = /\/(chat\/completions|completions|responses|messages)\b/i;
// 模块加载时捕获原始 fetch 引用。Node 24/26 的 globalThis.fetch 是 JS 实现（不含 [native code]），
// 不能用 Function.prototype.toString 判定外来拦截器；改为引用比对：加载时的同一引用 = 未被替换，
// 其他函数（含外来包装）或非加载时引用 = 外来拦截器。
const LOAD_FETCH = typeof globalThis.fetch === 'function' ? globalThis.fetch : null;

export function foreignFetchDetected(globalObj) {
  const f = globalObj?.fetch;
  if (typeof f !== 'function') return false;
  if (f[FETCH_MARKER]) return false;
  if (LOAD_FETCH && f === LOAD_FETCH) return false;
  return true;
}

function rejectResponse(status, payload) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json', 'x-dsh-context-pack': 'rejected' },
  });
}

function headersOf(input, init) {
  const h = {};
  if (input && typeof input === 'object' && input.headers) {
    try { for (const [k, v] of input.headers.entries()) h[k.toLowerCase()] = v; } catch { /* ignore */ }
  }
  if (init?.headers) {
    if (init.headers instanceof Headers) {
      for (const [k, v] of init.headers.entries()) h[k.toLowerCase()] = v;
    } else if (Array.isArray(init.headers)) {
      for (const [k, v] of init.headers) h[String(k).toLowerCase()] = v;
    } else {
      for (const [k, v] of Object.entries(init.headers)) h[k.toLowerCase()] = v;
    }
  }
  return h;
}

// 会话 id：优先真实会话头；无头时用「model + 全部 system 消息 + 首条 user 消息」做稳定指纹。
// 同会话多轮请求前缀（system + 首条 user）不变 → id 稳定；共享同一 system prompt
// 但首条 user 消息不同的两个会话 → id 不同（修 T007-C 撞车）。
export function deriveSessionId(model, messages, headers, body) {
  const h = headers || {};
  // 真实会话标识优先：本插件头 > DSH provider SDK 的 session-affinity 头/字段
  // （T007 核查 DSH asar：pi-ai 对 OpenRouter 发 x-session-id、对 OpenAI 兼容发
  //  x-session-affinity/session_id、对 OpenCode 发 x-opencode-session、体内 prompt_cache_key）。
  // 不采用 x-client-request-id / session-id 头：codex 路径里它们是每请求 requestId，不是会话 id。
  const given = h['x-dsh-session-id'] || h['x-session-id'] || h['x-session-affinity'] || h['x-opencode-session']
    || (body && typeof body === 'object' ? body.prompt_cache_key : undefined);
  if (given) return String(given);
  const msgs = Array.isArray(messages) ? messages : [];
  const sysRefs = msgs.filter((m) => m?.role === 'system' || m?.role === 'developer').map(refOf);
  // responses 协议的 instructions（无 system 消息时）也进指纹，避免同模型+同首条 user 的不同指令会话并账
  const ins = body && typeof body.instructions === 'string' && body.instructions.length > 0
    ? '|ins:' + createHash('sha256').update(body.instructions).digest('hex').slice(0, 16) : '';
  const firstUser = msgs.find((m) => m?.role === 'user');
  const anchorMsg = firstUser ?? msgs.find((m) => m?.role !== 'system' && m?.role !== 'developer');
  const anchor = anchorMsg ? refOf(anchorMsg) : 'none';
  return createHash('sha256').update(`${model || 'unknown'}|sys:${sysRefs.join(',')}|user:${anchor}${ins}`).digest('hex').slice(0, 32);
}

function isModelCall(url, method, parsedBody) {
  if (method !== 'POST') return false;
  if (!MODEL_PATH_RE.test(String(url))) return false;
  return !!parsedBody && typeof parsedBody === 'object' && extractBodyMessages(parsedBody) !== null;
}

export function installFetchChain(options = {}) {
  const { ledger, cfg, log, globalObj = globalThis, pristineFetch, dataRoot } = options;
  const summarizer = options.summarizer;
  // 显式传 summarizer: undefined = 禁用自动摘要器（fail-closed，G1 语义）；没传该键 = 自动构造同会话摘要器（P1）。
  const autoSummarizer = !Object.prototype.hasOwnProperty.call(options, 'summarizer');
  const g = globalObj;
  if (typeof g.fetch === 'function' && g.fetch[FETCH_MARKER] && typeof g.fetch.__dshUninstall === 'function') {
    try { g.fetch.__dshUninstall(); } catch { /* ignore */ }
  }
  let pristine;
  let restoreFetch;
  if (typeof pristineFetch === 'function') {
    restoreFetch = g.fetch;
    pristine = pristineFetch;
  } else {
    if (foreignFetchDetected(g)) {
      const err = new Error('dsh-context-pack: another fetch interceptor is already installed (dual-intercept refused)');
      err.code = 'dual-intercept';
      throw err;
    }
    restoreFetch = g.fetch;
    pristine = g.fetch.bind(g);
  }
  // O1 内存限界：常驻只保留「未覆盖」原文（供手动 context_compress 工具/跨会话任务清理使用），
  // 按 LRU + 总字符预算（默认 400 万字符 ≈ 8MB 字符串）淘汰；已覆盖原文不常驻（账本本来就不存原文，
  // 请求本身也携带全量 messages，压缩只需要本次请求的原文）。
  const ORIGINAL_CHAR_BUDGET = Math.max(0, Number(cfg?.maxRetainedOriginalChars ?? 4_000_000));
  const ORIGINAL_SESSION_LIMIT = Math.max(1, Number(cfg?.maxRetainedOriginalSessions ?? 64));
  const SUMMARIZER_SESSION_LIMIT = Math.max(1, Number(cfg?.maxRetainedSummarizers ?? 128));
  const originalsBySession = new Map(); // sessionId -> Map(ref -> msg)（仅未覆盖原文，LRU 顺序）
  const originalChars = new Map(); // sessionId -> 占用字符数
  let retainedOriginalChars = 0;
  const summarizerBySession = new Map();
  function charsOfMessage(m) {
    let n = textOfContent(m?.content).length;
    if (Array.isArray(m?.tool_calls)) {
      try { n += JSON.stringify(m.tool_calls).length; } catch { /* ignore */ }
    }
    return n;
  }
  function forgetOriginals(sessionId) {
    if (!originalsBySession.has(sessionId)) return;
    originalsBySession.delete(sessionId);
    retainedOriginalChars -= originalChars.get(sessionId) ?? 0;
    originalChars.delete(sessionId);
  }
  function retainUncoveredOriginals(sessionId, localOriginals) {
    const covered = ledger.coveredRefs(sessionId);
    const kept = new Map();
    let chars = 0;
    for (const [ref, m] of localOriginals) {
      if (covered.has(ref)) continue;
      const c = charsOfMessage(m);
      if (c > ORIGINAL_CHAR_BUDGET) continue;
      kept.set(ref, m);
      chars += c;
    }
    forgetOriginals(sessionId);
    if (kept.size === 0) return;
    while (originalsBySession.size > 0
      && (originalChars.size + 1 > ORIGINAL_SESSION_LIMIT || retainedOriginalChars + chars > ORIGINAL_CHAR_BUDGET)) {
      const oldest = originalsBySession.keys().next().value;
      forgetOriginals(oldest);
    }
    if (originalChars.size + 1 > ORIGINAL_SESSION_LIMIT || retainedOriginalChars + chars > ORIGINAL_CHAR_BUDGET) return;
    originalsBySession.set(sessionId, kept);
    originalChars.set(sessionId, chars);
    retainedOriginalChars += chars;
  }
  function rememberSummarizer(sessionId, fn) {
    if (!fn) { summarizerBySession.delete(sessionId); return; }
    summarizerBySession.delete(sessionId);
    summarizerBySession.set(sessionId, fn);
    while (summarizerBySession.size > SUMMARIZER_SESSION_LIMIT) {
      const oldest = summarizerBySession.keys().next().value;
      summarizerBySession.delete(oldest);
    }
  }
  // T007-A：同会话请求串行队列（会话级互斥锁）。并发请求在锁内依次完成
  // ingest → 对账 → 归属 → 清理 → 硬门压缩 → 转发，避免两个请求同时把同一批
  // 未覆盖 ref 压成块而撞 coverage UNIQUE（第二个请求看到第一个的块，自然幂等）。
  const sessionQueues = new Map();
  function withSessionLock(sessionId, fn) {
    const prev = sessionQueues.get(sessionId) || Promise.resolve();
    const run = prev.then(() => fn());
    const tail = run.then(() => {}, () => {});
    sessionQueues.set(sessionId, tail);
    tail.then(() => {
      if (sessionQueues.get(sessionId) === tail) sessionQueues.delete(sessionId);
    });
    return run;
  }

  // T022：重载/卸载生命周期。dispose 后旧 wrapper 永久透明直通到其 pristine（不再触碰已关闭账本）；
  // 在途请求用引用计数保护，账本由调用方在 whenIdle() 之后关闭。
  let disposed = false;
  let inFlight = 0;
  const idleWaiters = [];
  const notifyIdle = () => {
    if (inFlight > 0) return;
    while (idleWaiters.length > 0) idleWaiters.shift()();
  };

  async function wrappedFetch(input, init) {
    if (disposed) return pristine(input, init);
    const url = typeof input === 'string' ? input : (input?.url ?? String(input));
    const method = String(init?.method || input?.method || 'GET').toUpperCase();
    let bodyText = init?.body;
    if (bodyText == null && input && typeof input === 'object' && typeof input.clone === 'function') {
      try { bodyText = await input.clone().text(); } catch { bodyText = null; }
    }
    if (typeof bodyText !== 'string') return pristine(input, init);

    let parsedBody;
    try { parsedBody = JSON.parse(bodyText); } catch { return pristine(input, init); }
    if (!isModelCall(url, method, parsedBody)) return pristine(input, init);

    const headers = headersOf(input, init);
    const adapter = extractBodyMessages(parsedBody);
    if (!adapter) return pristine(input, init);
    const messages = adapter.messages;
    const model = typeof parsedBody.model === 'string' ? parsedBody.model : null;
    const sessionId = deriveSessionId(model, messages, headers, parsedBody);
    // T028：按本地会话日志 event.seq 给当前请求消息补 occurrence 身份；失败/无日志静默回落内容哈希。
    try {
      const occ = annotateOccurrences(sessionId, messages, cfg);
      if (log && occ.mapped > 0) log({ event: 'occurrence', sessionId, mapped: occ.mapped, total: occ.total });
    } catch (e) {
      if (log) log({ event: 'occurrence-error', sessionId, message: sanitizeErrorMessage(e) });
    }
    inFlight += 1;
    try {
      return await withSessionLock(sessionId, async () => {
      ledger.ensureSession(sessionId);
      ledger.ingestMessages(sessionId, messages);
      const originals = new Map();
      for (const m of messages) originals.set(refOf(m), m);

      // G3 对账：selective-trim 只传 (sessionId, 新文件 hash, {lazy:true}) 记 pending；
      // 下一个模型请求带真实 messages 回来时，按内容 ref 对账（匹配块保留、缺失块 stale 不回注）。
      try {
        const pending = ledger.getAccount(sessionId, 'reconcile_pending');
        if (pending) {
          const rec = reconcileBlocks({ sessionId, refs: messages.map(refOf), ledger, now: Date.now(), trigger: 'notify-lazy' });
          ledger.setAccount(sessionId, 'reconcile_pending', null);
          if (log) log({ event: 'reconciled', sessionId, ...rec });
        }
      } catch (e) {
        if (log) log({ event: 'reconcile-error', sessionId, message: sanitizeErrorMessage(e) });
      }

      // T017: 任务归属（双模式 taskSource：master 优先 / standalone builtin 规则）+ 清理
      let events = [];
      try {
        const attr = await applyTaskClassification({ sessionId, messages, ledger, cfg, now: Date.now(), globalObj: g });
        events.push(...(attr.events || []));
        if (log && (attr.degraded || attr.fallback)) {
          log({ event: 'task-source', sessionId, source: attr.source, degraded: attr.degraded, fallback: attr.fallback, configured: attr.configured, mode: attr.mode });
        }
      } catch (e) {
        if (log) log({ event: 'attribution-error', sessionId, message: sanitizeErrorMessage(e) });
      }
      const requestCtx = { url, model, headers };
      const effectiveSummarizer = typeof summarizer === 'function'
        ? summarizer
        : (autoSummarizer ? resolveSummarizer({ cfg, requestCtx, pristineFetch: pristine }) : undefined);
      rememberSummarizer(sessionId, effectiveSummarizer);
      // T023-D2 补修：当前请求最新 user 及其工具配对原子组必须原文出站——任务清理（closed/cancelled）必须跳过它们，
      // 否则清理把配对一侧压进/清出任务块后，出站「摘要 + 最新 user 原文」会变成孤立 tool_result 422。
      const latestUserMsg = [...messages].reverse().find((m) => m && m.role === 'user');
      const protectedRefs = new Set();
      if (latestUserMsg) {
        const lr = refOf(latestUserMsg);
        protectedRefs.add(lr);
        for (const g of analyzeToolGroups(messages).groups) {
          if (g.has(lr)) for (const r of g) protectedRefs.add(r);
        }
      }
      for (const ev of events) {
        if (ev.event === 'task_closed' && ev.taskId) {
          try {
            await cleanTaskClosed({
              taskId: ev.taskId, ledger, cfg, dataRoot,
              originals: (sid) => (sid === sessionId ? originals : (originalsBySession.get(sid) ?? new Map())),
              summarizer: effectiveSummarizer,
              protectedRefs,
            });
          } catch (e) {
            if (log) log({ event: 'task-clean-error', taskId: ev.taskId, message: sanitizeErrorMessage(e) });
          }
        } else if (ev.event === 'task_cancelled' && ev.taskId) {
          try {
            await cleanTaskCancelled({
              taskId: ev.taskId, ledger, cfg, dataRoot,
              originals: (sid) => (sid === sessionId ? originals : (originalsBySession.get(sid) ?? new Map())),
              summarizer: effectiveSummarizer,
              protectedRefs,
            });
          } catch (e) {
            if (log) log({ event: 'task-cancel-error', taskId: ev.taskId, message: sanitizeErrorMessage(e) });
          }
        } else if (ev.event === 'task_reopened' && ev.taskId) {
          try { cleanTaskReopened({ taskId: ev.taskId, ledger }); } catch { /* ignore */ }
        }
      }
      if (cfg?.nontask?.tickMs !== undefined || cfg?.tickMs !== undefined) {
        try { tickCleaner({ ledger, cfg, dataRoot, sessionId }); } catch { /* ignore */ }
      }

      let decision;
      try {
        decision = await preflight({ sessionId, body: adapter.protocol === 'responses-input' ? { ...parsedBody, messages } : parsedBody, originals, ledger, cfg, summarizer: effectiveSummarizer, log, adapter });
      } finally {
        // O1：请求结束前把常驻原文收敛为「未覆盖」部分并套上预算（覆盖后的原文立刻释放）。
        try { retainUncoveredOriginals(sessionId, originals); } catch { /* ignore */ }
      }
      if (decision.action === 'reject') {
        return rejectResponse(decision.status || 422, { error: { type: 'dsh-context-pack-reject', reason: decision.reason, detail: sanitizeErrorDetail(decision.detail) } });
      }
      const finalBody = JSON.stringify(decision.body);
      const finalHeaders = new Headers(init?.headers || (input && typeof input === 'object' && input.headers) || undefined);
      finalHeaders.set('content-type', 'application/json');
      finalHeaders.delete('content-length');
      const finalInit = { ...(init || {}), method, headers: finalHeaders, body: finalBody };
      try {
        return await pristine(typeof input === 'string' ? input : input?.url ?? input, finalInit);
      } catch (e) {
        // 上游异常原样上抛（不改写、不吞），与 T006/T10 语义一致
        if (e && typeof e === 'object') {
          try { e.__dshContextPackUpstream = true; } catch { /* frozen error */ }
        }
        throw e;
      }
      });
    } catch (e) {
      if (e && e.__dshContextPackUpstream) throw e;
      const safeMessage = sanitizeErrorMessage(e);
      if (log) log({ event: 'intercept-error', message: safeMessage });
      return rejectResponse(500, { error: { type: 'dsh-context-pack-intercept-error', message: safeMessage } });
    } finally {
      inFlight -= 1;
      notifyIdle();
    }
  }

  wrappedFetch[FETCH_MARKER] = true;
  const uninstall = () => {
    disposed = true;
    // 即使已 dispose 过也再检查一次：旧层若后来重新露到 g.fetch 顶层（外层包装已撤），仍能还原。
    if (g.fetch === wrappedFetch) {
      if (restoreFetch === undefined) delete g.fetch;
      else g.fetch = restoreFetch;
    }
  };
  wrappedFetch.__dshUninstall = uninstall;
  g.fetch = wrappedFetch;

  return {
    installed: true,
    pristine,
    uninstall,
    whenIdle: () => (inFlight === 0 ? Promise.resolve() : new Promise((resolve) => idleWaiters.push(resolve))),
    inFlightCount: () => inFlight,
    isDisposed: () => disposed,
    getSummarizer: (sessionId) => summarizerBySession.get(sessionId),
    originalsOf: (sessionId) => originalsBySession.get(sessionId),
  };
}
