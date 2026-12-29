// t019.test.mjs — T019 回归：D-G2-01 任务关闭/取消后残留 active 任务块未清理
// 覆盖：预切多个 active 任务块后关闭/取消 → 全部 cleaned + cache JSON + 指针列全；
//       写缓存失败保持 active（fail-closed）且 sweep 恢复；重复关闭幂等；reopen 后旧块状态与再关闭 generations；coverage 守恒。
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, rmSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { makeTmpRoot, removeTmpRoot, msg, smallConfig } from './helpers.mjs';
import { openLedger } from '../lib/ledger.js';
import { refOf } from '../lib/refs.js';
import { compressRange } from '../lib/compress.js';
import { cleanTaskClosed, cleanTaskCancelled, cleanTaskReopened, sweepNontask } from '../lib/cleaner.js';
import { buildOutbound } from '../lib/outbound.js';
import { attributeMessages } from '../lib/classifier.js';
import { cacheFilePath } from '../lib/cache.js';

function setup(t, overrides = {}) {
  const root = makeTmpRoot('context-jz-t019-');
  const dataRoot = root + '/data';
  const cfg = smallConfig({ dataRoot, maxSummaryTokens: 200, ...overrides });
  const ledger = openLedger(dataRoot);
  t.after(() => {
    try { ledger.close(); } catch { /* ignore */ }
    removeTmpRoot(root);
  });
  return { root, dataRoot, cfg, ledger };
}

const originalsOf = (msgs) => new Map(msgs.map((m) => [refOf(m), m]));
const sumOf = (tag) => async ({ texts }) => `${tag}:${texts.length}:${texts.map((x) => String(x.text).slice(0, 2)).join('')}`;
const textOfOut = (out) => out.messages.map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))).join('\n');

// coverage 守恒：coverage 每行指向存在的块且 ref 在块 refs 内；active 块每个 ref 都有 coverage；无重复覆盖。
function assertCoverageIntegrity(ledger, sid) {
  const blocks = ledger.listAllBlocks([]);
  const byId = new Map(blocks.map((b) => [b.blockId, b]));
  const covered = ledger.coveredRefs(sid);
  for (const [ref, blockId] of covered) {
    const b = byId.get(blockId);
    assert.ok(b, `coverage ${ref} -> missing block ${blockId}`);
    assert.equal(b.sessionId, sid);
    assert.ok(b.refs.includes(ref), `coverage ${ref} not in block ${blockId} refs`);
  }
  for (const b of blocks.filter((x) => x.sessionId === sid && x.status === 'active')) {
    for (const r of b.refs) assert.equal(covered.get(r), b.blockId, `active block ${b.blockId} ref ${r} lacks coverage`);
  }
  for (const b of blocks.filter((x) => x.sessionId === sid)) {
    assert.equal(new Set(b.refs).size, b.refs.length, `block ${b.blockId} has duplicate refs`);
  }
}

test('T019-1 close：预切多个 active 任务块 → 全部 cleaned + cache JSON + 指针列全 + 出站不注任务块', async (t) => {
  const { cfg, dataRoot, ledger } = setup(t);
  const sid = 's19a';
  const msgs = [
    msg('user', '闲聊前言一'),
    msg('user', '派活：T902（预切场景）请执行'),
    msg('user', 'T902 运行消息一'),
    msg('user', 'T902 运行消息二'),
    msg('user', 'T902 运行消息三'),
    msg('user', 'T902 运行消息四'),
    msg('user', '验收：T902 通过（任务完成）'),
  ];
  attributeMessages({ sessionId: sid, messages: msgs, ledger });
  const originals = originalsOf(msgs);
  const refs = msgs.map(refOf);
  // 运行期软阈值预切：2 个 active 任务块（generation 0）
  const pre1 = await compressRange({ sessionId: sid, refs: refs.slice(1, 3), originals, summarizer: sumOf('pre1'), ledger, cfg, trigger: 'soft-threshold:T902', kind: 'task', taskId: 'T902', generation: 0, classKey: 'task:T902' });
  const pre2 = await compressRange({ sessionId: sid, refs: refs.slice(3, 5), originals, summarizer: sumOf('pre2'), ledger, cfg, trigger: 'soft-threshold:T902', kind: 'task', taskId: 'T902', generation: 0, classKey: 'task:T902' });
  const preIds = [...pre1, ...pre2].map((b) => b.blockId);
  assert.equal(preIds.length, 2);
  assert.equal(ledger.blocksOfTask('T902', ['active']).length, 2);

  const res = await cleanTaskClosed({ taskId: 'T902', ledger, cfg, dataRoot, originals, summarizer: sumOf('close'), now: Date.now() + 1000 });
  assert.ok(res.cleanedExistingBlocks.length === 2, `cleanedExistingBlocks=${res.cleanedExistingBlocks.length}`);
  assert.deepEqual(res.cleanedExistingBlocks.map((b) => b.blockId).sort(), [...preIds].sort());
  assert.ok(res.createdBlocks.length >= 1, '未覆盖消息应新切成任务块');

  // 所有 T902 块全部 terminal：无 active 残留
  const all = ledger.blocksOfTask('T902');
  assert.equal(ledger.blocksOfTask('T902', ['active']).length, 0, 'close 后不得残留 active 任务块');
  assert.ok(all.length >= 3);
  for (const b of all) {
    assert.equal(b.status, 'cleaned', `block ${b.blockId} status=${b.status}`);
    assert.ok(b.coldPath, `block ${b.blockId} 缺 coldPath`);
    assert.ok(existsSync(dataRoot + '/' + b.coldPath), `cache file missing: ${b.coldPath}`);
    const payload = JSON.parse(readFileSync(dataRoot + '/' + b.coldPath, 'utf8'));
    assert.equal(payload.blockId, b.blockId);
    assert.equal(payload.taskId, 'T902');
  }
  // 指针列全被清理的任务块（预切 + 新切）
  const pointer = JSON.parse(ledger.getAccount(sid, 'task_pointer:T902'));
  assert.equal(pointer.terminal, 'closed');
  assert.deepEqual([...pointer.blockIds].sort(), all.map((b) => b.blockId).sort());
  for (const id of preIds) assert.ok(pointer.blockIds.includes(id), `pointer missing pre-split block ${id}`);
  assert.equal(res.pointers.length, 1);
  assert.deepEqual([...res.pointers[0].blockIds].sort(), all.map((b) => b.blockId).sort());

  // 出站：不注入任务块摘要；只注入一次任务指针（含全部 blockIds）；原文仍在 messages 中且最新 user 不被吞
  const out = buildOutbound(sid, msgs, ledger);
  for (const id of preIds) assert.ok(!out.injectedBlocks.includes(id), `pre-split block ${id} still injected`);
  for (const b of all) assert.ok(!out.injectedBlocks.includes(b.blockId), `cleaned block ${b.blockId} injected`);
  const text = textOfOut(out);
  assert.ok(text.includes('task T902 已结束并清理'));
  for (const id of pointer.blockIds) assert.ok(text.includes(id), `pointer text missing ${id}`);
  assert.ok(!text.includes('pre1:') && !text.includes('pre2:'));
  assert.ok(text.includes('验收：T902 通过（任务完成）'));
  // 账本消息行不丢、coverage 守恒
  assert.equal(ledger.messagesOf(sid).length, msgs.length);
  assertCoverageIntegrity(ledger, sid);

  // 重复关闭幂等：无新块、指针不变、块数不变
  const blocksBefore = all.length;
  const res2 = await cleanTaskClosed({ taskId: 'T902', ledger, cfg, dataRoot, originals, summarizer: sumOf('close2'), now: Date.now() + 2000 });
  assert.equal(res2.createdBlocks.length, 0);
  assert.equal(res2.cleanedExistingBlocks.length, 0);
  assert.equal(ledger.blocksOfTask('T902').length, blocksBefore);
  assert.deepEqual(JSON.parse(ledger.getAccount(sid, 'task_pointer:T902')).blockIds, pointer.blockIds);
  assertCoverageIntegrity(ledger, sid);
});

test('T019-2 cancel：预切 active 任务块 → 全部 cleaned + cache + 指针「已取消并清理」', async (t) => {
  const { cfg, dataRoot, ledger } = setup(t);
  const sid = 's19b';
  const msgs = [
    msg('user', '派活：T903（取消场景）请执行'),
    msg('user', 'T903 运行消息一'),
    msg('user', 'T903 运行消息二'),
    msg('user', 'T903 运行消息三'),
    msg('user', '取消：T903 不做了'),
  ];
  attributeMessages({ sessionId: sid, messages: msgs, ledger });
  const originals = originalsOf(msgs);
  const refs = msgs.map(refOf);
  const pre = await compressRange({ sessionId: sid, refs: refs.slice(0, 2), originals, summarizer: sumOf('pre'), ledger, cfg, trigger: 'soft-threshold:T903', kind: 'task', taskId: 'T903', generation: 0, classKey: 'task:T903' });
  assert.equal(pre.length, 1);
  assert.equal(ledger.blocksOfTask('T903', ['active']).length, 1);

  const res = await cleanTaskCancelled({ taskId: 'T903', ledger, cfg, dataRoot, originals, summarizer: sumOf('cancel'), now: Date.now() + 1000 });
  assert.equal(res.cleanedExistingBlocks.length, 1);
  assert.equal(ledger.blocksOfTask('T903', ['active']).length, 0);
  const all = ledger.blocksOfTask('T903');
  for (const b of all) {
    assert.equal(b.status, 'cleaned');
    assert.ok(b.coldPath && existsSync(dataRoot + '/' + b.coldPath));
  }
  const pointer = JSON.parse(ledger.getAccount(sid, 'task_pointer:T903'));
  assert.equal(pointer.terminal, 'cancelled');
  assert.deepEqual([...pointer.blockIds].sort(), all.map((b) => b.blockId).sort());
  assert.ok(pointer.blockIds.includes(pre[0].blockId));
  assert.equal(ledger.getTaskLink(sid, 'T903').state, 'cancelled');
  const out = buildOutbound(sid, msgs, ledger);
  const text = textOfOut(out);
  assert.ok(text.includes('task T903 已取消并清理'));
  assert.ok(!out.injectedBlocks.includes(pre[0].blockId));
  assertCoverageIntegrity(ledger, sid);
});

test('T019-3 写缓存失败保持 active + 事件 cache_write_failed；sweep 恢复后 cleaned 且指针补全', async (t) => {
  const { cfg, dataRoot, ledger } = setup(t);
  const sid = 's19c';
  const msgs = [
    msg('user', '派活：T905（缓存失败场景）请执行'),
    msg('user', 'T905 运行消息一'),
    msg('user', 'T905 运行消息二'),
    msg('user', 'T905 运行消息三'),
    msg('user', '验收：T905 通过（任务完成）'),
  ];
  attributeMessages({ sessionId: sid, messages: msgs, ledger });
  const originals = originalsOf(msgs);
  const refs = msgs.map(refOf);
  const pre = await compressRange({ sessionId: sid, refs: refs.slice(0, 2), originals, summarizer: sumOf('pre'), ledger, cfg, trigger: 'soft-threshold:T905', kind: 'task', taskId: 'T905', generation: 0, classKey: 'task:T905' });
  const preId = pre[0].blockId;
  // 在该块缓存文件路径处放同名目录 → writeCacheEntry 的 rename 失败（仅影响该块）
  const cachePath = cacheFilePath(dataRoot, sid, preId);
  mkdirSync(cachePath, { recursive: true });

  const res = await cleanTaskClosed({ taskId: 'T905', ledger, cfg, dataRoot, originals, summarizer: sumOf('close'), now: Date.now() + 1000 });
  assert.equal(res.errors.filter((e) => e.blockId === preId).length, 1, '应记录该块写缓存失败');
  const afterFail = ledger.blockById(sid, preId);
  assert.equal(afterFail.status, 'active', '写缓存失败必须保持 active');
  assert.equal(afterFail.coldPath, null);
  const ev = ledger.events(sid, 50).filter((e) => e.blockId === preId && e.type === 'cache_write_failed');
  assert.equal(ev.length, 1);
  // 指针不含失败块（它仍 active 按摘要注入）；其余新切块 cleaned 并在指针里
  const pointer1 = JSON.parse(ledger.getAccount(sid, 'task_pointer:T905'));
  assert.ok(!pointer1.blockIds.includes(preId), '失败块不应进指针');
  const cleanedNew = ledger.blocksOfTask('T905', ['cleaned']);
  assert.ok(cleanedNew.length >= 1);
  for (const b of cleanedNew) assert.ok(pointer1.blockIds.includes(b.blockId));
  const outFail = buildOutbound(sid, msgs, ledger);
  assert.ok(outFail.injectedBlocks.includes(preId), 'failed cache block stays active and injected');
  assert.ok(textOfOut(outFail).includes('pre:'));
  assert.ok(!ledger.getAccount(sid, 'task_pointer:T905').includes(preId));

  // 恢复：删掉目录，sweep 的 task-recover 路径把 closed 任务的 active 任务块写缓存→cleaned→指针补全
  rmSync(cachePath, { recursive: true, force: true });
  const sweep = sweepNontask({ ledger, cfg, dataRoot, now: Date.now() + 5000 });
  assert.ok(sweep.recovered.includes(preId), `sweep.recovered=${JSON.stringify(sweep.recovered)}`);
  const recovered = ledger.blockById(sid, preId);
  assert.equal(recovered.status, 'cleaned');
  assert.ok(recovered.coldPath && existsSync(dataRoot + '/' + recovered.coldPath));
  assert.equal(ledger.blocksOfTask('T905', ['active']).length, 0);
  const pointer2 = JSON.parse(ledger.getAccount(sid, 'task_pointer:T905'));
  assert.ok(pointer2.blockIds.includes(preId), '恢复后指针应补全失败块');
  assert.deepEqual([...pointer2.blockIds].sort(), ledger.blocksOfTask('T905', ['cleaned', 'archived']).map((b) => b.blockId).sort());
  assertCoverageIntegrity(ledger, sid);
});

test('T019-4 reopen 后旧块保持 cleaned 且原文回填；再次关闭 generation 递增、coverage 守恒', async (t) => {
  const { cfg, dataRoot, ledger } = setup(t);
  const sid = 's19d';
  const msgs = [
    msg('user', '派活：T904（reopen 场景）请执行'),
    msg('user', 'T904 运行消息一'),
    msg('user', 'T904 运行消息二'),
    msg('user', 'T904 运行消息三'),
    msg('user', '验收：T904 通过（任务完成）'),
  ];
  attributeMessages({ sessionId: sid, messages: msgs, ledger });
  const originals = originalsOf(msgs);
  const refs = msgs.map(refOf);
  const pre = await compressRange({ sessionId: sid, refs: refs.slice(0, 2), originals, summarizer: sumOf('pre'), ledger, cfg, trigger: 'soft-threshold:T904', kind: 'task', taskId: 'T904', generation: 0, classKey: 'task:T904' });
  const preId = pre[0].blockId;

  const close1 = await cleanTaskClosed({ taskId: 'T904', ledger, cfg, dataRoot, originals, summarizer: sumOf('c1'), now: Date.now() + 1000 });
  assert.equal(close1.cleanedExistingBlocks.length, 1);
  const gen1 = close1.generation;
  assert.equal(gen1, 1, '首次关闭新块 generation = max(existing 0)+1');
  const blocksAfter1 = ledger.blocksOfTask('T904');
  assert.ok(blocksAfter1.every((b) => b.status === 'cleaned'));
  for (const b of close1.createdBlocks) assert.equal(b.generation, 1);
  const gen1Ids = blocksAfter1.map((b) => b.blockId);

  // reopen：旧块保持 cleaned、不回注；coverage 释放 → 原文重新出站
  cleanTaskReopened({ taskId: 'T904', ledger, now: Date.now() + 2000 });
  assert.equal(ledger.getTaskLink(sid, 'T904').state, 'reopened');
  for (const b of ledger.blocksOfTask('T904')) assert.equal(b.status, 'cleaned', 'reopen 不改旧块状态');
  const outReopen = buildOutbound(sid, msgs, ledger);
  assert.ok(!outReopen.injectedBlocks.includes(preId));
  assert.ok(textOfOut(outReopen).includes('派活：T904'));
  assert.ok(textOfOut(outReopen).includes('T904 运行消息三'));
  assert.ok(!textOfOut(outReopen).includes('pre:'));
  assertCoverageIntegrity(ledger, sid);

  // 再次关闭：旧块不动；未覆盖消息新切块 generation = max(1)+1 = 2；指针列全（旧+新）
  const close2 = await cleanTaskClosed({ taskId: 'T904', ledger, cfg, dataRoot, originals, summarizer: sumOf('c2'), now: Date.now() + 3000 });
  assert.equal(close2.cleanedExistingBlocks.length, 0, 'reopen 后无 active 旧块');
  assert.ok(close2.createdBlocks.length >= 1);
  assert.equal(close2.generation, 2);
  for (const b of close2.createdBlocks) assert.equal(b.generation, 2);
  const all = ledger.blocksOfTask('T904');
  assert.ok(all.every((b) => b.status === 'cleaned'));
  for (const id of gen1Ids) assert.ok(all.some((b) => b.blockId === id), '旧块保留');
  const pointer = JSON.parse(ledger.getAccount(sid, 'task_pointer:T904'));
  assert.deepEqual([...pointer.blockIds].sort(), all.map((b) => b.blockId).sort());
  assertCoverageIntegrity(ledger, sid);

  // 第三次重复关闭：幂等，不新增块
  const count = all.length;
  const close3 = await cleanTaskClosed({ taskId: 'T904', ledger, cfg, dataRoot, originals, summarizer: sumOf('c3'), now: Date.now() + 4000 });
  assert.equal(close3.createdBlocks.length, 0);
  assert.equal(close3.cleanedExistingBlocks.length, 0);
  assert.equal(ledger.blocksOfTask('T904').length, count);
  assertCoverageIntegrity(ledger, sid);
});
