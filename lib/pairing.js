// pairing.js — 工具调用/工具结果配对分析与原子组（T023）
// 覆盖三类协议形态：openai chat（tool_calls + role:tool）、anthropic content（tool_use/tool_result）、
// responses（__rawItem function_call/function_call_output）。
// 目标：压缩边界不得拆散配对；出站前可校验，发现问题 fail-closed。
import { refOf } from './refs.js';

function str(v) {
  return v == null ? '' : String(v);
}

function describeMessage(m) {
  const calls = [];
  const results = [];
  if (!m || typeof m !== 'object') return { calls, results };
  if (Array.isArray(m.tool_calls)) {
    for (const tc of m.tool_calls) {
      if (tc && typeof tc === 'object') calls.push({ id: str(tc.id), style: 'chat' });
    }
  }
  if (Array.isArray(m.content)) {
    for (const p of m.content) {
      if (!p || typeof p !== 'object') continue;
      if (p.type === 'tool_use' || p.type === 'function_call' || p.type === 'server_tool_use') {
        calls.push({ id: str(p.id ?? p.tool_use_id ?? p.call_id), style: 'content', type: p.type });
      } else if (p.type === 'tool_result' || p.type === 'function_call_output' || p.type === 'mcp_tool_result') {
        results.push({ id: str(p.tool_use_id ?? p.call_id ?? p.id), style: 'content', type: p.type });
      }
    }
  }
  if (m.role === 'tool' && m.tool_call_id != null) {
    results.push({ id: str(m.tool_call_id), style: 'chat' });
  }
  if (m.__rawItem && typeof m.__rawItem === 'object') {
    const r = m.__rawItem;
    if (r.type === 'function_call' || r.type === 'custom_tool_call') {
      calls.push({ id: str(r.call_id ?? r.id), style: 'raw', type: r.type });
    } else if (r.type === 'function_call_output' || r.type === 'custom_tool_call_output') {
      results.push({ id: str(r.call_id ?? r.id), style: 'raw', type: r.type });
    } else if (r.type === 'tool_use') {
      calls.push({ id: str(r.id), style: 'raw', type: r.type });
    } else if (r.type === 'tool_result') {
      results.push({ id: str(r.tool_use_id ?? r.id), style: 'raw', type: r.type });
    }
  }
  return { calls, results };
}

function pushIssue(issues, kind, index, detail) {
  issues.push({ kind, index, detail: detail || undefined });
}

/**
 * 校验消息序列中的工具调用配对。
 * 返回 { ok, issues, groups }；issues 为空即没有孤儿/未知/重复/缺失 id。
 */
export function analyzePairing(messages) {
  const list = Array.isArray(messages) ? messages : [];
  const desc = list.map((m) => describeMessage(m));
  const issues = [];

  // chat：assistant.tool_calls 后跟若干 role:tool
  let pending = null; // { ids:Set, outputs:Set, index }
  const closePending = () => {
    if (!pending) return;
    for (const id of pending.ids) {
      if (!pending.outputs.has(id)) pushIssue(issues, 'orphan-tool-use', pending.index, id);
    }
    pending = null;
  };
  for (let i = 0; i < desc.length; i++) {
    const d = desc[i];
    const chatCalls = d.calls.filter((c) => c.style === 'chat');
    const chatResults = d.results.filter((r) => r.style === 'chat');
    if (pending) {
      if (chatCalls.length === 0 && chatResults.length > 0) {
        for (const r of chatResults) {
          if (!r.id) pushIssue(issues, 'missing-tool-id', i);
          else if (!pending.ids.has(r.id)) pushIssue(issues, 'orphan-tool-result', i, r.id);
          else if (pending.outputs.has(r.id)) pushIssue(issues, 'duplicate-tool-result', i, r.id);
          else pending.outputs.add(r.id);
        }
        continue;
      }
      closePending();
    }
    if (chatCalls.length > 0) {
      if (chatResults.length > 0) {
        for (const r of chatResults) pushIssue(issues, 'orphan-tool-result', i, r.id);
      }
      pending = { ids: new Set(), outputs: new Set(), index: i };
      for (const c of chatCalls) {
        if (!c.id) pushIssue(issues, 'missing-tool-id', i);
        else if (pending.ids.has(c.id)) pushIssue(issues, 'duplicate-tool-use', i, c.id);
        else pending.ids.add(c.id);
      }
    } else if (chatResults.length > 0) {
      // 没有前置 pending：孤儿结果（除非它属于上一段 pending，上面已 continue）
      for (const r of chatResults) pushIssue(issues, 'orphan-tool-result', i, r.id);
    }
  }
  closePending();

  // content（anthropic）：assistant tool_use 后紧跟 user tool_result
  for (let i = 0; i < desc.length; i++) {
    const d = desc[i];
    const contentCalls = d.calls.filter((c) => c.style === 'content');
    const contentResults = d.results.filter((r) => r.style === 'content');
    if (contentCalls.length > 0) {
      const callIds = new Set();
      for (const c of contentCalls) {
        if (!c.id) pushIssue(issues, 'missing-tool-id', i);
        else if (callIds.has(c.id)) pushIssue(issues, 'duplicate-tool-use', i, c.id);
        else callIds.add(c.id);
      }
      // 同一消息内同时出现 result 不合法
      for (const r of contentResults) pushIssue(issues, 'orphan-tool-result', i, r.id);
      const next = desc[i + 1];
      const nextResults = next ? next.results.filter((r) => r.style === 'content') : [];
      const nextResultIds = new Set();
      for (const r of nextResults) {
        if (!r.id) pushIssue(issues, 'missing-tool-id', i + 1);
        else if (!callIds.has(r.id)) pushIssue(issues, 'orphan-tool-result', i + 1, r.id);
        else if (nextResultIds.has(r.id)) pushIssue(issues, 'duplicate-tool-result', i + 1, r.id);
        else nextResultIds.add(r.id);
      }
      for (const id of callIds) {
        if (!nextResultIds.has(id)) pushIssue(issues, 'orphan-tool-use', i, id);
      }
    } else if (contentResults.length > 0) {
      const prev = i > 0 ? desc[i - 1].calls.filter((c) => c.style === 'content') : [];
      const prevIds = new Set(prev.map((c) => c.id));
      for (const r of contentResults) {
        if (!r.id) pushIssue(issues, 'missing-tool-id', i);
        else if (!prevIds.has(r.id)) pushIssue(issues, 'orphan-tool-result', i, r.id);
      }
    }
  }

  // raw（responses function_call / function_call_output）
  for (let i = 0; i < desc.length; ) {
    const d = desc[i];
    const rawCalls = d.calls.filter((c) => c.style === 'raw');
    const rawResults = d.results.filter((r) => r.style === 'raw');
    if (rawCalls.length > 0) {
      const calls = [];
      let j = i;
      // 连续调用消息
      while (j < desc.length) {
        const cj = desc[j].calls.filter((c) => c.style === 'raw');
        const rj = desc[j].results.filter((r) => r.style === 'raw');
        if (cj.length > 0 && rj.length === 0 && desc[j].calls.length === cj.length && desc[j].results.length === 0) {
          for (const c of cj) calls.push({ id: c.id, index: j });
          j++;
          continue;
        }
        break;
      }
      // 连续结果消息
      const outputs = new Map();
      while (j < desc.length) {
        const rj = desc[j].results.filter((r) => r.style === 'raw');
        const cj = desc[j].calls;
        if (rj.length > 0 && cj.length === 0 && desc[j].results.length === rj.length) {
          for (const r of rj) {
            if (!outputs.has(r.id)) outputs.set(r.id, []);
            outputs.get(r.id).push(j);
          }
          j++;
          continue;
        }
        break;
      }
      const callIds = new Set();
      for (const c of calls) {
        if (!c.id) pushIssue(issues, 'missing-tool-id', c.index);
        else if (callIds.has(c.id)) pushIssue(issues, 'duplicate-tool-use', c.index, c.id);
        else callIds.add(c.id);
      }
      for (const [id, idxs] of outputs) {
        if (!id) { for (const x of idxs) pushIssue(issues, 'missing-tool-id', x); continue; }
        if (!callIds.has(id)) { for (const x of idxs) pushIssue(issues, 'orphan-tool-result', x, id); continue; }
        if (idxs.length > 1) for (const x of idxs) pushIssue(issues, 'duplicate-tool-result', x, id);
      }
      for (const id of callIds) {
        if (!outputs.has(id)) pushIssue(issues, 'orphan-tool-use', calls.find((c) => c.id === id).index, id);
      }
      i = j;
      continue;
    }
    if (rawResults.length > 0) {
      for (const r of rawResults) pushIssue(issues, 'orphan-tool-result', i, r.id);
    }
    i++;
  }

  return { ok: issues.length === 0, issues, groups: analyzeToolGroups(messages).groups };
}

/**
 * 计算工具调用配对的原子组（ref 集合）。
 * 返回 { groups: Set<ref>[], byRef: Map<ref, Set<ref>> }。
 * 分析只基于当前消息列表本身；不完整/孤儿的配对也会被归组（让调用方整组处理或拒绝）。
 */
export function analyzeToolGroups(messages) {
  const list = Array.isArray(messages) ? messages : [];
  const desc = list.map((m) => describeMessage(m));
  const refs = list.map((m) => (m && typeof m === 'object' ? refOf(m) : null));
  const edges = [];

  // content：assistant tool_use at i ↔ 下一条 user tool_result at i+1
  for (let i = 0; i < desc.length; i++) {
    const contentCalls = desc[i].calls.filter((c) => c.style === 'content');
    if (contentCalls.length === 0) continue;
    const next = desc[i + 1];
    if (!next) continue;
    const nextResults = next.results.filter((r) => r.style === 'content');
    const nextCalls = next.calls.filter((c) => c.style === 'content');
    if (nextCalls.length > 0 || nextResults.length === 0) continue;
    const ids = new Set(contentCalls.map((c) => c.id).filter(Boolean));
    if (nextResults.some((r) => ids.has(r.id))) edges.push([i, i + 1]);
  }

  // chat：assistant tool_calls at i ↔ 后续若干 role:tool
  for (let i = 0; i < desc.length; i++) {
    const chatCalls = desc[i].calls.filter((c) => c.style === 'chat');
    if (chatCalls.length === 0 || desc[i].results.length > 0) continue;
    const ids = new Set(chatCalls.map((c) => c.id).filter(Boolean));
    const members = [i];
    let j = i + 1;
    while (j < desc.length) {
      const d = desc[j];
      const chatResults = d.results.filter((r) => r.style === 'chat');
      if (chatResults.length > 0 && d.calls.length === 0) {
        if (ids.size === 0 || chatResults.some((r) => ids.has(r.id))) members.push(j);
        j++;
        continue;
      }
      break;
    }
    if (members.length > 1) edges.push(members);
  }

  // raw：连续 function_call ↔ 连续 function_call_output
  for (let i = 0; i < desc.length; ) {
    const rawCalls = desc[i].calls.filter((c) => c.style === 'raw');
    if (rawCalls.length === 0 || desc[i].results.length > 0) { i++; continue; }
    const members = [];
    const callIds = new Set();
    let j = i;
    while (j < desc.length) {
      const cj = desc[j].calls.filter((c) => c.style === 'raw');
      const rj = desc[j].results.filter((r) => r.style === 'raw');
      if (cj.length > 0 && rj.length === 0 && desc[j].calls.length === cj.length && desc[j].results.length === 0) {
        for (const c of cj) { if (c.id) callIds.add(c.id); members.push(j); }
        j++;
        continue;
      }
      break;
    }
    const outRows = [];
    while (j < desc.length) {
      const rj = desc[j].results.filter((r) => r.style === 'raw');
      if (rj.length > 0 && desc[j].calls.length === 0 && desc[j].results.length === rj.length &&
          (callIds.size === 0 || rj.some((r) => callIds.has(r.id)))) {
        members.push(j);
        outRows.push(j);
        j++;
        continue;
      }
      break;
    }
    if (outRows.length > 0 && members.length > 1) edges.push(members);
    i = j;
  }

  // union-find over indices
  const parent = list.map((_, i) => i);
  const find = (x) => {
    let r = x;
    while (parent[r] !== r) r = parent[r];
    while (parent[x] !== r) { const nx = parent[x]; parent[x] = r; x = nx; }
    return r;
  };
  const union = (a, b) => { const ra = find(a), rb = find(b); if (ra !== rb) parent[rb] = ra; };
  for (const members of edges) {
    for (let k = 1; k < members.length; k++) union(members[0], members[k]);
  }
  const groups = [];
  const byRoot = new Map();
  for (let i = 0; i < list.length; i++) {
    const r = find(i);
    if (!byRoot.has(r)) byRoot.set(r, new Set());
    if (refs[i]) byRoot.get(r).add(refs[i]);
  }
  const byRef = new Map();
  for (const set of byRoot.values()) {
    if (set.size <= 1) continue;
    const arr = Array.from(set);
    groups.push(set);
    for (const ref of arr) byRef.set(ref, set);
  }
  return { groups, byRef };
}

/**
 * 给定有序 ref 列表与原子组，返回选中（按原顺序）的 ref 列表。
 * allowed: Set 允许选中的 ref；若一个组有任何成员不在 allowed，则整组跳过（不拆组）。
 */
export function selectAtomicRefs(orderedRefs, allowed, atomicGroups) {
  const byRef = new Map();
  for (const g of atomicGroups || []) {
    if (!g) continue;
    for (const r of g) byRef.set(r, g);
  }
  const allowedSet = allowed instanceof Set ? allowed : new Set(allowed || []);
  const chosen = new Set();
  for (const r of orderedRefs) {
    if (!allowedSet.has(r)) continue;
    const g = byRef.get(r);
    if (!g) { chosen.add(r); continue; }
    let allAllowed = true;
    for (const x of g) if (!allowedSet.has(x)) { allAllowed = false; break; }
    if (allAllowed) for (const x of g) chosen.add(x);
  }
  return orderedRefs.filter((r) => chosen.has(r));
}
