// tools.js — 模型工具：context_compress / context_search / context_cache_search / context_cache_restore（纯函数 + 可选注册）。
import { compressRangeByClass, CompressionRejected, CompressionFailed } from './compress.js';
import { cacheSearch, cacheRestore } from './cache.js';
import { analyzePairing, analyzeToolGroups } from './pairing.js';
import { refOf } from './refs.js';
import { sanitizeErrorMessage } from './sanitize.js';

export function resolveRangeRefs({ sessionId, ledger, range }) {
  if (typeof sessionId !== 'string' || !sessionId) return [];
  const all = ledger.messagesOf(sessionId).map((m) => m.ref);
  if (Array.isArray(range?.refs)) return range.refs.filter((r) => typeof r === 'string' && all.includes(r));
  const start = typeof (range?.startRef ?? range?.fromRef ?? range?.from) === 'string' ? (range.startRef ?? range.fromRef ?? range.from) : null;
  const end = typeof (range?.endRef ?? range?.toRef ?? range?.to) === 'string' ? (range.endRef ?? range.toRef ?? range.to) : null;
  if (!start && !end) return all;
  const i = start ? all.indexOf(start) : 0;
  const j = end ? all.indexOf(end) : all.length - 1;
  if (i < 0 || j < 0 || j < i) return [];
  return all.slice(i, j + 1);
}

export async function contextCompress({ sessionId, range, ledger, cfg, summarizer, originals }) {
  if (typeof sessionId !== 'string' || !sessionId) return { ok: false, reason: 'invalid-session' };
  const rangeRefs = resolveRangeRefs({ sessionId, ledger, range });
  const covered = ledger.coveredRefs(sessionId);
  const refs = Array.from(new Set(rangeRefs.filter((r) => !covered.has(r))));
  if (refs.length === 0) return { ok: false, reason: 'nothing-to-compress', rangeRefs: rangeRefs.length, refs: 0 };

  // T023-D2：手动压缩也必须保持工具调用配对原子性。
  // 用账本消息顺序 + 当前保留的原文重建配对组；组内任一条不在请求范围内/原文不可得 → 整体拒绝（不拆组）。
  const originalsMap = originals instanceof Map ? originals : new Map(Object.entries(originals || {}));
  const ordered = ledger.messagesOf(sessionId).map((m) => m.ref);
  const availMsgs = [];
  const availRefs = [];
  for (const r of ordered) {
    const m = originalsMap.get(r);
    if (m && refOf(m) === r) { availMsgs.push(m); availRefs.push(r); }
  }
  const refSet = new Set(refs);
  const pairing = analyzePairing(availMsgs);
  for (const issue of pairing.issues) {
    if (issue.kind !== 'orphan-tool-use' && issue.kind !== 'orphan-tool-result' && issue.kind !== 'missing-tool-id') continue;
    const r = availRefs[issue.index];
    if (r && refSet.has(r)) {
      return { ok: false, reason: 'tool-pairing', message: 'tool call pair is incomplete in retained originals' };
    }
  }
  const { groups } = analyzeToolGroups(availMsgs);
  for (const g of groups) {
    const membersInRange = [];
    for (const r of ordered) if (g.has(r)) membersInRange.push(r);
    const chosen = membersInRange.filter((r) => refSet.has(r));
    if (chosen.length === 0) continue;
    if (chosen.length !== membersInRange.length) {
      return { ok: false, reason: 'tool-pairing', message: 'tool call pair must be compressed together' };
    }
    for (const r of chosen) if (covered.has(r)) return { ok: false, reason: 'tool-pairing', message: 'tool call pair member already covered' };
  }
  try {
    const blocks = await compressRangeByClass({
      sessionId, refs, originals: originalsMap, summarizer, ledger, cfg, trigger: 'manual', atomicGroups: groups,
    });
    return { ok: true, blocks };
  } catch (e) {
    if (e instanceof CompressionRejected || e instanceof CompressionFailed) {
      return { ok: false, reason: e.code, message: sanitizeErrorMessage(e) };
    }
    throw e;
  }
}

export function contextSearch({ sessionId, ledger, query = '', limit = 10 }) {
  const q = String(query ?? '').trim().toLowerCase();
  const lim = Number.isFinite(Number(limit)) ? Math.max(1, Math.min(200, Math.floor(Number(limit)))) : 10;
  const rows = sessionId ? ledger.listAllBlocks([]).filter((b) => b.sessionId === sessionId) : ledger.listAllBlocks([]);
  const out = [];
  for (const b of rows) {
    const summary = typeof b.summary === 'string' ? b.summary : '';
    const hay = `${b.blockId} ${b.taskId ?? ''} ${b.kind} ${summary}`.toLowerCase();
    if (q && !hay.includes(q)) continue;
    out.push({
      blockId: b.blockId, sessionId: b.sessionId, kind: b.kind, taskId: b.taskId ?? null,
      status: b.status, createdAt: b.createdAt, summaryTokens: b.summaryTokens,
      snippet: summary.slice(0, 160),
    });
  }
  out.sort((a, b) => b.createdAt - a.createdAt);
  return out.slice(0, lim);
}

export function contextCacheSearch({ dataRoot, ledger, query = '', sessionId = null, limit = 25, now = Date.now() }) {
  return cacheSearch(dataRoot, ledger, query, { limit, sessionId, now });
}

export function contextCacheRestore({ dataRoot, ledger, sessionId = null, blockId, now = Date.now(), cfg = {} }) {
  return cacheRestore({ dataRoot, ledger, sessionId, blockId, now, cfg });
}

// T022：DSH 0.4 工具注册契约要求 output: { schema, render, presentationMeta? }。
// 结果用 JSON 文本块渲染；schema 只用宿主白名单关键字（type/oneOf/properties/items/additionalProperties）。
const OUTPUT_OBJECT = {
  schema: { type: 'object', additionalProperties: true },
  render: (_args, value) => [{ type: 'text', text: JSON.stringify(value ?? null) }],
};
const OUTPUT_ARRAY_OR_OBJECT = {
  schema: {
    oneOf: [
      { type: 'object', additionalProperties: true },
      { type: 'array', items: { type: 'object', additionalProperties: true } },
    ],
  },
  render: (_args, value) => [{ type: 'text', text: JSON.stringify(value ?? null) }],
};

function warnRegistration(ctx, message) {
  try {
    if (typeof ctx?.logger?.warn === 'function') ctx.logger.warn(message);
    else if (typeof ctx?.logger?.error === 'function') ctx.logger.error(message);
    else if (typeof console?.warn === 'function') console.warn(message);
  } catch { /* ignore */ }
}

// 可选注册到宿主 ctx.tools（宿主能力缺失时安全跳过）。
export function registerTools({ ctx, deps }) {
  const reg = ctx?.tools?.register;
  if (typeof reg !== 'function') return [];
  const { ledger, cfg, dataRoot, getSummarizer, originalsOf } = deps;
  const definitions = [
    {
      name: 'context_compress',
      description: '压缩指定区间的未覆盖消息为 write-once 摘要块（手动触发）。',
      parameters: { type: 'object', properties: { sessionId: { type: 'string' }, startRef: { type: 'string' }, endRef: { type: 'string' }, refs: { type: 'array', items: { type: 'string' } } } },
      output: OUTPUT_OBJECT,
      execute: async (args = {}) => {
        try {
          return await contextCompress({
            sessionId: args?.sessionId, range: { startRef: args?.startRef, endRef: args?.endRef, refs: args?.refs },
            ledger, cfg, summarizer: getSummarizer?.(args?.sessionId), originals: originalsOf?.(args?.sessionId) ?? new Map(),
          });
        } catch (e) {
          return { ok: false, reason: 'error', message: sanitizeErrorMessage(e) };
        }
      },
    },
    {
      name: 'context_search',
      description: '检索账本中的块摘要（active/cleaned/archived 元数据）。',
      parameters: { type: 'object', properties: { query: { type: 'string' }, sessionId: { type: 'string' }, limit: { type: 'number' } } },
      output: OUTPUT_ARRAY_OR_OBJECT,
      execute: async (args = {}) => {
        try { return contextSearch({ sessionId: args?.sessionId ?? null, ledger, query: args?.query ?? '', limit: args?.limit ?? 10 }); }
        catch (e) { return { ok: false, reason: 'error', message: sanitizeErrorMessage(e) }; }
      },
    },
    {
      name: 'context_cache_search',
      description: '检索缓存区（7 天内可恢复；过期只返回元数据）。',
      parameters: { type: 'object', properties: { query: { type: 'string' }, sessionId: { type: 'string' }, limit: { type: 'number' } } },
      output: OUTPUT_ARRAY_OR_OBJECT,
      execute: async (args = {}) => {
        try { return contextCacheSearch({ dataRoot, ledger, query: args?.query ?? '', sessionId: args?.sessionId ?? null, limit: args?.limit ?? 25 }); }
        catch (e) { return { ok: false, reason: 'error', message: sanitizeErrorMessage(e) }; }
      },
    },
    {
      name: 'context_cache_restore',
      description: '一次性重载 7 天内的缓存区块摘要（仅下一次出站注入，不改覆盖与块状态）。',
      parameters: { type: 'object', properties: { blockId: { type: 'string' }, sessionId: { type: 'string' } }, required: ['blockId'] },
      output: OUTPUT_OBJECT,
      execute: async (args = {}) => {
        try { return contextCacheRestore({ dataRoot, ledger, sessionId: args?.sessionId ?? null, blockId: args?.blockId, cfg }); }
        catch (e) { return { ok: false, reason: 'error', message: sanitizeErrorMessage(e) }; }
      },
    },
  ];
  const names = [];
  for (const def of definitions) {
    try { reg.call(ctx.tools, def); names.push(def.name); }
    catch (e) {
      // 不静默吞注册错误：记录脱敏后的警告（DSH 0.4 schema 不兼容时可从日志定位）
      warnRegistration(ctx, `[dsh-context-jz] tool registration failed (${def.name}): ${sanitizeErrorMessage(e)}`);
    }
  }
  return names;
}
