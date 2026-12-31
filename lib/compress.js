// compress.js — 区间压缩：拆块 → 摘要器 → write-once 落账（单块只压一次、禁套娃）
import { refOf, textOfContent } from './refs.js';
import { estimateMessageTokens, estimateMessagesTokens } from './estimator.js';
import { classKeyOfMessageRow } from './tasksource.js';

export class CompressionRejected extends Error {
  constructor(code, message) {
    super(message || code);
    this.name = 'CompressionRejected';
    this.code = code;
  }
}

export class CompressionFailed extends Error {
  constructor(code, message) {
    super(message || code);
    this.name = 'CompressionFailed';
    this.code = code;
  }
}

export function requireSummarizer(fn) {
  if (typeof fn !== 'function') {
    throw new CompressionFailed('summarizer-unavailable', 'no summarizer configured');
  }
  return fn;
}

export function buildCompressionInput({ sessionId, refs, originals, ledger }) {
  const covered = ledger.coveredRefs(sessionId);
  const messages = [];
  const cleanRefs = [];
  const seen = new Set();
  for (const ref of refs) {
    // D1：同批 refs 内的重复（同内容消息，如两条 assistant「收到」）只保留首次出现，
    // 只压一次、只覆盖一次；已覆盖（跨块/历史块）仍按 W2 拒绝（禁套娃）。
    if (seen.has(ref)) continue;
    seen.add(ref);
    if (covered.has(ref)) {
      throw new CompressionRejected('input-overlap', `ref ${ref} already covered by ${covered.get(ref)}`);
    }
    const msg = originals instanceof Map ? originals.get(ref) : originals?.[ref];
    if (!msg) throw new CompressionRejected('missing-original', `original for ref ${ref} not available`);
    if (refOf(msg) !== ref) throw new CompressionRejected('ref-mismatch', `ref mismatch for ${ref}`);
    messages.push(msg);
    cleanRefs.push(ref);
  }
  return { messages, refs: cleanRefs, origTokens: estimateMessagesTokens(messages) };
}

// T023-D2：按原子组（工具调用配对）切分，一个组绝不拆到两个块。
// atomicGroups: Set<ref>[]（来自 pairing.analyzeToolGroups）。
export function splitChunks(messages, refs, maxBlockTokens, atomicGroups = null) {
  const byRef = new Map();
  for (let i = 0; i < refs.length; i++) byRef.set(refs[i], i);
  const byGroupRef = new Map();
  for (const g of atomicGroups || []) {
    if (!g) continue;
    for (const r of g) byGroupRef.set(r, g);
  }
  const units = [];
  const assigned = new Set();
  for (const r of refs) {
    if (assigned.has(r)) continue;
    const g = byGroupRef.get(r);
    // 同内容消息共享同一个 ref：一个 ref 可能同时落在两个工具原子组里。
    // 只把「尚未分配」的成员纳入本单元，保证每个 ref 只出现在一个块中，
    // 否则同一 ref 会跨块重复，落账时撞 coverage UNIQUE（coverage-conflict）。
    const members = g ? refs.filter((x) => g.has(x) && !assigned.has(x)) : [r];
    for (const x of members) assigned.add(x);
    const idxs = members.map((x) => byRef.get(x)).filter((i) => i !== undefined).sort((a, b) => a - b);
    const unitMsgs = idxs.map((i) => messages[i]);
    const unitRefs = idxs.map((i) => refs[i]);
    const tokens = unitMsgs.reduce((s, m) => s + estimateMessageTokens(m), 0);
    units.push({ messages: unitMsgs, refs: unitRefs, tokens });
  }
  const chunks = [];
  let cur = [];
  let curRefs = [];
  let curTokens = 0;
  for (const u of units) {
    if (cur.length > 0 && curTokens + u.tokens > maxBlockTokens) {
      chunks.push({ messages: cur, refs: curRefs, estTokens: curTokens, tokens: curTokens });
      cur = [];
      curRefs = [];
      curTokens = 0;
    }
    cur.push(...u.messages);
    curRefs.push(...u.refs);
    curTokens += u.tokens;
  }
  if (cur.length > 0) chunks.push({ messages: cur, refs: curRefs, estTokens: curTokens, tokens: curTokens });
  return chunks;
}

function withTimeout(promise, ms, code) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new CompressionFailed(code, `timeout after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export async function compressRange({ sessionId, refs, originals, summarizer, ledger, cfg, trigger, kind = 'nontask', taskId = null, generation = 0, classKey = null, atomicGroups = null }) {
  const sum = requireSummarizer(summarizer);
  const input = buildCompressionInput({ sessionId, refs, originals, ledger });
  const chunks = splitChunks(input.messages, input.refs, Math.max(1, Number(cfg.maxBlockTokens) || 60000), atomicGroups);
  const maxSummaryTokens = Math.max(1, Number(cfg.maxSummaryTokens) || 12000);
  // 第一阶段（T007-B）：先把全部块的摘要生成完（异步、零账本写）。
  // 任意一块失败都在这里抛出 → 账本零新增，不会留下部分写。
  const prepared = [];
  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i];
    const budgetTokens = Math.min(maxSummaryTokens, Math.max(64, Math.floor(chunk.tokens * (cfg.summaryBudgetRatio ?? 0.2))));
    let raw;
    try {
      raw = await withTimeout(
        Promise.resolve(sum({
          texts: chunk.messages.map((m) => ({ role: m.role ?? 'unknown', text: textOfContent(m.content) })),
          budgetTokens,
          sessionId,
          blockIndex: i,
          totalBlocks: chunks.length,
        })),
        Number(cfg.summaryTimeoutMs) || 60000,
        'summary-timeout',
      );
    } catch (e) {
      if (e instanceof CompressionFailed) throw e;
      // T013 / D-G2-1：摘要器异常不向响应/日志透传原文（可能含 token/密钥/Authorization/URL query）；
      // 只保留安全类别文本，细节仅进调试日志（经脱敏）。
      throw new CompressionFailed('summarizer-error', 'summary request failed');
    }
    const summary = typeof raw === 'string' ? raw.trim() : '';
    if (!summary) throw new CompressionFailed('empty-summary', 'summarizer returned empty summary');
    const summaryTokens = estimateMessageTokens({ role: 'user', content: summary });
    if (summaryTokens > maxSummaryTokens) {
      throw new CompressionFailed('summary-over-budget', `summary ${summaryTokens} tokens > ${maxSummaryTokens}`);
    }
    prepared.push({ chunk, summary });
  }
  if (prepared.length === 0) return [];
  // 第二阶段（T007-B）：摘要全部就绪后，在同一事务里统一落账；任一冲突/DB 错误整批回滚。
  const created = [];
  ledger.transaction(() => {
    const nowCovered = ledger.coveredRefs(sessionId);
    for (const p of prepared) {
      for (const r of p.chunk.refs) {
        if (nowCovered.has(r)) {
          throw new CompressionRejected('input-overlap', `ref ${r} already covered by ${nowCovered.get(r)}`);
        }
      }
    }
    for (const p of prepared) {
      const block = ledger.createBlock(sessionId, { kind, taskId, generation, refs: p.chunk.refs, summary: p.summary, trigger, classKey });
      created.push(block);
      for (const r of p.chunk.refs) nowCovered.set(r, block.blockId);
    }
  });
  return created;
}

// T017：按 class key（task:<id> / nontask / unassigned）分组压缩切块，不混装；组内再按 maxBlockTokens 切。
// 组按 refs 首次出现顺序处理；单条不可拆由 splitChunks 保留整条（优先级：整条不拆 > 块上限）。
export async function compressRangeByClass({ sessionId, refs, originals, summarizer, ledger, cfg, trigger, classKeyOverride = null, atomicGroups = null }) {
  // T023-D2：同一个工具配对原子组必须归入同一 class key（以组内首个 ref 的归属为准），
  // 否则任务块/非任务块拆分会把调用和结果分到两块。
  const refSet = new Set(refs);
  const groupByRef = new Map();
  for (const g of atomicGroups || []) {
    if (!g) continue;
    const members = refs.filter((r) => g.has(r));
    if (members.length === 0) continue;
    for (const m of members) groupByRef.set(m, members);
  }
  const keyForRef = new Map();
  for (const r of refs) {
    if (keyForRef.has(r)) continue;
    const members = groupByRef.get(r) || [r];
    const row = classKeyOverride ? null : ledger.messageByRef(sessionId, r);
    const key = classKeyOverride || classKeyOfMessageRow(row);
    for (const m of members) if (refSet.has(m)) keyForRef.set(m, key);
  }
  const groups = new Map();
  for (const r of refs) {
    const key = keyForRef.get(r);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }
  const created = [];
  for (const [key, groupRefs] of groups) {
    const isTask = key.startsWith('task:');
    const taskId = isTask ? key.slice(5) : null;
    const kind = isTask ? 'task' : 'nontask';
    let generation = 0;
    if (isTask) {
      const existing = ledger.blocksOfTask(taskId);
      generation = existing.length > 0 ? Math.max(...existing.map((b) => b.generation || 0)) + 1 : 0;
    }
    const blocks = await compressRange({
      sessionId, refs: groupRefs, originals, summarizer, ledger, cfg, trigger, kind, taskId, generation, classKey: key, atomicGroups,
    });
    for (const b of blocks) created.push({ ...b, kind, taskId, generation, classKey: key });
  }
  return created;
}
