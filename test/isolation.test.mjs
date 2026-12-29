// isolation.test.mjs — T016 G1 压缩块隔离矩阵（A–F）
// A 任务关闭清理只动目标 taskId 的 task 块；B sweepNontask 只动 nontask；C 跨任务隔离；
// D 出站隔离（块/指针/pending_restore 需 refs 命中）；E 跨会话隔离；F classifier/events 归属不串块。
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeTmpRoot, removeTmpRoot, msg, smallConfig } from './helpers.mjs';
import { openLedger } from '../lib/ledger.js';
import { refOf } from '../lib/refs.js';
import { compressRange } from '../lib/compress.js';
import { cleanTaskClosed, cleanTaskReopened, sweepNontask } from '../lib/cleaner.js';
import { buildOutbound } from '../lib/outbound.js';
import { attributeMessages, classifyMessage, currentTaskOf } from '../lib/classifier.js';
import { consumeTaskEvents } from '../lib/events.js';
import { writeCacheEntry, cacheRestore, cacheSearch, cachePurge, DAY_MS } from '../lib/cache.js';

function setup(t, overrides = {}) {
  const root = makeTmpRoot('context-jz-isol-');
  const dataRoot = join(root, 'data');
  const cfg = smallConfig({ dataRoot, maxSummaryTokens: 200, ...overrides });
  const ledger = openLedger(dataRoot);
  t.after(() => {
    try { ledger.close(); } catch { /* ignore */ }
    removeTmpRoot(root);
  });
  return { root, dataRoot, cfg, ledger };
}

const originalsOf = (msgs) => new Map(msgs.map((m) => [refOf(m), m]));

// 摘要器：返回短且可区分的摘要（带标签，用来判断出站是否串块）。
const sumOf = (tag) => async ({ texts }) => `${tag}:${texts.length}:${texts.map((x) => String(x.text).slice(0, 3)).join('')}`;

const textOfOut = (out) => out.messages.map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))).join('\n');

test('A: cleanTaskClosed 只动目标 taskId 的 task 块，不动同会话 nontask 与其它 task 块', async (t) => {
  const { cfg, dataRoot, ledger } = setup(t);
  const sid = 'sA';
  const msgs = [
    msg('user', '随便聊聊一'),
    msg('user', '随便聊聊二'),
    msg('user', '派活：T001（甲）请做甲'),
    msg('user', '甲干活一'),
    msg('user', '派活：T002（乙）请做乙'),
    msg('user', '乙干活一'),
    msg('user', '验收：T001 通过（任务完成）'),
  ];
  attributeMessages({ sessionId: sid, messages: msgs, ledger });
  const originals = originalsOf(msgs);
  const refs = msgs.map(refOf);

  const ntBlock = (await compressRange({
    sessionId: sid, refs: refs.slice(0, 2), originals, summarizer: sumOf('nt'), ledger, cfg, trigger: 'test-nt', kind: 'nontask',
  }))[0];
  const t2Block = (await compressRange({
    sessionId: sid, refs: refs.slice(4, 6), originals, summarizer: sumOf('t2'), ledger, cfg, trigger: 'test-t2', kind: 'task', taskId: 'T002', generation: 0,
  }))[0];

  const res = await cleanTaskClosed({ taskId: 'T001', ledger, cfg, dataRoot, originals, summarizer: sumOf('t1'), now: Date.now() + 1000 });

  // 目标 T001：块全部 cleaned，且只覆盖 T001 的未覆盖 ref（refs[2], refs[3]）
  const t1Blocks = ledger.blocksOfTask('T001');
  assert.equal(t1Blocks.length, 1);
  assert.equal(t1Blocks[0].status, 'cleaned');
  // T001 的未覆盖 ref：派活、甲干活一、以及验收控制消息本身（都属于 T001）
  assert.deepEqual(t1Blocks[0].refs, [refs[2], refs[3], refs[6]]);
  assert.ok(t1Blocks[0].coldPath);
  assert.ok(existsSync(join(dataRoot, t1Blocks[0].coldPath)));
  assert.ok(res.createdBlocks.length >= 1);
  assert.equal(ledger.getTaskLink(sid, 'T001').state, 'closed');
  assert.ok(ledger.getAccount(sid, 'task_pointer:T001'));

  // 同会话 nontask 块：active 不变、摘要/coverage 不变
  const ntAfter = ledger.blockById(sid, ntBlock.blockId);
  assert.equal(ntAfter.status, 'active');
  assert.deepEqual(ntAfter.refs, refs.slice(0, 2));
  assert.ok(ntAfter.summary.startsWith('nt:'));
  const covered = ledger.coveredRefs(sid);
  assert.equal(covered.get(refs[0]), ntBlock.blockId);
  assert.equal(covered.get(refs[1]), ntBlock.blockId);

  // 其它 task（T002）块：active 不变、coverage 不变、task link 仍 open、无 T002 指针
  const t2After = ledger.blockById(sid, t2Block.blockId);
  assert.equal(t2After.status, 'active');
  assert.equal(covered.get(refs[4]), t2Block.blockId);
  assert.equal(covered.get(refs[5]), t2Block.blockId);
  assert.equal(ledger.getTaskLink(sid, 'T002').state, 'open');
  assert.equal(ledger.getAccount(sid, 'task_pointer:T002'), null);

  // 账本消息行不丢（全部 7 条仍在）
  assert.equal(ledger.messagesOf(sid).length, msgs.length);
  // 出站：T002-only 请求只注入 T002 摘要，不出现 T001 摘要与 T001 指针
  const outT2 = buildOutbound(sid, [msgs[4], msgs[5]], ledger);
  assert.deepEqual(outT2.injectedBlocks, [t2Block.blockId]);
  assert.equal(outT2.injectedPointers, 0);
  assert.ok(!textOfOut(outT2).includes('t1:'));
  assert.ok(!textOfOut(outT2).includes('task T001'));
});

test('B: sweepNontask 只动 nontask 块，不动 task 块（含 cleaned），预算/上限不被 task 块侵占', (t) => {
  const { cfg, dataRoot, ledger } = setup(t, {
    nontask: { maxActiveBlocks: 3, keepRecentBlocks: 1, budgetTokens: 25, keepDays: 30 },
  });
  const sid = 'sB';
  const msgs = Array.from({ length: 10 }, (_, i) => msg('user', `B-消息-${i}`));
  ledger.ingestMessages(sid, msgs);
  const refs = msgs.map(refOf);

  // 5 个 active nontask 块（每个摘要 ~6 tokens，5 个超 maxActive=3、不超 budget=25 时只靠上限归档 2 个）
  const ntBlocks = [];
  for (let i = 0; i < 5; i++) {
    ntBlocks.push(ledger.createBlock(sid, { kind: 'nontask', refs: [refs[i]], summary: `N${i}`, trigger: 'test-b' }));
  }
  // 任务块：一个 active（link open，sweep 不该恢复/动它），摘要巨大（若计入 nontask 预算会把 3 个 nontask 全归档）
  const taskOpen = ledger.createBlock(sid, { kind: 'task', taskId: 'T-OPEN', refs: [refs[5]], summary: 'H'.repeat(500), trigger: 'test-b' });
  ledger.setTaskLink(sid, 'T-OPEN', { state: 'open' });
  // 一个已 cleaned 的 task 块（带冷区文件；sweep 不该改状态）
  const taskDone = ledger.createBlock(sid, { kind: 'task', taskId: 'T-DONE', refs: [refs[6]], summary: 'DONE-TASK', trigger: 'test-b' });
  ledger.cleanBlock(sid, taskDone.blockId, 'test-b');
  const rel = writeCacheEntry(dataRoot, ledger.blockById(sid, taskDone.blockId), cfg, Date.now());
  ledger.setColdPath(sid, taskDone.blockId, rel);
  ledger.setTaskLink(sid, 'T-DONE', { state: 'closed' });

  const res = sweepNontask({ ledger, cfg, dataRoot, now: Date.now() });

  // nontask：5 → active 3 + archived 2（只看 nontask 上限/预算）
  const allNt = ledger.blocksOf(sid, ['active', 'archived', 'cleaned']).filter((b) => b.kind === 'nontask');
  assert.equal(allNt.length, 5);
  assert.equal(allNt.filter((b) => b.status === 'active').length, 3);
  assert.equal(allNt.filter((b) => b.status === 'archived').length, 2);
  assert.ok(res.archived.length >= 2);
  for (const b of allNt.filter((x) => x.status === 'archived')) {
    assert.ok(b.coldPath, '归档前必须写缓存');
    assert.ok(existsSync(join(dataRoot, b.coldPath)));
  }

  // task 块完全不被 sweep 动：open 任务块 active、closed 联动块仍 cleaned、冷区路径不变
  assert.equal(ledger.blockById(sid, taskOpen.blockId).status, 'active');
  const doneAfter = ledger.blockById(sid, taskDone.blockId);
  assert.equal(doneAfter.status, 'cleaned');
  assert.equal(doneAfter.coldPath, rel);
  assert.equal(ledger.getTaskLink(sid, 'T-OPEN').state, 'open');
  assert.equal(res.recovered.length, 0);

  // sweep 记录了 clean_run
  assert.ok(ledger.stats(sid).cleanRuns >= 1);
});

test('C: 跨任务隔离——T1 close/reopen/cache 清理不影响 T2', async (t) => {
  const { cfg, dataRoot, ledger } = setup(t);
  const sid = 'sC';
  const msgs = [
    msg('user', '派活：T001（甲）请做甲'),
    msg('user', '甲一'),
    msg('user', '派活：T002（乙）请做乙'),
    msg('user', '乙一'),
    msg('user', '乙二'),
    msg('user', '验收：T001 通过'),
  ];
  attributeMessages({ sessionId: sid, messages: msgs, ledger });
  const originals = originalsOf(msgs);
  const refs = msgs.map(refOf);

  // 预先给 T002 建一个 active task 块（覆盖 refs[2..4]），T001 尚未压缩
  const t2Block = (await compressRange({
    sessionId: sid, refs: refs.slice(2, 5), originals, summarizer: sumOf('t2'), ledger, cfg, trigger: 'test-t2', kind: 'task', taskId: 'T002', generation: 0,
  }))[0];
  assert.equal(ledger.getTaskLink(sid, 'T002').state, 'open');

  const res = await cleanTaskClosed({ taskId: 'T001', ledger, cfg, dataRoot, originals, summarizer: sumOf('t1'), now: Date.now() + 1000 });

  // T001 cleaned 成块 + 指针；T002 原样
  assert.ok(res.createdBlocks.length >= 1);
  const t1Blocks = ledger.blocksOfTask('T001');
  assert.equal(t1Blocks.length, 1);
  assert.equal(t1Blocks[0].status, 'cleaned');
  const t2After = ledger.blockById(sid, t2Block.blockId);
  assert.equal(t2After.status, 'active');
  assert.deepEqual(t2After.refs, [refs[2], refs[3], refs[4]]);
  const covered = ledger.coveredRefs(sid);
  for (const r of [refs[2], refs[3], refs[4]]) assert.equal(covered.get(r), t2Block.blockId);
  assert.equal(ledger.getTaskLink(sid, 'T002').state, 'open');
  assert.equal(ledger.getAccount(sid, 'task_pointer:T002'), null);
  assert.ok(ledger.getAccount(sid, 'task_pointer:T001'));

  // 缓存检索：只有 T001 有缓存，T002 未进缓存区、未被清理
  assert.equal(cacheSearch(dataRoot, ledger, 'T001').length, 1);
  assert.equal(cacheSearch(dataRoot, ledger, 'T002').length, 0);

  // 出站：T002-only 请求 → 只注入 T002 摘要，不注入 T001 指针/摘要
  const outT2 = buildOutbound(sid, [msgs[2], msgs[3], msgs[4]], ledger);
  assert.deepEqual(outT2.injectedBlocks, [t2Block.blockId]);
  assert.equal(outT2.injectedPointers, 0);
  assert.ok(!textOfOut(outT2).includes('task T001'));
  assert.ok(!textOfOut(outT2).includes('t1:'));

  // T001 reopen：只释放 T001 块的 coverage，T002 块 active/coverage 不变
  const reopen = cleanTaskReopened({ taskId: 'T001', ledger, now: Date.now() + 2000 });
  assert.ok(reopen.sessions.length >= 1);
  assert.equal(ledger.getTaskLink(sid, 'T001').state, 'reopened');
  const cov2 = ledger.coveredRefs(sid);
  assert.equal(cov2.has(refs[0]), false);
  assert.equal(cov2.has(refs[1]), false);
  assert.equal(cov2.has(refs[5]), false);
  for (const r of [refs[2], refs[3], refs[4]]) assert.equal(cov2.get(r), t2Block.blockId);
  assert.equal(ledger.blockById(sid, t2Block.blockId).status, 'active');

  // reopen 后全量出站：T001 原文回来、T002 摘要仍在、无 T001 指针
  const outAll = buildOutbound(sid, [msgs[0], msgs[1], msgs[2], msgs[3], msgs[4]], ledger);
  assert.deepEqual(outAll.injectedBlocks, [t2Block.blockId]);
  assert.equal(outAll.injectedPointers, 0);
  assert.ok(textOfOut(outAll).includes('甲一'));
  assert.ok(textOfOut(outAll).includes('派活：T001'));

  // 7 天后缓存 purge：只清 T001 缓存内容，T002 块仍 active 不受影响，T001 元数据保留
  const purged = cachePurge({ dataRoot, ledger, cfg, now: Date.now() + 8 * DAY_MS });
  assert.ok(purged.removed.includes(t1Blocks[0].blockId) || purged.removed.length >= 1);
  assert.equal(ledger.blockById(sid, t1Blocks[0].blockId).status, 'cleaned');
  assert.equal(ledger.blockById(sid, t1Blocks[0].blockId).coldPath, null);
  assert.equal(ledger.blockById(sid, t2Block.blockId).status, 'active');
});

test('D: 出站隔离——块/指针/pending_restore 只在 refs 命中且允许时注入', async (t) => {
  const { cfg, dataRoot, ledger } = setup(t);

  // D1：active 块 refs 未全在当前请求 → 不注入摘要，原文照发
  {
    const sid = 'sD1';
    const msgs = [msg('user', '派活：T101（甲）请做甲'), msg('user', '甲一')];
    attributeMessages({ sessionId: sid, messages: msgs, ledger });
    const refs = msgs.map(refOf);
    const blk = (await compressRange({
      sessionId: sid, refs, originals: originalsOf(msgs), summarizer: sumOf('d1'), ledger, cfg, trigger: 'test-d1',
    }))[0];
    const partial = buildOutbound(sid, [msgs[0]], ledger);
    assert.equal(partial.injectedBlocks.length, 0);
    assert.equal(partial.messages.length, 1);
    assert.equal(partial.messages[0].content, msgs[0].content);
    const full = buildOutbound(sid, msgs, ledger);
    assert.deepEqual(full.injectedBlocks, [blk.blockId]);
    assert.ok(textOfOut(full).includes('d1:'));
    assert.ok(!textOfOut(full).includes('派活：T101'));
  }

  // D2：stale 块不注入摘要，原文回来
  {
    const sid = 'sD2';
    const msgs = [msg('user', '派活：T102 请做'), msg('user', '甲二')];
    attributeMessages({ sessionId: sid, messages: msgs, ledger });
    const refs = msgs.map(refOf);
    const blk = (await compressRange({
      sessionId: sid, refs, originals: originalsOf(msgs), summarizer: sumOf('d2'), ledger, cfg, trigger: 'test-d2',
    }))[0];
    assert.equal(ledger.markBlockStale(sid, blk.blockId, 'test'), true);
    const out = buildOutbound(sid, msgs, ledger);
    assert.equal(out.injectedBlocks.length, 0);
    assert.ok(textOfOut(out).includes('派活：T102 请做'));
    assert.ok(!textOfOut(out).includes('d2:'));
    assert.equal(out.uncoveredRefs.length, msgs.length);
  }

  // D3：closed task 指针只按本任务 refs 命中注入；空 blockIds 指针不注入；不注入已清理块摘要
  {
    const sid = 'sD3';
    const msgs = [msg('user', '派活：T103（丙）请做丙'), msg('user', '丙一'), msg('user', '无关消息')];
    attributeMessages({ sessionId: sid, messages: msgs.slice(0, 2), ledger });
    const refs = msgs.slice(0, 2).map(refOf);
    const blk = (await compressRange({
      sessionId: sid, refs, originals: originalsOf(msgs), summarizer: sumOf('d3'), ledger, cfg, trigger: 'test-d3', kind: 'task', taskId: 'T103', generation: 0,
    }))[0];
    ledger.cleanBlock(sid, blk.blockId, 'test-d3');
    const rel = writeCacheEntry(dataRoot, ledger.blockById(sid, blk.blockId), cfg, Date.now());
    ledger.setColdPath(sid, blk.blockId, rel);
    ledger.setTaskLink(sid, 'T103', { state: 'closed' });
    ledger.setAccount(sid, 'task_pointer:T103', JSON.stringify({ taskId: 'T103', blockIds: [blk.blockId] }));
    // 空 blockIds 指针 + closed link（T016 修复：不注入无来源指针）
    ledger.setTaskLink(sid, 'T-EMPTY', { state: 'closed' });
    ledger.setAccount(sid, 'task_pointer:T-EMPTY', JSON.stringify({ taskId: 'T-EMPTY', blockIds: [] }));

    const unrelated = buildOutbound(sid, [msgs[2]], ledger);
    assert.equal(unrelated.injectedPointers, 0);
    assert.ok(!textOfOut(unrelated).includes('task T103'));
    assert.ok(!textOfOut(unrelated).includes('task T-EMPTY'));

    const hit = buildOutbound(sid, [msgs[0], msgs[1]], ledger);
    assert.equal(hit.injectedPointers, 1);
    assert.ok(textOfOut(hit).includes('task T103 已结束并清理'));
    assert.ok(!textOfOut(hit).includes('task T-EMPTY'));
    assert.ok(!textOfOut(hit).includes('d3:'), '已清理块摘要不得注入，只有指针');
  }

  // D4：pending_restore 仅 refs 非空且全在 present 才注入；缺 refs 旧数据 fail-closed
  {
    const sid = 'sD4';
    const msgs = [msg('user', '派活：T104 请做'), msg('user', '丁一')];
    attributeMessages({ sessionId: sid, messages: msgs, ledger });
    const refs = msgs.map(refOf);
    const blk = ledger.createBlock(sid, { kind: 'nontask', refs, summary: 'OLD-SUM-D4', trigger: 'test-d4' });
    ledger.cleanBlock(sid, blk.blockId, 'test-d4');
    const rel = writeCacheEntry(dataRoot, ledger.blockById(sid, blk.blockId), cfg, Date.now());
    ledger.setColdPath(sid, blk.blockId, rel);
    const now = Date.now();
    const restoredReq = cacheRestore({ dataRoot, ledger, sessionId: sid, blockId: blk.blockId, now, cfg });
    assert.equal(restoredReq.ok, true);

    const partial = buildOutbound(sid, [msgs[0]], ledger, { now });
    assert.equal(partial.restored, null);
    assert.ok(!textOfOut(partial).includes('one-time reload'));

    const full = buildOutbound(sid, msgs, ledger, { now, consumeRestore: true });
    assert.equal(full.restored.blockId, blk.blockId);
    assert.ok(textOfOut(full).includes('one-time reload'));
    assert.ok(textOfOut(full).includes('OLD-SUM-D4'));
    assert.equal(ledger.getAccount(sid, 'pending_restore'), null);

    // 手写缺 refs 的 pending_restore：即使 refs 任意命中也不注入
    ledger.setAccount(sid, 'pending_restore', JSON.stringify({ blockId: 'blk-fake', summary: 'LEAK-NO-REFS', expiresAt: now + 86400000 }));
    const bad = buildOutbound(sid, msgs, ledger, { now, consumeRestore: true });
    assert.equal(bad.restored, null);
    assert.ok(!textOfOut(bad).includes('LEAK-NO-REFS'));
    assert.ok(ledger.getAccount(sid, 'pending_restore'), '未注入时不得消费 pending_restore');
    ledger.setAccount(sid, 'pending_restore', null);
  }
});

test('E: 跨会话隔离——同 ref/摘要不串会话，任务事件与清理只影响本会话', async (t) => {
  const { cfg, dataRoot, ledger } = setup(t);
  const msgs = [msg('user', '派活：T001（甲）请做甲'), msg('user', '甲一')];
  attributeMessages({ sessionId: 'sE1', messages: msgs, ledger });
  attributeMessages({ sessionId: 'sE2', messages: msgs, ledger });
  const refs = msgs.map(refOf);
  const blk = (await compressRange({
    sessionId: 'sE1', refs, originals: originalsOf(msgs), summarizer: sumOf('e1'), ledger, cfg, trigger: 'test-e',
  }))[0];

  // sE2 用同样的消息：不能注入 sE1 的块摘要，原文照发
  const outE2 = buildOutbound('sE2', msgs, ledger);
  assert.equal(outE2.injectedBlocks.length, 0);
  assert.equal(outE2.messages.length, msgs.length);
  assert.ok(!textOfOut(outE2).includes('e1:'));
  assert.equal(outE2.coveredRefsSeen, 0);

  // sE1 正常注入摘要
  const outE1 = buildOutbound('sE1', msgs, ledger);
  assert.deepEqual(outE1.injectedBlocks, [blk.blockId]);

  // sE1 的缓存重载不会出现在 sE2 出站
  const rel = writeCacheEntry(dataRoot, ledger.blockById('sE1', blk.blockId), cfg, Date.now());
  ledger.setColdPath('sE1', blk.blockId, rel);
  const rr = cacheRestore({ dataRoot, ledger, sessionId: 'sE1', blockId: blk.blockId, now: Date.now(), cfg });
  assert.equal(rr.ok, true);
  const outE2b = buildOutbound('sE2', msgs, ledger, { now: Date.now() });
  assert.equal(outE2b.restored, null);
  assert.ok(!textOfOut(outE2b).includes('one-time reload'));

  // sE2 验收关闭 T001 不影响 sE1 的 task link；sweep 不动 sE1
  attributeMessages({ sessionId: 'sE2', messages: [...msgs, msg('user', '验收：T001 通过')], ledger });
  assert.equal(ledger.getTaskLink('sE2', 'T001').state, 'closed');
  assert.equal(ledger.getTaskLink('sE1', 'T001').state, 'open');
  sweepNontask({ ledger, cfg, dataRoot, now: Date.now() });
  assert.equal(ledger.blockById('sE1', blk.blockId).status, 'active');
  assert.equal(ledger.getTaskLink('sE1', 'T001').state, 'open');
});

test('F: classifier/events 归属不串到无关块，T2/T3 语义不被破坏', (t) => {
  const { root, cfg, dataRoot, ledger } = setup(t);
  const sid = 'sF';
  const msgs = [
    msg('user', '派活：T001（甲）请做甲'),
    msg('user', '甲一'),
    msg('user', '派活：T002（乙）请做乙'),
    msg('user', '乙一'),
    msg('user', '验收：T001 通过（任务完成）'),
    msg('user', '乙二普通消息'),
  ];
  const r1 = attributeMessages({ sessionId: sid, messages: msgs, ledger });
  const refs = msgs.map(refOf);

  // 事件与归属：T001 started/closed，T002 started；T1 关闭后普通消息归 T002（不是 unassigned，也不回退 T001）
  assert.deepEqual(r1.events.map((e) => `${e.event}:${e.taskId}`), ['task_started:T001', 'task_started:T002', 'task_closed:T001']);
  assert.equal(ledger.getTaskLink(sid, 'T001').state, 'closed');
  assert.equal(ledger.getTaskLink(sid, 'T002').state, 'open');
  assert.equal(ledger.messageByRef(sid, refs[5]).taskId, 'T002');
  assert.equal(ledger.messageByRef(sid, refs[5]).attribution, 'inherited');
  assert.equal(currentTaskOf(ledger, sid), 'T002');

  // 幂等重放 + 追加新消息：重放旧 dispatch/验收不能把当前任务从 T002 拉回 T001
  const r2 = attributeMessages({ sessionId: sid, messages: msgs, ledger });
  assert.equal(r2.processed, 0);
  assert.equal(r2.events.length, 0);
  const next = msg('user', '乙三继续');
  const r3 = attributeMessages({ sessionId: sid, messages: [...msgs, next], ledger });
  assert.equal(r3.processed, 1);
  assert.equal(ledger.messageByRef(sid, refOf(next)).taskId, 'T002');

  // 记忆文本式字样不触发控制事件（T010/D3 边界不被破坏）
  const mem = classifyMessage(msg('user', '这是一段很长的记忆文本。\n验收通过 的标题是 T001\n中间的派活：L1234-1 不是控制位'), { currentTask: null });
  assert.equal(mem.event, null);
  assert.equal(mem.taskId, null);
  assert.equal(mem.attribution, 'unassigned');

  // 关闭全部任务后普通消息归 unassigned；验收语义保持
  attributeMessages({ sessionId: sid, messages: [...msgs, next, msg('user', '验收：T002 通过')], ledger });
  assert.equal(ledger.getTaskLink(sid, 'T002').state, 'closed');
  assert.equal(currentTaskOf(ledger, sid), null);
  const last = msg('user', '全部结束后闲聊');
  attributeMessages({ sessionId: sid, messages: [...msgs, next, msg('user', '验收：T002 通过'), last], ledger });
  assert.equal(ledger.messageByRef(sid, refOf(last)).attribution, 'unassigned');

  // 事件文件：未知任务/其它任务的事件不得改动任何块/任务链接/消息归属
  const blocksBefore = ledger.listAllBlocks(null).map((b) => `${b.blockId}:${b.status}:${b.refs.join(',')}`);
  const linksBefore = JSON.stringify(ledger.listTaskLinksBySession(sid));
  const attrsBefore = JSON.stringify(ledger.messagesOf(sid));
  const evFile = join(root, 'task-events.jsonl');
  writeFileSync(evFile, [
    JSON.stringify({ type: 'task_closed', task: 'T-UNKNOWN' }),
    JSON.stringify({ type: 'task_closed', task: 'T001' }),
    JSON.stringify({ type: 'task_reopened', task: 'T002' }),
    'not-json-line',
    JSON.stringify({ type: 'task_closed' }),
  ].join('\n') + '\n');
  const evRes = consumeTaskEvents({ filePath: evFile, ledger, now: Date.now() });
  assert.equal(evRes.events.length, 3);
  assert.ok(evRes.events.some((e) => e.taskId === 'T-UNKNOWN'));
  assert.equal(ledger.listAllBlocks(null).map((b) => `${b.blockId}:${b.status}:${b.refs.join(',')}`).join('|'), blocksBefore.join('|'));
  assert.equal(JSON.stringify(ledger.listTaskLinksBySession(sid)), linksBefore);
  assert.equal(JSON.stringify(ledger.messagesOf(sid)), attrsBefore);
  assert.equal(ledger.getTaskLink(sid, 'T-UNKNOWN'), null);
  assert.equal(ledger.getTaskLink(sid, 'T001').state, 'closed');
  assert.equal(ledger.getTaskLink(sid, 'T002').state, 'closed');
  assert.ok(ledger.events('__events__').some((e) => e.type === 'file:task_closed'));
});
