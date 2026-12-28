// T1 / T5 端到端（经 fetch 链拦截 + 假上游计数）
// T1（单块只压一次/禁套娃）：同会话多次重发 → 已覆盖块不再压、不套娃、出站单层、token 不增。
// T5（活任务超窗）：本地拒绝、上游 0 次超窗请求；摘要失败拒绝且原文不丢。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openLedger } from '../lib/ledger.js';
import { refOf } from '../lib/refs.js';
import { estimateMessagesTokens } from '../lib/estimator.js';
import { buildOutbound } from '../lib/outbound.js';
import { compressRange, CompressionRejected } from '../lib/compress.js';
import { installFetchChain, foreignFetchDetected, FETCH_MARKER } from '../lib/intercept.js';
import {
  makeTmpRoot, removeTmpRoot, makeMessages, smallConfig, installFakeUpstream, postChat,
} from './helpers.mjs';

const URL = 'https://upstream.invalid/v1/chat/completions';

async function withIntercept(cfgOverrides, fn) {
  const dir = makeTmpRoot('ctxpack-t-');
  const ledger = openLedger(dir);
  const calls = [];
  const realFetch = globalThis.fetch;
  installFakeUpstream(globalThis, calls);
  const cfg = smallConfig(cfgOverrides);
  const ctx = { ledger, cfg, calls, realFetch, dir };
  ctx.uninstall = () => { try { globalThis.fetch?.__dshUninstall?.(); } catch { /* ignore */ } };
  try {
    await fn(ctx);
  } finally {
    ctx.uninstall();
    globalThis.fetch = realFetch;
    try { ledger.close(); } catch { /* ignore */ }
    removeTmpRoot(dir);
  }
}

test('T1: 单块只压一次 / 禁套娃 / 出站单层 / token 不增', async () => {
  let summarizeCalls = 0;
  const summarizer = async ({ blockIndex }) => { summarizeCalls++; return `S${blockIndex}-` + 'x'.repeat(10); };
  await withIntercept({
    windowTokens: 800, outputReserveTokens: 200, hardBudgetTokens: 600, softThresholdTokens: 150,
    maxBlockTokens: 200, summaryBudgetRatio: 0.1, maxSummaryTokens: 30, summaryTimeoutMs: 2000,
    nontask: { keepRecentBlocks: 2 },
  }, async ({ ledger, cfg, calls }) => {
    const fakeUpstream = globalThis.fetch;
    const inst = installFetchChain({ ledger, cfg, summarizer, pristineFetch: fakeUpstream });
    assert.equal(globalThis.fetch[FETCH_MARKER], true);
    assert.equal(foreignFetchDetected(globalThis), false);

    const msgs = makeMessages(8, 97, 't1');
    const body = { model: 'mock-model', messages: msgs };
    const sid = 'T1-session';
    const r1 = await postChat(URL, body, sid);
    assert.equal(r1.status, 200);
    assert.equal(calls.length, 1);
    assert.ok(summarizeCalls >= 1);

    const blocksAfter1 = ledger.stats(sid).blocks;
    const coveredCount = ledger.coveredRefs(sid).size;
    const sent1 = calls[0].body.messages;
    const est1 = estimateMessagesTokens(sent1);

    // 第二次完全相同请求：已覆盖块不再压，不套娃
    const r2 = await postChat(URL, body, sid);
    assert.equal(r2.status, 200);
    assert.equal(calls.length, 2);
    assert.equal(summarizeCalls, 2, '第二次请求不得新增压缩调用');
    assert.equal(ledger.stats(sid).blocks, blocksAfter1, '块数不增');
    assert.equal(ledger.coveredRefs(sid).size, coveredCount, '覆盖集不增');
    const sent2 = calls[1].body.messages;
    assert.deepEqual(sent2, sent1, '出站稳定（摘要+未覆盖原文，无套娃）');
    const est2 = estimateMessagesTokens(sent2);
    assert.ok(est2 <= est1, 'token 不增');

    // 出站单层：被覆盖原文不在 sent 中，摘要消息恰为块数
    const sentRefs = sent2.map(refOf);
    const covered = ledger.coveredRefs(sid);
    for (const ref of covered.keys()) assert.ok(!sentRefs.includes(ref), '被覆盖原文不得注入');
    const summaryMsgs = sent2.filter((m) => typeof m.content === 'string' && m.content.startsWith('[context-pack'));
    assert.equal(summaryMsgs.length, blocksAfter1);
    const outNow = buildOutbound(sid, msgs, ledger);
    assert.equal(outNow.injectedBlocks.length, blocksAfter1);

    // 直接尝试再压已覆盖 ref → W2 拒绝（禁套娃）
    const originals = new Map(msgs.map((m) => [refOf(m), m]));
    const coveredRef = [...covered.keys()][0];
    await assert.rejects(
      compressRange({ sessionId: sid, refs: [coveredRef], originals, summarizer, ledger, cfg, trigger: 'nest-attempt' }),
      (e) => e instanceof CompressionRejected && e.code === 'input-overlap'
    );

    inst.uninstall();
    assert.equal(globalThis.fetch, fakeUpstream, '卸载后恢复原始 fetch');
    assert.equal(globalThis.fetch[FETCH_MARKER], undefined);
  });
});

test('T5-A: 活任务超窗 → 本地拒绝 422、上游 0 次请求、错误含细节', async () => {
  let summarizeCalls = 0;
  const summarizer = async () => { summarizeCalls++; return 's'.repeat(40); };
  await withIntercept({
    windowTokens: 300, outputReserveTokens: 100, hardBudgetTokens: 120, softThresholdTokens: 60,
    maxBlockTokens: 1000, summaryBudgetRatio: 0.1, maxSummaryTokens: 40, summaryTimeoutMs: 2000,
    nontask: { keepRecentBlocks: 2 },
  }, async ({ ledger, cfg, calls }) => {
    installFetchChain({ ledger, cfg, summarizer, pristineFetch: globalThis.fetch });
    const msgs = makeMessages(12, 97, 't5a');
    const sid = 'T5A-session';
    const body = { model: 'mock-model', messages: msgs };
    const r = await postChat(URL, body, sid);
    assert.equal(r.status, 422);
    assert.equal(calls.length, 0, '上游 0 次请求（未超窗请求）');
    const j = await r.json();
    assert.equal(j.error.type, 'dsh-context-pack-reject');
    assert.equal(j.error.reason, 'over-budget');
    assert.equal(j.error.detail.B, 120);
    assert.ok(j.error.detail.estTokens > 120);
    assert.equal(typeof j.error.detail.excess, 'number');
    assert.equal(typeof j.error.detail.compressedBlocks, 'number');
    assert.ok(summarizeCalls >= 1);
    // 原文未丢：调用方 body 不变，账本 messages 行 12
    assert.equal(body.messages.length, 12);
    assert.equal(ledger.stats(sid).messages, 12);
    assert.ok(ledger.stats(sid).cleanRuns >= 1, '记录强制清理运行');
    assert.ok(ledger.events(sid).some((e) => e.type === 'rejected'));
  });
});

test('T5-A2: 强压+归档后回到预算内 → 发送（归档消耗不超 keepRecentBlocks；D2 最新 user 原文保留）', async () => {
  const summarizer = async () => 's'.repeat(40);
  await withIntercept({
    // D2：最新 user 消息（index 10，约 65 token）必须原文出站；摘要消息含块头（约 66 token），
    // 两活跃块+最新 user≈197 > 预算 150 > 单活跃块+最新 user≈131 → 强压+归档一块后回到预算内（active=1、sent 只剩摘要+最新 user）。
    windowTokens: 300, outputReserveTokens: 100, hardBudgetTokens: 150, softThresholdTokens: 100,
    maxBlockTokens: 1000, summaryBudgetRatio: 0.1, maxSummaryTokens: 40, summaryTimeoutMs: 2000,
    nontask: { keepRecentBlocks: 1 },
  }, async ({ ledger, cfg, calls }) => {
    installFetchChain({ ledger, cfg, summarizer, pristineFetch: globalThis.fetch });
    const msgs = makeMessages(12, 97, 't5a2');
    const latestUser = [...msgs].reverse().find((m) => m.role === 'user');
    const sid = 'T5A2-session';
    const body = { model: 'mock-model', messages: msgs };
    const r = await postChat(URL, body, sid);
    assert.equal(r.status, 200);
    assert.equal(calls.length, 1);
    const stats = ledger.stats(sid);
    assert.equal(stats.blocks, 2);
    assert.equal(stats.activeBlocks, 1, '最老块被归档（移出语义）');
    const sent = calls[0].body.messages;
    assert.equal(sent.length, 2, '只剩 1 个活跃块摘要 + 最新 user 原文');
    assert.ok(estimateMessagesTokens(sent) <= 150);
    // 归档块原文不注入、摘要不注入；除最新 user 外原文均不出现
    const origs = new Set(msgs.filter((m) => m !== latestUser).map(refOf));
    let hasLatestUser = false;
    for (const m of sent) {
      if (refOf(m) === refOf(latestUser)) hasLatestUser = true;
      assert.ok(!origs.has(refOf(m)));
    }
    assert.equal(hasLatestUser, true, 'D2：最新 user 原文逐字出站');
  });
});

test('T5-B: 摘要失败 → 拒绝 500、上游 0 次请求、原文不丢、零写入', async () => {
  const summarizer = async () => { throw new Error('model down'); };
  await withIntercept({
    windowTokens: 300, outputReserveTokens: 100, hardBudgetTokens: 200, softThresholdTokens: 100,
    maxBlockTokens: 1000, summaryBudgetRatio: 0.1, maxSummaryTokens: 40, summaryTimeoutMs: 2000,
  }, async ({ ledger, cfg, calls }) => {
    installFetchChain({ ledger, cfg, summarizer, pristineFetch: globalThis.fetch });
    const msgs = makeMessages(6, 97, 't5b');
    const sid = 'T5B-session';
    const body = { model: 'mock-model', messages: msgs };
    const r = await postChat(URL, body, sid);
    assert.equal(r.status, 500);
    assert.equal(calls.length, 0, '摘要失败不得发往上游');
    const j = await r.json();
    assert.equal(j.error.reason, 'compression-failed');
    assert.equal(ledger.stats(sid).blocks, 0, '失败路径零写入');
    assert.equal(ledger.coveredRefs(sid).size, 0, '覆盖集为空');
    assert.equal(body.messages.length, 6, '原文在调用方不丢');
    assert.equal(ledger.stats(sid).messages, 6, '原文在账本以 ref 记录');
    assert.ok(ledger.events(sid).some((e) => e.type === 'rejected'));
  });
});

test('T5-C: 摘要超预算 → 拒绝 500、零写入；无摘要器 → 拒绝 500、零写入', async () => {
  for (const mode of ['overbudget', 'none']) {
    const summarizer = mode === 'overbudget' ? async () => 'z'.repeat(500) : undefined;
    await withIntercept({
      windowTokens: 300, outputReserveTokens: 100, hardBudgetTokens: 200, softThresholdTokens: 100,
      maxBlockTokens: 1000, summaryBudgetRatio: 0.1, maxSummaryTokens: 20, summaryTimeoutMs: 2000,
    }, async ({ ledger, cfg, calls }) => {
      installFetchChain({ ledger, cfg, summarizer, pristineFetch: globalThis.fetch });
      const msgs = makeMessages(6, 97, `t5c-${mode}`);
      const sid = `T5C-${mode}`;
      const r = await postChat(URL, { model: 'mock-model', messages: msgs }, sid);
      assert.equal(r.status, 500, mode);
      assert.equal(calls.length, 0, mode);
      const j = await r.json();
      assert.equal(j.error.reason, 'compression-failed', mode);
      assert.equal(ledger.stats(sid).blocks, 0, mode);
    });
  }
});

test('H8: 检测到外来 fetch 包装 → 拒绝安装（dual-intercept）', () => {
  const realFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response('foreign');
    const dir = makeTmpRoot('ctxpack-h8-');
    const ledger = openLedger(dir);
    try {
      assert.throws(
        () => installFetchChain({ ledger, cfg: smallConfig() }),
        (e) => e.code === 'dual-intercept'
      );
    } finally {
      ledger.close();
      removeTmpRoot(dir);
    }
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('H9: Node JS 实现 globalThis.fetch（非 [native code]）不误报；可安装/卸载/重装且恢复原引用', () => {
  assert.equal(typeof globalThis.fetch, 'function');
  assert.equal(foreignFetchDetected(globalThis), false, 'raw Node fetch must not be treated as foreign');
  const dir = makeTmpRoot('ctxpack-h9-');
  const ledger = openLedger(dir);
  const before = globalThis.fetch;
  try {
    const inst1 = installFetchChain({ ledger, cfg: smallConfig() });
    assert.equal(typeof globalThis.fetch, 'function');
    assert.equal(globalThis.fetch[FETCH_MARKER], true);
    assert.equal(foreignFetchDetected(globalThis), false, 'own wrapper is not foreign');
    inst1.uninstall();
    assert.equal(globalThis.fetch, before, 'uninstall restores exact original fetch reference');
    const inst2 = installFetchChain({ ledger, cfg: smallConfig() });
    assert.equal(globalThis.fetch[FETCH_MARKER], true);
    inst2.uninstall();
    assert.equal(globalThis.fetch, before, 'second uninstall restores original fetch reference');
    // 真正的外来包装仍被拒绝（H8 兼容）
    globalThis.fetch = async () => new Response('foreign');
    assert.throws(
      () => installFetchChain({ ledger, cfg: smallConfig() }),
      (e) => e.code === 'dual-intercept'
    );
  } finally {
    globalThis.fetch = before;
    try { ledger.close(); } catch { /* ignore */ }
    removeTmpRoot(dir);
  }
});
