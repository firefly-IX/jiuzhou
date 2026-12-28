// 单测：W1–W6 + 账本 write-once + 分块 + 预算门
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openLedger } from '../lib/ledger.js';
import { refOf } from '../lib/refs.js';
import { estimateMessageTokens, estimateMessagesTokens } from '../lib/estimator.js';
import { buildOutbound } from '../lib/outbound.js';
import { compressRange, splitChunks, CompressionRejected, CompressionFailed } from '../lib/compress.js';
import { preflight } from '../lib/gate.js';
import { makeTmpRoot, removeTmpRoot, makeMessages, smallConfig, msg } from './helpers.mjs';

function withLedger(fn) {
  const dir = makeTmpRoot();
  const ledger = openLedger(dir);
  return Promise.resolve()
    .then(() => fn(ledger))
    .finally(() => { try { ledger.close(); } catch { /* ignore */ } removeTmpRoot(dir); });
}

test('W5 splitChunks: 连续、互斥、每块 ≤ maxBlockTokens，且每条消息只出现一次', () => {
  const msgs = makeMessages(5, 97, 'split');
  const refs = msgs.map(refOf);
  for (const m of msgs) assert.ok(estimateMessageTokens(m) <= 200);
  const chunks = splitChunks(msgs, refs, 200);
  assert.ok(chunks.length >= 2);
  const seen = [];
  for (const c of chunks) {
    assert.ok(c.estTokens <= 200);
    for (const r of c.refs) seen.push(r);
    // 连续：chunk 的 refs 在原顺序中相邻
    const idx = c.refs.map((r) => refs.indexOf(r));
    for (let i = 1; i < idx.length; i++) assert.equal(idx[i], idx[i - 1] + 1);
  }
  assert.deepEqual(seen, refs);
});

test('W1/W2: 无原文拒绝、已覆盖拒绝；W3 write-once 触发器；W4 一 ref 一块', () => withLedger(async (ledger) => {
  const sid = 's-unit';
  ledger.ensureSession(sid);
  const orig = makeMessages(2, 97, 'w1');
  ledger.ingestMessages(sid, orig);
  const originals = new Map(orig.map((m) => [refOf(m), m]));
  const cfg = smallConfig({ windowTokens: 800, outputReserveTokens: 200, hardBudgetTokens: 600, softThresholdTokens: 150 });
  const summarizer = async () => 'short-summary';
  const refs = orig.map(refOf);

  // W1：账本无原文
  await assert.rejects(
    compressRange({ sessionId: sid, refs, originals: new Map(), summarizer, ledger, cfg, trigger: 'test' }),
    (e) => e instanceof CompressionRejected && e.code === 'missing-original'
  );
  assert.equal(ledger.stats(sid).blocks, 0);

  // 正常压缩
  const blocks = await compressRange({ sessionId: sid, refs, originals, summarizer, ledger, cfg, trigger: 'test' });
  assert.equal(blocks.length, 1);
  assert.equal(ledger.stats(sid).blocks, 1);
  assert.equal(ledger.coveredRefs(sid).size, 2);

  // W2：输入含已覆盖 ref → 拒绝（禁套娃）
  await assert.rejects(
    compressRange({ sessionId: sid, refs: [refs[0]], originals, summarizer, ledger, cfg, trigger: 'test' }),
    (e) => e instanceof CompressionRejected && e.code === 'input-overlap'
  );
  assert.equal(ledger.stats(sid).blocks, 1);

  // W3：write-once（触发器直接 UPDATE summary 被拒绝）
  assert.throws(
    () => ledger.db.prepare(`UPDATE blocks SET summary = 'hacked' WHERE block_id = ?`).run(blocks[0].blockId),
    /write-once/
  );

  // W4：coverage 唯一（同一 ref 再建块 UNIQUE 冲突）
  assert.throws(
    () => ledger.createBlock(sid, { refs: [refs[0]], summary: 'dup', trigger: 'test' }),
    /UNIQUE|constraint/i
  );
  assert.equal(ledger.stats(sid).blocks, 1);
}));

test('W6: 出站单层（原文不注入、摘要一次、非活跃块移出）', () => withLedger(async (ledger) => {
  const sid = 's-w6';
  ledger.ensureSession(sid);
  const orig = makeMessages(4, 97, 'w6');
  ledger.ingestMessages(sid, orig);
  const originals = new Map(orig.map((m) => [refOf(m), m]));
  const cfg = smallConfig({ windowTokens: 800, outputReserveTokens: 200, hardBudgetTokens: 600, softThresholdTokens: 150 });
  const refs = orig.map(refOf);
  const blocks = await compressRange({
    sessionId: sid, refs: refs.slice(0, 2), originals,
    summarizer: async () => 'block-summary-text', ledger, cfg, trigger: 'test',
  });

  const out1 = buildOutbound(sid, orig, ledger);
  assert.equal(out1.injectedBlocks.length, 1);
  assert.equal(out1.injectedBlocks[0], blocks[0].blockId);
  const summaryMsgs = out1.messages.filter((m) => typeof m.content === 'string' && m.content.startsWith('[context-pack'));
  assert.equal(summaryMsgs.length, 1);
  // 覆盖原文不注入：前 2 条不在 out 中
  assert.equal(out1.messages.filter((m) => refOf(m) === refs[0]).length, 0);
  assert.equal(out1.messages.filter((m) => refOf(m) === refs[1]).length, 0);
  // 未覆盖原文保留
  assert.equal(out1.messages.filter((m) => refOf(m) === refs[2]).length, 1);
  assert.equal(out1.messages.length, 3);

  // 归档后：覆盖原文不注入、摘要也不注入（移出语义）
  ledger.archiveBlock(sid, blocks[0].blockId, 'test');
  const out2 = buildOutbound(sid, orig, ledger);
  assert.equal(out2.injectedBlocks.length, 0);
  assert.equal(out2.messages.length, 2);
  assert.deepEqual(out2.messages.map(refOf), [refs[2], refs[3]]);
}));

test('压缩失败路径零写入：空摘要/超预算/异常都是 CompressionFailed', () => withLedger(async (ledger) => {
  const sid = 's-fail';
  ledger.ensureSession(sid);
  const orig = makeMessages(3, 97, 'fail');
  ledger.ingestMessages(sid, orig);
  const originals = new Map(orig.map((m) => [refOf(m), m]));
  const refs = orig.map(refOf);
  const cfg = smallConfig({ windowTokens: 800, outputReserveTokens: 200, hardBudgetTokens: 600, softThresholdTokens: 150, maxSummaryTokens: 10 });

  await assert.rejects(
    compressRange({ sessionId: sid, refs, originals, summarizer: async () => 'x'.repeat(200), ledger, cfg, trigger: 'test' }),
    (e) => e instanceof CompressionFailed && e.code === 'summary-over-budget'
  );
  await assert.rejects(
    compressRange({ sessionId: sid, refs, originals, summarizer: async () => '', ledger, cfg, trigger: 'test' }),
    (e) => e instanceof CompressionFailed && e.code === 'empty-summary'
  );
  await assert.rejects(
    compressRange({ sessionId: sid, refs, originals, summarizer: async () => { throw new Error('boom'); }, ledger, cfg, trigger: 'test' }),
    (e) => e instanceof CompressionFailed && e.code === 'summarizer-error'
  );
  assert.equal(ledger.stats(sid).blocks, 0);
  assert.equal(ledger.coveredRefs(sid).size, 0);
  // 原文仍在调用方（originals 完整）
  for (const r of refs) assert.ok(originals.has(r));
}));

test('gate: est ≤ T_soft 直接发；T_soft < est ≤ B 无未覆盖时不压直接发', () => withLedger(async (ledger) => {
  const sid = 's-gate-send';
  ledger.ensureSession(sid);
  const orig = makeMessages(4, 30, 'g1'); // 每条 ~ ceil(30/1.6)+4 = 23
  ledger.ingestMessages(sid, orig);
  const originals = new Map(orig.map((m) => [refOf(m), m]));
  const total = estimateMessagesTokens(orig);
  const cfg = smallConfig({ windowTokens: 800, outputReserveTokens: 200, hardBudgetTokens: 600, softThresholdTokens: total + 10 });
  const body = { model: 'm', messages: orig };
  const d = await preflight({ sessionId: sid, body, originals, ledger, cfg, summarizer: undefined });
  assert.equal(d.action, 'send');
  assert.equal(d.body.messages.length, 4);
  assert.equal(ledger.stats(sid).blocks, 0);
}));

test('gate: 摘要不可用 → 本地拒绝 compression-failed（fail-closed）', () => withLedger(async (ledger) => {
  const sid = 's-gate-nosum';
  ledger.ensureSession(sid);
  const orig = makeMessages(6, 97, 'gn');
  ledger.ingestMessages(sid, orig);
  const originals = new Map(orig.map((m) => [refOf(m), m]));
  const cfg = smallConfig({ windowTokens: 300, outputReserveTokens: 100, hardBudgetTokens: 200, softThresholdTokens: 100 });
  const body = { model: 'm', messages: orig };
  const d = await preflight({ sessionId: sid, body, originals, ledger, cfg, summarizer: undefined });
  assert.equal(d.action, 'reject');
  assert.equal(d.reason, 'compression-failed');
  assert.equal(d.status, 500);
  assert.equal(ledger.stats(sid).blocks, 0);
  assert.equal(body.messages.length, 6); // 原文不丢
}));
