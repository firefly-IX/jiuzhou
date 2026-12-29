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

export function splitChunks(messages, refs, maxBlockTokens) {
  const chunks = [];
  let cur = [];
  let curRefs = [];
  let curTokens = 0;
  for (let i = 0; i < messages.length; i++) {
    const t = estimateMessageTokens(messages[i]);
    if (cur.length > 0 && curTokens + t > maxBlockTokens) {
      chunks.push({ messages: cur, refs: curRefs, estTokens: curTokens, tokens: curTokens });
      cur = [];
      curRefs = [];
      curTokens = 0;
    }
    cur.push(messages[i]);
    curRefs.push(refs[i]);
    curTokens += t;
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

export async function compressRange({ sessionId, refs, originals, summarizer, ledger, cfg, trigger, kind = 'nontask', taskId = null, generation = 0, classKey = null }) {
  const sum = requireSummarizer(summarizer);
  const input = buildCompressionInput({ sessionId, refs, originals, ledger });
  const chunks = splitChunks(input.messages, input.refs, Math.max(1, Number(cfg.maxBlockTokens) || 60000));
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
export async function compressRangeByClass({ sessionId, refs, originals, summarizer, ledger, cfg, trigger, classKeyOverride = null }) {
  const groups = new Map();
  for (const r of refs) {
    const row = classKeyOverride ? null : ledger.messageByRef(sessionId, r);
    const key = classKeyOverride || classKeyOfMessageRow(row);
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
      sessionId, refs: groupRefs, originals, summarizer, ledger, cfg, trigger, kind, taskId, generation, classKey: key,
    });
    for (const b of blocks) created.push({ ...b, kind, taskId, generation, classKey: key });
  }
  return created;
}
