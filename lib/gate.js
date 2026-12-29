// gate.js — 硬门：软阈值软压保尾部；超硬预算强压+归档 keepRecentBlocks 后仍超才 422；摘要不可用 fail-closed。
import { compressRangeByClass, CompressionRejected } from './compress.js';
import { buildOutbound, rewriteBody } from './outbound.js';
import { estimateBodyOverhead } from './estimator.js';
import { writeBackMessages } from './protocol.js';
import { refOf } from './refs.js';
import { sanitizeErrorDetail } from './sanitize.js';

export const KEEP_TAIL_REFS = 4;

function settleRestore(sessionId, ledger, out, now = Date.now()) {
  if (!out.restored) return;
  ledger.setAccount(sessionId, 'pending_restore', null);
  ledger.db.prepare("INSERT INTO block_events (session_id, block_id, type, payload_json, ts) VALUES (?, ?, 'restored', ?, ?)")
    .run(sessionId, out.restored.blockId, JSON.stringify({ once: true, restoredAt: out.restored.restoredAt ?? now }), now);
}

export async function preflight({ sessionId, body, originals, ledger, cfg, summarizer, log, adapter }) {
  const B = Number(cfg.hardBudgetTokens);
  const T = Number(cfg.softThresholdTokens);
  // T012：messages 之外的固定开销（anthropic top-level system / responses instructions / tools/tool_choice）
  // 也计入硬门估算（此前漏计会低估真实 token）。
  const overheadTokens = estimateBodyOverhead(body);
  const writeOut = (out) => (adapter ? writeBackMessages(body, out.messages, adapter) : rewriteBody(body, out.messages));
  const reject = (reason, status, detail) => {
    // T013 / D-G2-1：reject 的 detail 在写事件、写日志、回响应前统一脱敏（凭据/token/URL query 一律掩码）。
    const safeDetail = sanitizeErrorDetail(detail);
    ledger.recordRejected(sessionId, { reason, status, overheadTokens, ...safeDetail });
    if (log) log({ event: 'reject', sessionId, reason, status, overheadTokens, ...safeDetail });
    return { action: 'reject', reason, status, detail: safeDetail };
  };

  let out = buildOutbound(sessionId, body.messages, ledger);
  let total = out.estTokens + overheadTokens;
  if (total <= T) {
    settleRestore(sessionId, ledger, out);
    return { action: 'send', body: writeOut(out), detail: { estTokens: total, overheadTokens, softThreshold: T, compressedBlocks: 0, archivedBlocks: 0 } };
  }

  // D2：当前请求最新 user 消息不参与任何压缩/归档目标（始终原文出站；见 outbound.js）。
  const latestUserMsg = [...body.messages].reverse().find((m) => m && m.role === 'user');
  const latestUserRef = latestUserMsg ? refOf(latestUserMsg) : null;

  // ② 超软阈值：软压最老未覆盖、保尾部 KEEP_TAIL_REFS 条
  const tailRefs = new Set(out.uncoveredRefs.slice(-KEEP_TAIL_REFS));
  const targets = out.uncoveredRefs.filter((r) => !tailRefs.has(r) && r !== latestUserRef);
  let compressed = 0;
  if (targets.length > 0) {
    try {
      const blocks = await compressRangeByClass({ sessionId, refs: targets, originals, summarizer, ledger, cfg, trigger: 'soft-threshold' });
      compressed += blocks.length;
    } catch (e) {
      if (e instanceof CompressionRejected) return reject('compression-rejected', 500, { code: e.code, message: e.message });
      return reject('compression-failed', 500, { code: e?.code ?? 'error', message: String(e?.message || e) });
    }
  }
  out = buildOutbound(sessionId, body.messages, ledger);
  total = out.estTokens + overheadTokens;
  if (total <= T) {
    settleRestore(sessionId, ledger, out);
    return { action: 'send', body: writeOut(out), detail: { estTokens: total, overheadTokens, softThreshold: T, compressedBlocks: compressed, archivedBlocks: 0 } };
  }

  // ③ 仍超硬预算：记录 clean_run → 强压剩余未覆盖 → 归档最老 active
  let archived = 0;
  if (total > B) {
    ledger.recordCleanRun(sessionId, 'budget_gate', { estTokens: total, hardBudget: B, trigger: 'hard-budget' });
    const hardTargets = out.uncoveredRefs.filter((r) => r !== latestUserRef);
    if (hardTargets.length > 0) {
      try {
        const blocks = await compressRangeByClass({ sessionId, refs: hardTargets, originals, summarizer, ledger, cfg, trigger: 'budget-gate' });
        compressed += blocks.length;
      } catch (e) {
        if (e instanceof CompressionRejected) return reject('compression-rejected', 500, { code: e.code, message: e.message });
        return reject('compression-failed', 500, { code: e?.code ?? 'error', message: String(e?.message || e) });
      }
    }
    out = buildOutbound(sessionId, body.messages, ledger);
    total = out.estTokens + overheadTokens;
    const keepRecent = Number(cfg.nontask?.keepRecentBlocks ?? 2);
    while (total > B) {
      // T016 隔离：硬门归档只动 nontask 块，不归档 task 块（任务块由任务生命周期/清理管理）；
      // nontask 活跃数不超过最近保留数时不再归档，仍超则 422 fail-closed。
      const activeNontask = ledger.activeBlocks(sessionId).filter((b) => b.kind === 'nontask');
      if (activeNontask.length <= keepRecent) break;
      const victim = activeNontask[0];
      if (!victim || !ledger.archiveBlock(sessionId, victim.blockId, 'budget-gate')) break;
      archived += 1;
      out = buildOutbound(sessionId, body.messages, ledger);
      total = out.estTokens + overheadTokens;
    }
    if (total > B) {
      return reject('over-budget', 422, {
        estTokens: total, B, T, hardBudget: B, softThreshold: T, compressedBlocks: compressed,
        archivedBlocks: archived, excess: total - B,
        message: `estimate ${total} tokens exceeds hard budget ${B} after forced compression`,
      });
    }
  }

  settleRestore(sessionId, ledger, out);
  return {
    action: 'send',
    body: writeOut(out),
    detail: { estTokens: total, overheadTokens, B, T, softThreshold: T, hardBudget: B, compressedBlocks: compressed, archivedBlocks: archived },
  };
}
