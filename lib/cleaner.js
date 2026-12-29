// cleaner.js — 清理：任务关闭立即清理（任务块→写缓存→cleaned→指针）、打回、非任务定时 sweep、7 天到期清内容。
// T012：先写缓存成功再改状态（cleaned/archived）；写缓存失败时块保持 active（摘要仍注入，原文不丢、内容可达）。
import { compressRange } from './compress.js';
import { analyzeToolGroups } from './pairing.js';
import { refOf } from './refs.js';
import { writeCacheEntry, cachePurge, DAY_MS } from './cache.js';
import { sanitizeErrorMessage } from './sanitize.js';

function insertEvent(ledger, sessionId, blockId, type, payload, now) {
  ledger.db.prepare('INSERT INTO block_events (session_id, block_id, type, payload_json, ts) VALUES (?, ?, ?, ?, ?)')
    .run(sessionId, blockId, type, JSON.stringify(payload), now);
}

function errText(e) {
  return sanitizeErrorMessage(e);
}

// 任务结束（关闭/取消）：该任务所有会话里未覆盖的原文 → 任务块（kind=task, task_id, generation）→ 写缓存 JSON → cleaned → 指针。
// T023-D2 补修：protectedRefs = 当前请求最新 user 及其工具配对原子组——必须保持原文出站，不进任务块也不清理覆盖它的既有块。
async function cleanTaskEnded({ taskId, terminal, ledger, cfg, dataRoot, originals, summarizer, now = Date.now(), protectedRefs }) {
  const protectedSet = protectedRefs instanceof Set ? protectedRefs : new Set(protectedRefs || []);
  const links = ledger.listTaskLinksByTask(taskId);
  const existing = ledger.blocksOfTask(taskId);
  // T019：任务块可能散落在关联会话里（包括运行期软阈值预切出的 active 任务块）；会话集合取 links ∪ 块所在会话。
  const sessions = Array.from(new Set([
    ...links.map((l) => l.sessionId),
    ...existing.map((b) => b.sessionId).filter(Boolean),
  ]));
  const generation = existing.length > 0 ? Math.max(...existing.map((b) => b.generation || 0)) + 1 : 0;
  const createdBlocks = [];
  const cleanedExistingBlocks = [];
  const pointers = [];
  const errors = [];
  const triggerName = `${terminal}:${taskId}`;
  // T019：terminal 时先枚举该任务已存在的 active 任务块（运行期预切块）→ 写缓存 JSON 成功再 cleanBlock；
  // 写缓存失败保持 active（摘要照常注入、内容不丢）并记 cache_write_failed，由 sweep 恢复路径重试。
  const cleanExisting = (sessionId, phase) => {
    const activeTask = ledger.blocksOfTask(taskId, ['active'])
      .filter((b) => b.sessionId === sessionId)
      .sort((a, b) => (a.createdAt - b.createdAt) || String(a.blockId).localeCompare(String(b.blockId)));
    for (const b of activeTask) {
      const row = ledger.blockById(sessionId, b.blockId);
      // T023-D2：受保护（最新 user + 配对组）的既有 active 块保持不动、不写缓存不置 cleaned，
      // 否则受保护成员被清理后出站会孤立配对；该块摘要仍按 active 注入，配对成员保持可用。
      if (row && Array.isArray(row.refs) && row.refs.some((r) => protectedSet.has(r))) continue;
      try {
        const coldPath = writeCacheEntry(dataRoot, row, cfg, now);
        ledger.setColdPath(sessionId, b.blockId, coldPath);
        const ok = ledger.cleanBlock(sessionId, b.blockId, triggerName);
        if (!ok) continue;
        cleanedExistingBlocks.push({ blockId: b.blockId, sessionId, kind: 'task', taskId, generation: b.generation ?? 0, coldPath, preexisting: true });
      } catch (e) {
        errors.push({ sessionId, blockId: b.blockId, error: errText(e), preexisting: true });
        insertEvent(ledger, sessionId, b.blockId, 'cache_write_failed', { taskId, error: errText(e), phase: `${terminal}-preexisting` }, now);
      }
    }
  };
  for (const sessionId of sessions) {
    ledger.setTaskLink(sessionId, taskId, { state: terminal });
    // 1) 先清理已存在的 active 任务块（含软阈值预切块）
    cleanExisting(sessionId, terminal);
    // 2) 再处理未覆盖消息的新切块
    const msgs = ledger.messagesOf(sessionId).filter((m) => m.taskId === taskId);
    const covered = ledger.coveredRefs(sessionId);
    let uncovered = msgs.filter((m) => !covered.has(m.ref) && !protectedSet.has(m.ref)).map((m) => m.ref);
    if (uncovered.length > 0) {
      const sessionOriginals = typeof originals === 'function' ? originals(sessionId)
        : (originals instanceof Map && originals.get(sessionId) instanceof Map ? originals.get(sessionId) : originals);
      // T023-D2：任务清理压缩也按工具配对原子组处理；配对跨任务/跨覆盖边界/原文缺失时整组跳过（不拆出孤儿）。
      const availMsgs = [];
      for (const m of ledger.messagesOf(sessionId)) {
        const orig = sessionOriginals instanceof Map ? sessionOriginals.get(m.ref) : sessionOriginals?.[m.ref];
        if (orig && refOf(orig) === m.ref) availMsgs.push(orig);
      }
      const { groups } = analyzeToolGroups(availMsgs);
      const uncoveredSet = new Set(uncovered);
      const skip = new Set();
      for (const g of groups) {
        let hasUncovered = false;
        let allUncovered = true;
        for (const r of g) {
          if (uncoveredSet.has(r)) hasUncovered = true;
          else allUncovered = false;
        }
        if (hasUncovered && !allUncovered) {
          for (const r of g) if (uncoveredSet.has(r)) skip.add(r);
        }
      }
      uncovered = uncovered.filter((r) => !skip.has(r));
      if (uncovered.length > 0) {
        try {
          const blocks = await compressRange({
            sessionId, refs: uncovered, originals: sessionOriginals, summarizer, ledger, cfg,
            trigger: triggerName, kind: 'task', taskId, generation, classKey: `task:${taskId}`, atomicGroups: groups,
          });
          for (const b of blocks) {
            // T012：先写缓存成功再 cleanBlock；写缓存失败则保留 active（摘要仍会注入，内容不丢），下次 sweep 重试。
            const row = ledger.blockById(sessionId, b.blockId);
            try {
              const coldPath = writeCacheEntry(dataRoot, row, cfg, now);
              ledger.setColdPath(sessionId, b.blockId, coldPath);
              ledger.cleanBlock(sessionId, b.blockId, triggerName);
              createdBlocks.push({ ...b, sessionId, kind: 'task', taskId, generation, coldPath });
            } catch (e) {
              errors.push({ sessionId, blockId: b.blockId, error: errText(e) });
              insertEvent(ledger, sessionId, b.blockId, 'cache_write_failed', { taskId, error: errText(e), phase: terminal }, now);
            }
          }
        } catch (e) {
          errors.push({ sessionId, error: errText(e) });
          insertEvent(ledger, sessionId, null, 'task_clean_failed', { taskId, error: errText(e) }, now);
        }
      }
    }
    // 指针只列已进缓存（cleaned/archived）的任务块（含预切块与新切块）；写缓存失败仍 active 的块不在指针里（它作为摘要照常注入）
    const blockIds = ledger.blocksOfTask(taskId, ['cleaned', 'archived'])
      .filter((b) => b.sessionId === sessionId).map((b) => b.blockId);
    if (blockIds.length > 0) {
      ledger.setAccount(sessionId, `task_pointer:${taskId}`, JSON.stringify({ taskId, blockIds, at: now, terminal }));
      pointers.push({ sessionId, taskId, blockIds });
    }
    insertEvent(ledger, sessionId, null, terminal, { taskId, blockIds, errors: errors.filter((e) => e.sessionId === sessionId).map((e) => e.error) }, now);
  }
  return { taskId, generation, createdBlocks, cleanedExistingBlocks, pointers, errors };
}

export async function cleanTaskClosed({ taskId, ledger, cfg, dataRoot, originals, summarizer, now = Date.now(), protectedRefs }) {
  return cleanTaskEnded({ taskId, terminal: 'closed', ledger, cfg, dataRoot, originals, summarizer, now, protectedRefs });
}

// T017：task_cancelled（取消/暂停/撤回）→ 清理到缓存并留指针（与 close 同一套机制，terminal=cancelled）。
export async function cleanTaskCancelled({ taskId, ledger, cfg, dataRoot, originals, summarizer, now = Date.now(), protectedRefs }) {
  return cleanTaskEnded({ taskId, terminal: 'cancelled', ledger, cfg, dataRoot, originals, summarizer, now, protectedRefs });
}

// 打回：状态回到 reopened；旧块保持 cleaned（不回注）；释放旧块 coverage，使该任务原文重新成为未覆盖消息
// （重新可压缩；超阈值时不会因 coverage 冲突拒绝 500）；下次关闭 generation+1。
export function cleanTaskReopened({ taskId, ledger, now = Date.now() }) {
  const links = ledger.listTaskLinksByTask(taskId);
  for (const l of links) {
    ledger.setTaskLink(l.sessionId, taskId, { state: 'reopened' });
    const released = [];
    const blocks = ledger.blocksOfTask(taskId).filter((b) => b.sessionId === l.sessionId && b.status !== 'active');
    for (const b of blocks) {
      const n = ledger.releaseCoverage(l.sessionId, b.blockId);
      if (n > 0) {
        released.push({ blockId: b.blockId, refs: n });
        insertEvent(ledger, l.sessionId, b.blockId, 'coverage_released', { taskId, reason: 'task_reopened', refs: n }, now);
      }
    }
    insertEvent(ledger, l.sessionId, null, 'task_reopened', { taskId, released }, now);
  }
  return { taskId, sessions: links.map((l) => l.sessionId) };
}

// 非任务定时清理（T4）：active nontask > 20 → 最老 archived；超 30 天过期；最近 2 块与未覆盖尾部保留；写缓存；clean_runs 记录。
export function sweepNontask({ ledger, cfg = {}, dataRoot, now = Date.now() }) {
  const nt = cfg.nontask || {};
  const maxActive = Number(nt.maxActiveBlocks ?? 20);
  const keepDays = Number(nt.keepDays ?? 30);
  const keepRecent = Number(nt.keepRecentBlocks ?? 2);
  const budgetTokens = Number(nt.budgetTokens ?? 78643);
  const archived = [];
  const budgetArchived = [];
  const expired = [];
  const cachePurged = [];
  const cacheWriteFailed = [];
  const recovered = [];
  let sessions = ledger.listAllSessions();
  if (sessions.length === 0) sessions = [null];
  const recordFail = (sessionId, blockId, phase, taskId, e) => {
    cacheWriteFailed.push({ sessionId, blockId, error: errText(e) });
    insertEvent(ledger, sessionId, blockId, 'cache_write_failed', { phase, taskId: taskId ?? null, error: errText(e) }, now);
  };
  for (const sessionId of sessions) {
    // 0) 恢复：已关闭任务但之前写缓存失败而保留 active 的任务块 → 重试写缓存再 cleaned
    const activeAll = sessionId ? ledger.blocksOf(sessionId, ['active']) : ledger.listAllBlocks(['active']);
    for (const b of activeAll.filter((x) => x.kind === 'task')) {
      const link = b.taskId ? ledger.getTaskLink(b.sessionId, b.taskId) : null;
      if (!link || (link.state !== 'closed' && link.state !== 'cancelled')) continue;
      try {
        const row = ledger.blockById(b.sessionId, b.blockId);
        const coldPath = writeCacheEntry(dataRoot, row, cfg, now);
        ledger.setColdPath(b.sessionId, b.blockId, coldPath);
        ledger.cleanBlock(b.sessionId, b.blockId, 'sweep-task-recover');
        const ids = ledger.blocksOfTask(b.taskId, ['cleaned', 'archived'])
          .filter((x) => x.sessionId === b.sessionId).map((x) => x.blockId);
        if (ids.length > 0) ledger.setAccount(b.sessionId, `task_pointer:${b.taskId}`, JSON.stringify({ taskId: b.taskId, blockIds: ids, at: now }));
        recovered.push(b.blockId);
      } catch (e) {
        recordFail(b.sessionId, b.blockId, 'task-recover', b.taskId, e);
      }
    }
    const activeNt = (sessionId
      ? ledger.blocksOf(sessionId, ['active'])
      : ledger.listAllBlocks(['active'])).filter((b) => b.kind === 'nontask')
      .sort((a, b) => a.createdAt - b.createdAt || String(a.blockId).localeCompare(String(b.blockId)));
    // 1) 最近 keepRecent 块受保护，不参与任何淘汰
    const protectedIds = new Set(activeNt.slice(Math.max(0, activeNt.length - keepRecent)).map((b) => b.blockId));
    const candidates = activeNt.filter((b) => !protectedIds.has(b.blockId));
    const toArchive = new Map(); // blockId -> trigger
    // 2) 超 30 天过期
    const cutoff = now - keepDays * DAY_MS;
    for (const b of candidates) {
      if (b.createdAt < cutoff) toArchive.set(b.blockId, 'sweep-expired');
    }
    // 3) active 数量超上限：最老的先淘汰（未在 toArchive 中的）
    const remainAfterExpire = candidates.filter((b) => !toArchive.has(b.blockId));
    const overCount = (activeNt.length - toArchive.size) - maxActive;
    if (overCount > 0) {
      for (const b of remainAfterExpire.slice(0, overCount)) toArchive.set(b.blockId, 'sweep-cap');
    }
    // 4) 非任务预算：剩余候选的摘要 token 合计超预算则按最老淘汰
    let remaining = candidates.filter((b) => !toArchive.has(b.blockId));
    const protectedTokens = activeNt.filter((b) => protectedIds.has(b.blockId)).reduce((s, b) => s + (b.summaryTokens || 0), 0);
    let total = protectedTokens + remaining.reduce((s, b) => s + (b.summaryTokens || 0), 0);
    for (const b of remaining) {
      if (total <= budgetTokens) break;
      toArchive.set(b.blockId, 'sweep-budget');
      total -= (b.summaryTokens || 0);
    }
    // 执行归档（T012：先写缓存成功再 archiveBlock；写缓存失败则保持 active，不丢内容、不吞原文）
    for (const b of candidates) {
      const trigger = toArchive.get(b.blockId);
      if (!trigger) continue;
      const row = ledger.blockById(b.sessionId, b.blockId);
      let coldPath;
      try {
        coldPath = writeCacheEntry(dataRoot, row, cfg, now);
      } catch (e) {
        recordFail(b.sessionId, b.blockId, 'sweep-archive', b.taskId, e);
        continue;
      }
      const ok = ledger.archiveBlock(b.sessionId, b.blockId, trigger);
      if (!ok) continue;
      ledger.setColdPath(b.sessionId, b.blockId, coldPath);
      archived.push(b.blockId);
      if (trigger === 'sweep-expired') expired.push(b.blockId);
      if (trigger === 'sweep-budget') budgetArchived.push(b.blockId);
    }
    // 5) 缓存 7 天到期清理（删内容留元数据）+ 补齐 cleaned/archived 缺缓存文件的块
    const purged = cachePurge({ dataRoot, ledger, cfg, now });
    cachePurged.push(...purged.removed);
    for (const row of ledger.uncapturedCacheRows().filter((r) => r.sessionId === sessionId)) {
      const base = row.archivedAt ?? row.cleanedAt ?? row.createdAt;
      if (now - base >= Number(cfg.cacheRetentionDays ?? cfg.taskBlockColdRetentionDays ?? 7) * DAY_MS) continue;
      try {
        const coldPath = writeCacheEntry(dataRoot, row, cfg, now);
        ledger.setColdPath(row.sessionId, row.blockId, coldPath);
      } catch (e) {
        recordFail(row.sessionId, row.blockId, 'sweep-backfill', row.taskId, e);
      }
    }
    // 6) clean_runs 记录（per session；无会话时记全局）
    const detail = {
      archived: archived.length, expired: expired.length, budgetArchived: budgetArchived.length,
      cachePurged: cachePurged.length, recovered: recovered.length, cacheWriteFailed: cacheWriteFailed.length,
      keepRecent, maxActive, keepDays, budgetTokens,
    };
    ledger.recordCleanRun(sessionId, 'sweep', detail);
  }
  return { archived, expired, budgetArchived, cachePurged, recovered, cacheWriteFailed };
}

// 节拍器：24h 或 200 轮任一触发（v2 §5.3）。
export function tickCleaner({ ledger, cfg = {}, dataRoot, sessionId = null, now = Date.now() }) {
  const nt = cfg.nontask || {};
  const tickMs = Number(nt.tickMs ?? cfg.tickMs ?? 86400000);
  const tickTurns = Number(nt.tickTurns ?? cfg.tickTurns ?? 200);
  const scope = sessionId || '*';
  const accountKey = 'turn_counter';
  const lastRaw = ledger.getAccount(scope, 'last_sweep_at');
  if (lastRaw == null) {
    // 首次见到该会话：登记节拍起点，本轮不 sweep
    ledger.setAccount(scope, 'last_sweep_at', now);
    ledger.setAccount(scope, accountKey, 0);
    return { ran: false, turns: 0, nextDueAt: now + tickMs };
  }
  const turns = Number(ledger.getAccount(scope, accountKey) ?? 0) + 1;
  ledger.setAccount(scope, accountKey, turns);
  const lastSweepAt = Number(lastRaw);
  const dueByTime = now - lastSweepAt >= tickMs;
  const dueByTurns = turns >= tickTurns;
  if (!dueByTime && !dueByTurns) return { ran: false, turns, nextDueAt: lastSweepAt + tickMs };
  const result = sweepNontask({ ledger, cfg, dataRoot, now });
  ledger.setAccount(scope, 'last_sweep_at', now);
  ledger.setAccount(scope, accountKey, 0);
  return { ran: true, turns, ...result };
}
