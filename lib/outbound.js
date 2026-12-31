// outbound.js — 出站重写：未覆盖消息发原文；活跃块摘要注入一次；已清理任务只注入指针；缓存区不注入（一次性重载除外）。
// D1：未覆盖 ref 列表去重（同内容重复消息只算一个 ref，避免同批压缩撞 coverage UNIQUE）。
// C1 安全降级：块摘要/恢复摘要只在「其全部 ref 都在当前请求消息里」时注入，否则原文照发，防无头会话碰撞串内容。
// T023-D2：工具调用/结果配对原子组——最新 user 原文受保护（同 D2），且其配对成员整组回退原文，
// 避免「摘要 + 单独 raw tool_result」或旧账本把配对拆散后产生 422；输入本身非法配对的请求仍由 gate 422 拒绝。
import { estimateMessagesTokens } from './estimator.js';
import { contentRefOf, refOf } from './refs.js';
import { analyzePairing, analyzeToolGroups } from './pairing.js';

export function buildOutbound(sessionId, messages, ledger, opts = {}) {
  const { consumeRestore = false, now = Date.now() } = opts;
  const covered = ledger.coveredRefs(sessionId);
  const active = ledger.activeBlocks(sessionId);
  const activeById = new Map(active.map((b) => [b.blockId, b]));
  const present = new Set();
  for (const m of messages) {
    const r = refOf(m);
    present.add(r);
    const base = contentRefOf(m);
    if (base !== r) present.add(base); // 兼容旧版本账本（按内容哈希记录）
  }
  const out = [];
  const injectedBlocks = [];
  const uncoveredRefs = [];
  const seenUncovered = new Set();
  const pushUncovered = (ref) => {
    if (seenUncovered.has(ref)) return;
    seenUncovered.add(ref);
    uncoveredRefs.push(ref);
  };
  // D2：当前请求的最新 user 消息受保护——无论它被压缩成 active 块、归档、清理成任务块还是被任务清理覆盖，
  // 出站都必须包含它的原文（逐字）。它不计入 uncoveredRefs（不参与后续压缩目标），
  // 因此既保原文又保持「uncoveredRefs = 需要压缩覆盖的未覆盖 ref」的语义。
  let lastUserIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === 'user') { lastUserIdx = i; break; }
  }
  let coveredRefsSeen = 0;
  // T012：块 refs 损坏（refs_json 不可解析/非数组/空）时绝不注入摘要（空 refs 的 every() 恒真会误注入），
  // 对应消息降级为原文出站；不 pushUncovered（coverage 仍声称已覆盖，压缩会撞 input-overlap）。
  const usableRefs = (block) => (Array.isArray(block.refs) && !block.refsCorrupt && block.refs.length > 0 ? block.refs : null);

  // T023-D2：先算出必须原文出站的 ref 集合（未覆盖 / stale / reopened / 块不可用 / 最新 user），
  // 再在配对原子组上做闭包：组内任一成员必须原文，则整组都原文（旧账本已拆散配对的自动恢复）。
  const rawSet = new Set();
  const staleRefs = new Set();
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    const ref = refOf(m);
    const blockId = covered.get(ref) ?? covered.get(contentRefOf(m));
    if (!blockId) { rawSet.add(ref); continue; }
    const block = activeById.get(blockId);
    if (!block) {
      // 已清理/归档/过期块：默认不再注入（原文也不回）。例外：
      // 1) G3 对账：stale 块不注入摘要，覆盖的消息回原文（不丢内容）；
      // 2) 任务被 reopen 后旧块不回注，但该任务原文要重新回到上下文（cleanTaskReopened 已释放 coverage，
      //    正常走「未覆盖」分支；这里是旧账本/未释放时的安全兜底，不 pushUncovered 以免撞 input-overlap）。
      const row = ledger.blockById(sessionId, blockId);
      if (row && row.status === 'stale') {
        rawSet.add(ref);
        staleRefs.add(ref);
      } else {
        const link = row && row.kind === 'task' && row.taskId ? ledger.getTaskLink(sessionId, row.taskId) : null;
        if (link && link.state === 'reopened' && (row.status === 'cleaned' || row.status === 'archived' || row.status === 'stale')) {
          rawSet.add(ref);
        }
      }
    } else {
      const brefs = usableRefs(block);
      if (!brefs) rawSet.add(ref);
      else if (!brefs.every((r) => present.has(r))) rawSet.add(ref);
    }
  }
  if (lastUserIdx >= 0) rawSet.add(refOf(messages[lastUserIdx]));
  const toolGroups = analyzeToolGroups(messages).groups;
  let expanded = true;
  while (expanded) {
    expanded = false;
    for (const g of toolGroups) {
      let any = false;
      for (const r of g) if (rawSet.has(r)) { any = true; break; }
      if (!any) continue;
      for (const r of g) if (!rawSet.has(r)) { rawSet.add(r); expanded = true; }
    }
  }

  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    const ref = refOf(m);
    const blockId = covered.get(ref) ?? covered.get(contentRefOf(m));
    let pushedVerbatim = false;
    if (rawSet.has(ref)) {
      out.push(m);
      pushedVerbatim = true;
      if (blockId) {
        coveredRefsSeen += 1;
        if (staleRefs.has(ref)) pushUncovered(ref); // G3 对账：stale 回原文且可重新压缩（与原语义一致）
      } else pushUncovered(ref);
    } else if (!blockId) {
      // 理论上不可达（未覆盖已在 rawSet），安全兜底
      out.push(m);
      pushedVerbatim = true;
      pushUncovered(ref);
    } else {
      coveredRefsSeen += 1;
      const block = activeById.get(blockId);
      if (block) {
        const brefs = usableRefs(block);
        if (brefs && brefs.every((r) => present.has(r))) {
          // 块内还有非原文成员时才注入摘要（整块已回退原文则不重复注入）
          if (brefs.some((r) => !rawSet.has(r)) && !injectedBlocks.includes(blockId)) {
            injectedBlocks.push(blockId);
            out.push({
              role: 'user',
              content: `[context-pack · block ${block.blockId} · ${brefs.length} msgs · summary]\n${block.summary}`,
            });
          }
        } else {
          out.push(m);
          pushedVerbatim = true;
        }
      }
      // 否则已清理/归档/过期：不注入（stale/reopened 已进 rawSet）
    }
    if (i === lastUserIdx && !pushedVerbatim) {
      out.push(m);
    }
  }

  // 任务清理指针：已关闭任务只留一条指针（不注入已清理块内容）
  let injectedPointers = 0;
  for (const link of ledger.listTaskLinksBySession(sessionId)) {
    if (link.state === 'closed' || link.state === 'cancelled') {
      const raw = ledger.getAccount(sessionId, `task_pointer:${link.taskId}`);
      if (!raw) continue;
      let p = null;
      try { p = JSON.parse(raw); } catch { p = null; }
      if (!p || !p.taskId) continue;
      const ids = Array.isArray(p.blockIds) ? p.blockIds : [];
      // C1 安全降级：指针所指任务块的 ref 至少有一条在当前请求里才注入，避免碰撞会话互见任务指针。
      // T016 隔离：空 blockIds 指针不注入（需 ref 命中，否则无 task 块时会出现无来源指针）。
      let anyPresent = false;
      for (const bid of ids) {
        const row = ledger.blockById(sessionId, bid);
        if (row && Array.isArray(row.refs) && row.refs.some((r) => present.has(r))) { anyPresent = true; break; }
      }
      if (!anyPresent) continue;
      const stateWord = link.state === 'cancelled' ? '已取消并清理' : '已结束并清理';
      out.push({
        role: 'user',
        content: `[context-pack · task ${p.taskId} ${stateWord} · ${ids.length} 块 · 7 天内可 context_cache_search / context_cache_restore(block_id) 一次性重载：${ids.slice(0, 6).join(', ')}]`,
      });
      injectedPointers += 1;
    }
  }

  // 一次性缓存重载（7 天内）：带标记消息仅在下次出站注入一次
  let restored = null;
  const pendingRaw = ledger.getAccount(sessionId, 'pending_restore');
  if (pendingRaw) {
    let p = null;
    try { p = JSON.parse(pendingRaw); } catch { p = null; }
    if (p && p.blockId && typeof p.summary === 'string') {
      const expired = p.expiresAt ? now >= p.expiresAt : false;
      // T016 隔离：pending_restore 必须带非空 refs 且全部在当前请求里才注入（缺 refs 的旧数据 fail-closed，不注入）。
      const refsOk = Array.isArray(p.refs) && p.refs.length > 0 && p.refs.every((r) => present.has(r));
      if (!expired && refsOk) {
        out.push({
          role: 'user',
          content: `[context-pack · restored ${p.blockId} · one-time reload]\n${p.summary}`,
        });
        restored = p;
      }
    }
  }

  // T023-D2：出站前配对校验。输入本身合法、只是插件改写导致非法时，整请求回退原文出站
  // （不注入块/指针/恢复；不消费 pending_restore），绝不把原本合法的请求 422 掉；
  // 输入本身非法时保留 pairingOk=false 交给 gate fail-closed 422。
  const inputPairing = analyzePairing(messages);
  let pairing = analyzePairing(out);
  let fallbackRaw = false;
  if (!pairing.ok && inputPairing.ok) {
    out.length = 0;
    for (const m of messages) out.push(m);
    injectedBlocks.length = 0;
    injectedPointers = 0;
    restored = null;
    fallbackRaw = true;
    pairing = analyzePairing(out);
  }
  if (consumeRestore && restored && pairing.ok) {
    ledger.setAccount(sessionId, 'pending_restore', null);
    ledger.db.prepare("INSERT INTO block_events (session_id, block_id, type, payload_json, ts) VALUES (?, ?, 'restored', ?, ?)")
      .run(sessionId, restored.blockId, JSON.stringify({ once: true, restoredAt: restored.restoredAt ?? now }), now);
  }

  return {
    messages: out,
    injectedBlocks,
    uncoveredRefs,
    coveredRefsSeen,
    injectedPointers,
    restored,
    estTokens: estimateMessagesTokens(out),
    pairingOk: pairing.ok,
    pairingIssues: pairing.issues,
    fallbackRaw,
  };
}

export function rewriteBody(body, messages) {
  return { ...body, messages };
}
