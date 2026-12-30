// api.js — 状态 / 会话文件变更通知 / HTTP 路由 / 命令（容错：宿主能力缺失时安全跳过）。
import { sweepNontask } from './cleaner.js';
import { cacheSearch, cacheRestore, cachePurge } from './cache.js';
import { taskSourceStatus, reclassifyMessages } from './tasksource.js';

export function computeStatus({ ledger, cfg, dataRoot, sessionId = null, now = Date.now(), globalObj = globalThis }) {
  const sessions = sessionId ? [sessionId] : ledger.listAllSessions();
  const perSession = sessions.map((sid) => ({
    sessionId: sid,
    stats: ledger.stats(sid),
    tasks: ledger.listTaskLinksBySession(sid),
    taskSource: (() => { try { return JSON.parse(ledger.getAccount(sid, 'task_source_state') || 'null'); } catch { return null; } })(),
    activeBlocks: ledger.activeBlocks(sid).map((b) => ({ blockId: b.blockId, kind: b.kind, taskId: b.taskId, classKey: b.classKey ?? null, summaryTokens: b.summaryTokens, createdAt: b.createdAt })),
    unassigned: Number(ledger.getAccount(sid, 'unassigned_count') ?? 0),
  }));
  const cached = ledger.allCachedRows();
  const lastSweepAt = ledger.getAccount(sessionId || '*', 'last_sweep_at');
  return {
    plugin: 'dsh-context-jz',
    version: '0.3.1',
    enabled: cfg?.enabled !== false,
    dataRoot,
    now,
    taskSource: taskSourceStatus({ ledger, cfg, sessionId, globalObj }),
    config: {
      windowTokens: cfg.windowTokens, outputReserveTokens: cfg.outputReserveTokens,
      hardBudgetTokens: cfg.hardBudgetTokens, softThresholdTokens: cfg.softThresholdTokens,
      maxBlockTokens: cfg.maxBlockTokens, maxSummaryTokens: cfg.maxSummaryTokens,
      taskSource: cfg.taskSource ?? 'auto',
      cacheRetentionDays: cfg.cacheRetentionDays ?? cfg.taskBlockColdRetentionDays ?? 7,
      nontask: cfg.nontask ?? null,
    },
    sessions: perSession,
    totals: {
      messages: perSession.reduce((s, x) => s + x.stats.messages, 0),
      blocks: perSession.reduce((s, x) => s + x.stats.blocks, 0),
      activeBlocks: perSession.reduce((s, x) => s + x.stats.activeBlocks, 0),
      cachedBlocks: cached.length,
    },
    lastSweepAt: lastSweepAt ? Number(lastSweepAt) : null,
  };
}

// G3 对账（v2 §1.4 / §8）：块按内容 ref 对账。
// 活跃块：refs 全部仍在 presentRefs → 保留（匹配块继续注入）；有 ref 不在 → 标 stale + 释放 coverage（原文重发、不丢内容）。
// stale 块：refs 全部回来且 coverage 无冲突 → 重新激活；否则保持 stale（不注入）。
export function reconcileBlocks({ sessionId, refs = [], ledger, now = Date.now(), trigger = 'reconcile' }) {
  const present = new Set(Array.isArray(refs) ? refs : []);
  const active = ledger.activeBlocks(sessionId);
  const stale = ledger.blocksOf(sessionId, ['stale']);
  const staleBlocks = [];
  const reactivatedBlocks = [];
  const keptBlocks = [];
  const missingByBlock = {};
  for (const b of active) {
    const missing = b.refs.filter((r) => !present.has(r));
    if (missing.length === 0) { keptBlocks.push(b.blockId); continue; }
    if (ledger.markBlockStale(sessionId, b.blockId, trigger)) {
      ledger.releaseCoverage(sessionId, b.blockId);
      staleBlocks.push(b.blockId);
      missingByBlock[b.blockId] = missing;
    }
  }
  const covered = ledger.coveredRefs(sessionId);
  for (const b of stale) {
    const allPresent = b.refs.length > 0 && b.refs.every((r) => present.has(r));
    if (!allPresent) continue;
    const conflict = b.refs.some((r) => { const owner = covered.get(r); return owner && owner !== b.blockId; });
    if (conflict) continue;
    if (ledger.reactivateBlock(sessionId, b.blockId, b.refs, trigger)) reactivatedBlocks.push(b.blockId);
  }
  if (staleBlocks.length || reactivatedBlocks.length) {
    ledger.db.prepare('INSERT INTO block_events (session_id, block_id, type, payload_json, ts) VALUES (?, NULL, ?, ?, ?)')
      .run(sessionId, 'reconciled', JSON.stringify({ trigger, presentRefs: present.size, staleBlocks, reactivatedBlocks, missingByBlock }), now);
  }
  return { staleBlocks, reactivatedBlocks, keptBlocks };
}

// 会话文件被宿主/用户改写：
// - 传 refs → 立即按内容对账（匹配块保留、缺失块 stale，原文回填）；
// - lazy:true → 只记 hash + pending 标记，等下一个模型请求按真实 messages refs 对账（selective-trim 对接口径，只传 hash）；
// - 都不传（旧调用）→ hash 变化时保守地把全部 active 块标 stale（并释放 coverage），绝不整会话清空。
export function notifySessionChanged({ sessionId, fileHash = null, refs = null, lazy = false, ledger, now = Date.now() }) {
  ledger.ensureSession(sessionId);
  const prev = ledger.db.prepare('SELECT file_hash FROM sessions WHERE session_id = ?').get(sessionId)?.file_hash ?? null;
  ledger.updateSessionFileHash(sessionId, fileHash);
  const changed = fileHash != null && fileHash !== prev;
  const staleBlocks = [];
  const reactivatedBlocks = [];
  if (Array.isArray(refs)) {
    const r = reconcileBlocks({ sessionId, refs, ledger, now, trigger: 'notify' });
    staleBlocks.push(...r.staleBlocks);
    reactivatedBlocks.push(...r.reactivatedBlocks);
    if (changed || staleBlocks.length || reactivatedBlocks.length) {
      ledger.db.prepare('INSERT INTO block_events (session_id, block_id, type, payload_json, ts) VALUES (?, NULL, ?, ?, ?)')
        .run(sessionId, 'session_changed', JSON.stringify({ prev, next: fileHash, reconcile: 'refs', staleBlocks, reactivatedBlocks }), now);
    }
    return { changed, staleBlocks, reactivatedBlocks, removed: [] };
  }
  if (lazy && (changed || fileHash == null)) {
    ledger.setAccount(sessionId, 'reconcile_pending', JSON.stringify({ prev, next: fileHash, at: now }));
    ledger.db.prepare('INSERT INTO block_events (session_id, block_id, type, payload_json, ts) VALUES (?, NULL, ?, ?, ?)')
      .run(sessionId, 'session_changed', JSON.stringify({ prev, next: fileHash, lazy: true }), now);
    return { changed, lazy: true, staleBlocks: [], reactivatedBlocks: [], removed: [] };
  }
  if (changed) {
    for (const b of ledger.activeBlocks(sessionId)) {
      if (ledger.markBlockStale(sessionId, b.blockId, 'session-changed')) {
        ledger.releaseCoverage(sessionId, b.blockId);
        staleBlocks.push(b.blockId);
      }
    }
    ledger.db.prepare('INSERT INTO block_events (session_id, block_id, type, payload_json, ts) VALUES (?, NULL, ?, ?, ?)')
      .run(sessionId, 'session_changed', JSON.stringify({ prev, next: fileHash, staleBlocks }), now);
  }
  return { changed, staleBlocks, reactivatedBlocks, removed: [] };
}

async function readBody(req) {
  if (req?.body !== undefined && req.body !== null) {
    if (typeof req.body === 'string') { try { return JSON.parse(req.body); } catch { return {}; } }
    return req.body;
  }
  if (typeof req?.json === 'function') { try { return await req.json(); } catch { return {}; } }
  return {};
}

export function createHttpHandler({ ledger, cfg, dataRoot, now = () => Date.now() }) {
  return async function handle(req) {
    const url = String(req?.url ?? req?.path ?? '');
    const method = String(req?.method ?? 'GET').toUpperCase();
    if (!url.includes('/dsh-context-jz/')) return null;
    if (/\/dsh-context-jz\/status\b/.test(url) && method === 'GET') {
      let sessionId = null;
      try { sessionId = new URL(url, 'http://local').searchParams.get('sessionId'); } catch { /* ignore */ }
      return { status: 200, body: computeStatus({ ledger, cfg, dataRoot, sessionId, now: now() }) };
    }
    if (/\/dsh-context-jz\/notify-changed\b/.test(url) && method === 'POST') {
      const b = await readBody(req);
      if (!b.sessionId) return { status: 400, body: { error: 'sessionId required' } };
      return { status: 200, body: notifySessionChanged({ sessionId: b.sessionId, fileHash: b.fileHash ?? null, ledger, now: now() }) };
    }
    if (/\/dsh-context-jz\/sweep\b/.test(url) && method === 'POST') {
      return { status: 200, body: sweepNontask({ ledger, cfg, dataRoot, now: now() }) };
    }
    if (/\/dsh-context-jz\/reclassify\b/.test(url) && method === 'POST') {
      const b = await readBody(req);
      if (!b.sessionId) return { status: 400, body: { error: 'sessionId required' } };
      return { status: 200, body: await reclassifyMessages({ sessionId: b.sessionId, messages: Array.isArray(b.messages) ? b.messages : null, ledger, cfg, now: now() }) };
    }
    return { status: 404, body: { error: 'not-found' } };
  };
}

// 命令：/context status | blocks | sweep | archive-restore <blockId>
export function handleCommand(input, { ledger, cfg, dataRoot, sessionId = null, now = Date.now(), globalObj = globalThis } = {}) {
  const text = String(input ?? '').trim();
  if (!/^\/context\b/.test(text)) return null;
  const parts = text.split(/\s+/).slice(1);
  const sub = parts[0] || 'status';
  if (sub === 'status') {
    const st = computeStatus({ ledger, cfg, dataRoot, sessionId, now });
    return JSON.stringify({ plugin: st.plugin, version: st.version, dataRoot: st.dataRoot, taskSource: st.taskSource, totals: st.totals, sessions: st.sessions.map((s) => ({ sessionId: s.sessionId, stats: s.stats, unassigned: s.unassigned, tasks: s.tasks.length, taskSource: s.taskSource })), lastSweepAt: st.lastSweepAt }, null, 2);
  }
  if (sub === 'blocks') {
    const sessions = sessionId ? [sessionId] : ledger.listAllSessions();
    const rows = sessions.flatMap((sid) => ledger.listAllBlocks([]).filter((b) => b.sessionId === sid).map((b) => ({ sessionId: sid, blockId: b.blockId, kind: b.kind, taskId: b.taskId, classKey: b.classKey ?? null, status: b.status, refs: b.refs.length, summaryTokens: b.summaryTokens, cached: !!b.coldPath })));
    return JSON.stringify(rows, null, 2);
  }
  if (sub === 'reclassify') {
    const sid = parts[1] || sessionId;
    if (!sid) return 'usage: /context reclassify <sessionId> [messages-json]';
    let msgs = null;
    if (parts[2]) { try { msgs = JSON.parse(parts.slice(2).join(' ')); } catch { return 'invalid messages JSON'; } }
    return JSON.stringify(reclassifyMessages({ sessionId: sid, messages: msgs, ledger, cfg, now }), null, 2);
  }
  if (sub === 'task-source') {
    return JSON.stringify(taskSourceStatus({ ledger, cfg, sessionId, globalObj }), null, 2);
  }
  if (sub === 'sweep') {
    return JSON.stringify(sweepNontask({ ledger, cfg, dataRoot, now }), null, 2);
  }
  if (sub === 'archive-restore') {
    const blockId = parts[1];
    if (!blockId) return 'usage: /context archive-restore <blockId>';
    return JSON.stringify(cacheRestore({ dataRoot, ledger, sessionId, blockId, now, cfg }));
  }
  if (sub === 'cache-search') {
    return JSON.stringify(cacheSearch(dataRoot, ledger, parts.slice(1).join(' '), { now, sessionId }), null, 2);
  }
  if (sub === 'cache-purge') {
    return JSON.stringify(cachePurge({ dataRoot, ledger, cfg, now }));
  }
  return 'usage: /context status | blocks | sweep | reclassify <sessionId> | task-source | archive-restore <blockId>';
}

// T025：Cordis 中未在 inject 声明的 service 直接读 ctx.commands 会抛错（"cannot get property ... without inject"），
// 因此命令/HTTP 这类可选能力不能靠 ctx?.commands 可选链，而是：
// - 宿主 ctx.inject([name], cb)（Cordis 子插件，服务可用时回调；缺失时不激活，不影响主插件加载）
// - 兼容旧 mock / 简化 ctx：直接读 ctx.commands / ctx.webServer，以及 Cordis 的无注入读法 ctx.get(name)。
export function registerApi({ ctx, deps }) {
  const out = { commands: 0, http: false };
  const registerCommands = (svc, owner) => {
    try {
      const cmd = svc?.register;
      if (typeof cmd === 'function') {
        cmd.call(svc ?? owner, { name: 'context', description: 'dsh-context-jz 状态/块/清理/重分类/缓存重载', execute: (input, c) => handleCommand(input, { ...deps, sessionId: c?.sessionId ?? deps.sessionId ?? null }) });
        out.commands += 1;
      }
    } catch { /* ignore */ }
  };
  const registerHttp = (svc) => {
    try {
      const web = svc?.register;
      if (typeof web === 'function') {
        web.call(svc, createHttpHandler(deps));
        out.http = true;
      }
    } catch { /* ignore */ }
  };
  const serviceOf = (c, name) => {
    try { if (typeof c?.get === 'function') { const s = c.get(name); if (s) return s; } } catch { /* ignore */ }
    try { return c?.[name]; } catch { return undefined; }
  };
  const optional = (name, fn) => {
    if (typeof ctx?.inject === 'function') {
      try {
        ctx.inject([name], (subCtx) => { fn(serviceOf(subCtx, name), subCtx); });
        return;
      } catch { /* fall through to direct read */ }
    }
    const svc = serviceOf(ctx, name);
    if (svc) fn(svc, ctx);
  };
  optional('commands', registerCommands);
  optional('webServer', registerHttp);
  return out;
}
