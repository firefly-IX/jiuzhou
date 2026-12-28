// p1-scenarios.mjs — G2 场景（T2 任务归属 / T3 任务完成清理 / T4 非任务定时清理），供 p1.test.mjs 与 qa-p1.mjs 复用。
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { existsSync, readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { openLedger } from '../lib/ledger.js';
import { loadConfig } from '../lib/config.js';
import { refOf, textOfContent } from '../lib/refs.js';
import { attributeMessages } from '../lib/classifier.js';
import { consumeTaskEvents } from '../lib/events.js';
import { cleanTaskClosed, cleanTaskReopened, sweepNontask, tickCleaner } from '../lib/cleaner.js';
import { cacheSearch, cacheRestore, cachePurge, DAY_MS } from '../lib/cache.js';
import { buildOutbound } from '../lib/outbound.js';
import { contextSearch, contextCacheSearch } from '../lib/tools.js';
import { preflight } from '../lib/gate.js';
import { msg } from './helpers.mjs';

export function p1Config(overrides = {}) {
  return loadConfig({
    enabled: true,
    maxBlockTokens: 200,
    summaryBudgetRatio: 0.1,
    maxSummaryTokens: 400,
    summaryTimeoutMs: 2000,
    nontask: { budgetTokens: 100000, maxActiveBlocks: 20, keepDays: 30, keepRecentBlocks: 2, tickMs: 86400000, tickTurns: 200 },
    ...overrides,
  });
}

export function simpleSummarizer(calls) {
  return async ({ texts, budgetTokens }) => {
    if (calls) calls.push({ count: texts.length, budgetTokens });
    const s = `摘要(${texts.length}条): ` + texts.map((t) => t.text.slice(0, 8)).join(' | ');
    return s.slice(0, Math.max(24, Math.floor((budgetTokens || 30) * 1.2)));
  };
}

function originalsOf(messages) {
  const m = new Map();
  for (const x of messages) m.set(refOf(x), x);
  return m;
}

// T2：任务归属（派活→工具→回报→验收；打回 reopened；无信号 unassigned；跨两会话同 task_id）
export async function runT2({ root }) {
  const cfg = p1Config();
  const ledger = openLedger(join(root, 'T2'));
  try {
    const s1 = 'sess-t2-a';
    const m1 = msg('user', '[dsh-master 消息] 派活：T002（示例任务）');
    const m2 = msg('assistant', '开始干活');
    m2.tool_calls = [{ function: { name: 'master_report', arguments: JSON.stringify({ task: 'T002', state: '进展', action: '开始' }) } }];
    const m3 = msg('user', '验收：T002 通过（任务完成）');
    const msgs = [m1, m2, m3];
    const attr = attributeMessages({ sessionId: s1, messages: msgs, ledger });
    const refs = msgs.map(refOf);
    const m1Row = ledger.messageByRef(s1, refs[0]);
    const m2Row = ledger.messageByRef(s1, refs[1]);
    const m3Row = ledger.messageByRef(s1, refs[2]);
    assert.equal(m1Row.taskId, 'T002'); assert.equal(m1Row.attribution, 'dispatch');
    assert.equal(m2Row.taskId, 'T002'); assert.equal(m2Row.attribution, 'tool-param');
    assert.equal(m3Row.taskId, 'T002'); assert.equal(m3Row.attribution, 'message-parse');
    assert.deepEqual(attr.events.map((e) => e.event), ['task_started', 'task_report', 'task_closed']);
    assert.equal(ledger.getTaskLink(s1, 'T002').state, 'closed');

    // 任务关闭 → 清理出任务块（首代 generation=0）
    const originals = originalsOf(msgs);
    const closeRes = await cleanTaskClosed({ taskId: 'T002', ledger, cfg, dataRoot: join(root, 'T2'), originals: () => originals, summarizer: simpleSummarizer() });
    assert.ok(closeRes.createdBlocks.length >= 1, '任务块已生成: ' + JSON.stringify(closeRes.errors));
    assert.equal(closeRes.generation, 0);

    // 打回 → reopened（旧块不回注、原文重新出现）
    const m4 = msg('user', '打回：T002 返工');
    const attr2 = attributeMessages({ sessionId: s1, messages: [m4], ledger });
    assert.equal(attr2.events[0].event, 'task_reopened');
    assert.equal(ledger.getTaskLink(s1, 'T002').state, 'reopened');
    const cleanTaskReopenedRes = cleanTaskReopened({ taskId: 'T002', ledger });
    assert.equal(cleanTaskReopenedRes.sessions.length, 1);
    assert.equal(ledger.getTaskLink(s1, 'T002').state, 'reopened');
    const outAfterReopen = buildOutbound(s1, [...msgs, m4], ledger);
    const outText = JSON.stringify(outAfterReopen.messages);
    assert.ok(!/· block /.test(outText), '旧任务块不回注');
    assert.ok(outAfterReopen.uncoveredRefs.length > 0, '原文重新出现');
    assert.ok(outText.includes('开始干活') || outText.includes('T002'), '原文回到出站');

    // 再次验收 → 再次清理：generation+1（只压新一轮未覆盖消息）
    const m5b = msg('user', '验收：T002 复审通过（任务完成）');
    const attr3 = attributeMessages({ sessionId: s1, messages: [m5b], ledger });
    assert.equal(attr3.events[0].event, 'task_closed');
    const originals2 = originalsOf([...msgs, m4, m5b]);
    const close2 = await cleanTaskClosed({ taskId: 'T002', ledger, cfg, dataRoot: join(root, 'T2'), originals: () => originals2, summarizer: simpleSummarizer() });
    assert.equal(close2.generation, 1, 'generation 递增');
    assert.ok(close2.createdBlocks.length >= 1, '第二轮任务块已生成');
    assert.equal(ledger.getTaskLink(s1, 'T002').state, 'closed');

    // 无任务信号 → unassigned 计数
    const s2 = 'sess-t2-nt';
    const nt = [msg('user', '今天天气怎么样'), msg('assistant', '晴')];
    attributeMessages({ sessionId: s2, messages: nt, ledger });
    assert.equal(ledger.messageByRef(s2, refOf(nt[0])).attribution, 'unassigned');
    assert.ok(Number(ledger.getAccount(s2, 'unassigned_count')) >= 2);
    assert.equal(ledger.listTaskLinksBySession(s2).length, 0);

    // 跨两会话同 task_id 均被标记
    const s3 = 'sess-t2-b';
    const m5 = msg('user', '[dsh-master 消息] T003 · 派活：T003（跨会话任务）');
    const m6 = msg('user', '验收：T003 通过（任务完成）');
    attributeMessages({ sessionId: s3, messages: [m5, m6], ledger });
    const links = ledger.listTaskLinksByTask('T003');
    assert.equal(links.length, 1);
    assert.equal(links[0].sessionId, s3);
    const s4 = 'sess-t2-c';
    const m7 = msg('assistant', '协助中');
    m7.tool_calls = [{ function: { name: 'master_report', arguments: JSON.stringify({ task: 'T003', state: '进展' }) } }];
    attributeMessages({ sessionId: s4, messages: [m7], ledger });
    assert.equal(ledger.listTaskLinksByTask('T003').length, 2, '跨会话两条链接');

    return { pass: true, detail: { s1Link: ledger.getTaskLink(s1, 'T002').state, unassigned: Number(ledger.getAccount(s2, 'unassigned_count')), t003Links: ledger.listTaskLinksByTask('T003').length } };
  } finally {
    ledger.close();
  }
}

// T3：任务完成清理（消息解析 + 事件文件两路径；任务块 kind=task、立即 cleaned+缓存 JSON、出站不含原文、指针存在）
export async function runT3({ root }) {
  const cfg = p1Config();
  const dataRoot = join(root, 'T3');
  const ledger = openLedger(dataRoot);
  try {
    const sid = 'sess-t3';
    const msgs = [
      msg('user', '派活：T010（示例任务）'),
      msg('user', '任务细节：请实现模块甲并跑测试，输出到 out/T010/'),
      msg('assistant', '我正在实现模块甲，写完了 120 行代码。'),
      msg('assistant', '测试全过 6/6，结果正常。'),
      msg('user', '验收：T010 通过（任务完成）'),
    ];
    const originals = originalsOf(msgs);
    const attr = attributeMessages({ sessionId: sid, messages: msgs, ledger });
    assert.ok(attr.events.some((e) => e.event === 'task_closed' && e.taskId === 'T010'));
    const res = await cleanTaskClosed({ taskId: 'T010', ledger, cfg, dataRoot, originals: () => originals, summarizer: simpleSummarizer() });
    assert.ok(res.createdBlocks.length >= 1, '任务块创建');
    const taskBlocks = ledger.blocksOfTask('T010');
    assert.ok(taskBlocks.every((b) => b.kind === 'task' && b.taskId === 'T010'));
    assert.ok(taskBlocks.every((b) => b.status === 'cleaned'), '立即 cleaned');
    for (const b of taskBlocks) {
      assert.ok(b.coldPath, '缓存路径写入');
      const file = join(dataRoot, b.coldPath);
      assert.ok(existsSync(file), '缓存 JSON 存在: ' + file);
      const payload = JSON.parse(readFileSync(file, 'utf8'));
      assert.equal(payload.blockId, b.blockId);
      assert.equal(payload.taskId, 'T010');
      assert.ok(payload.summary.length > 0);
    }
    // 出站：不含该任务原文、不含清扫块摘要（非 active）；含指针消息
    const out = buildOutbound(sid, msgs, ledger);
    const outText = JSON.stringify(out.messages);
    assert.ok(!outText.includes('正在实现模块甲'), '出站不含任务原文');
    assert.ok(!outText.includes('请实现模块甲'), '出站不含任务原文(2)');
    assert.ok(outText.includes('[context-pack · task T010 已结束并清理'), '指针消息存在');
    assert.equal(out.uncoveredRefs.filter((r) => msgs.some((m) => refOf(m) === r)).length, 0, '任务消息全部覆盖');
    assert.equal(out.injectedBlocks.length, 0, '任务块清理后不注入');
    // 事件文件路径（只读兼容）
    const evFile = join(root, 'task-events.jsonl');
    writeFileSync(evFile, JSON.stringify({ v: 1, event: 'task_closed', task: 'T011', at: 1 }) + '\n', 'utf8');
    const consumed = consumeTaskEvents({ filePath: evFile, ledger });
    assert.equal(consumed.events.length, 1);
    assert.equal(consumed.events[0].taskId, 'T011');
    const consumedAgain = consumeTaskEvents({ filePath: evFile, ledger });
    assert.equal(consumedAgain.events.length, 0, 'offset 不重复消费');
    // 工具检索
    const hits = contextSearch({ sessionId: sid, ledger, query: '摘要' });
    assert.ok(hits.length >= 1);
    const cacheHits = contextCacheSearch({ dataRoot, ledger, query: 'T010' });
    assert.equal(cacheHits.length, 1);
    assert.equal(cacheHits[0].taskId, 'T010');
    return { pass: true, detail: { blocks: taskBlocks.length, cleaned: taskBlocks.filter((b) => b.status === 'cleaned').length, pointers: out.injectedPointers, cacheHits: cacheHits.length } };
  } finally {
    ledger.close();
  }
}

// T4：非任务定时清理（25 块→超 20 最老归档；超 30 天过期；最近 2 与未覆盖尾部保留；clean_runs 记录；缓存 7 天可读）
export async function runT4({ root }) {
  const cfg = p1Config();
  const dataRoot = join(root, 'T4');
  const ledger = openLedger(dataRoot);
  try {
    const sid = 'sess-t4';
    const now = 1_800_000_000_000;
    const total = 25;
    const originals = new Map();
    const allMsgs = [];
    const blockIds = [];
    for (let i = 0; i < total; i++) {
      const m = msg('user', `nontask-${i}-` + 'x'.repeat(80));
      allMsgs.push(m);
      originals.set(refOf(m), m);
    }
    // 先 ingest，保证消息可查
    ledger.ingestMessages(sid, allMsgs);
    // 造 25 个 nontask 块（每条消息一块，摘要短）
    for (let i = 0; i < total; i++) {
      const m = allMsgs[i];
      const b = ledger.createBlock(sid, { kind: 'nontask', refs: [refOf(m)], summary: `摘要块-${i}-` + 'y'.repeat(10), trigger: 'test-setup' });
      blockIds.push(b.blockId);
    }
    // 统一把 created_at 锚到 ticker 的 now（created_at 不在 write-once 触发列中）：
    // 最老 3 块超过 30 天，其余块按序递增落在最近 25 秒内。
    const oldIds = blockIds.slice(0, 3);
    for (let i = 0; i < total; i++) {
      const ts = i < 3 ? now - 31 * DAY_MS : now - (total - i) * 1000;
      ledger.db.prepare('UPDATE blocks SET created_at = ? WHERE block_id = ?').run(ts, blockIds[i]);
    }
    // 第 25 块（最新）之后的尾部未覆盖消息：造 2 条未覆盖，保证未覆盖尾部保留
    const tailMsgs = [msg('user', '未覆盖尾部1-' + 'z'.repeat(40)), msg('user', '未覆盖尾部2-' + 'z'.repeat(40))];
    const tailRefs = tailMsgs.map(refOf);
    ledger.ingestMessages(sid, tailMsgs);

    const res = sweepNontask({ ledger, cfg, dataRoot, now });
    assert.ok(res.archived.length >= 5, '至少归档 5 个（超 20）');
    const active = ledger.activeBlocks(sid).filter((b) => b.kind === 'nontask');
    assert.ok(active.length <= 20, 'active nontask ≤ 20, got ' + active.length);
    // 最近 2 块保留
    const keepRecent = new Set(active.map((b) => b.blockId));
    assert.ok(keepRecent.has(blockIds[total - 1]) && keepRecent.has(blockIds[total - 2]), '最近 2 块保留');
    // 超 30 天的块全部归档（除被保护的最老 2 块情况）
    for (const id of oldIds) {
      const b = ledger.blockById(sid, id);
      if (blockIds.indexOf(id) >= total - 2) continue;
      assert.equal(b.status, 'archived', '超 30 天归档: ' + id);
    }
    assert.ok(res.expired.length >= 1, '过期记录');
    // clean_runs 有 sweep 记录
    const runs = ledger.db.prepare("SELECT COUNT(*) AS n FROM clean_runs WHERE session_id = ? AND kind = 'sweep'").get(sid).n;
    assert.ok(runs >= 1, 'clean_runs 有记录');
    // 出站：已归档块不再注入；未覆盖尾部保留
    const out = buildOutbound(sid, [...allMsgs, ...tailMsgs], ledger);
    const archivedIds = ledger.blocksOf(sid, ['archived']).map((b) => b.blockId);
    for (const id of archivedIds) assert.equal(out.injectedBlocks.includes(id), false, '归档块不注入: ' + id);
    assert.ok(out.injectedBlocks.length <= 20, '活跃块注入 ≤20: ' + out.injectedBlocks.length);
    for (const r of tailRefs) assert.ok(out.uncoveredRefs.includes(r), '未覆盖尾部保留');
    assert.ok(out.messages.some((m) => textOfContent(m.content).includes('未覆盖尾部1')), '尾部原文在出站中');
    // 缓存 7 天内可读（T3 style：先写缓存；sweep 已为归档块写 cache JSON）
    const archived = ledger.blocksOf(sid, ['archived']);
    assert.ok(archived.length >= 5 && archived.every((b) => b.coldPath), '归档块有缓存路径');
    const hits = cacheSearch(dataRoot, ledger, '摘要块', { now });
    assert.ok(hits.length >= 5, 'cached searchable: ' + hits.length);
    // 一次性重载：注入下一次出站（带标记），不改覆盖
    const first = archived[0];
    const restore = cacheRestore({ dataRoot, ledger, sessionId: sid, blockId: first.blockId, now, cfg });
    assert.equal(restore.ok, true, 'restore ok');
    const out2 = buildOutbound(sid, [...allMsgs, ...tailMsgs], ledger);
    assert.ok(JSON.stringify(out2.messages).includes('[context-pack · restored ' + first.blockId), '重载消息注入');
    assert.equal(out2.injectedBlocks.includes(first.blockId), false, '重载不改覆盖/块状态');
    // 通过 gate.send 消费一次性重载
    const gateRes = await preflight({ sessionId: sid, body: { messages: [...allMsgs, ...tailMsgs] }, originals, ledger, cfg, summarizer: simpleSummarizer() });
    assert.equal(gateRes.action, 'send');
    assert.equal(ledger.getAccount(sid, 'pending_restore'), null, '一次性消费后清除');
    const out3 = buildOutbound(sid, [...allMsgs, ...tailMsgs], ledger);
    assert.ok(!JSON.stringify(out3.messages).includes('[context-pack · restored '), '重载仅一次');
    const restoredEvents = ledger.events(sid, 50).filter((e) => e.type === 'restored');
    assert.equal(restoredEvents.length, 1, 'restored 事件 1 次');

    // 7 天到期：删内容文件、留元数据
    const now2 = now + 8 * DAY_MS;
    const purged = cachePurge({ dataRoot, ledger, cfg, now: now2 });
    assert.ok(purged.removed.length >= 1, '到期清内容');
    const after = ledger.blockById(sid, first.blockId);
    assert.ok(after, '元数据行保留');
    assert.equal(after.coldPath, null, 'cold_path 清空');
    const dir = join(dataRoot, 'cache', sid);
    const remaining = existsSync(dir) ? readdirSafe(dir) : [];
    assert.equal(remaining.includes(first.blockId + '.json'), false, '内容文件已删');
    const hitsExpired = cacheSearch(dataRoot, ledger, '摘要块', { now: now2 });
    assert.ok(hitsExpired.every((h) => h.expired === true), '过期后 content 不可用');

    // 节拍器：首轮登记，200 轮触发
    tickCleaner({ ledger, cfg, dataRoot, sessionId: 'tick-s', now });
    let ran = false;
    for (let i = 0; i < 199; i++) {
      const r = tickCleaner({ ledger, cfg, dataRoot, sessionId: 'tick-s', now });
      if (r.ran) ran = true;
    }
    assert.ok(ran || tickCleaner({ ledger, cfg, dataRoot, sessionId: 'tick-s', now }).ran, '200 轮触发 sweep');
    return { pass: true, detail: { archived: res.archived.length, expired: res.expired.length, activeNontask: active.length, cacheHits: hits.length, purged: purged.removed.length, runs } };
  } finally {
    ledger.close();
  }
}

function readdirSafe(dir) {
  try { return readdirSync(dir); } catch { return []; }
}
