// qa-t1t5.mjs — T1/T5 在隔离环境（DSH_HOME 指向隔离目录、DSH_PROFILE_DIR 指向隔离 profile）下跑
// 运行：设置 DSH_HOME 与 DSH_PROFILE_DIR 后 node test/qa-t1t5.mjs
// 账本落在 %DSH_HOME%\context-pack\ledger.db（不碰真实 ~/.dsh / desktop profile / 活会话）。
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { dataRootOf, loadConfig } from '../lib/config.js';
import { openLedger } from '../lib/ledger.js';
import { refOf } from '../lib/refs.js';
import { estimateMessagesTokens } from '../lib/estimator.js';
import { compressRange, CompressionRejected } from '../lib/compress.js';
import { installFetchChain, FETCH_MARKER } from '../lib/intercept.js';
import { makeMessages } from './helpers.mjs';

const URL = 'https://upstream.invalid/v1/chat/completions';
const results = { env: {}, t1: {}, t5a: {}, t5b: {}, pass: false };

function checkEnv() {
  const home = process.env.DSH_HOME;
  const profileDir = process.env.DSH_PROFILE_DIR;
  assert.ok(home, 'DSH_HOME must be set to an isolated directory');
  const realHome = resolve(homedir(), '.dsh');
  assert.notEqual(resolve(home).toLowerCase(), realHome.toLowerCase(), 'DSH_HOME must not be the real ~/.dsh');
  assert.ok(profileDir, 'DSH_PROFILE_DIR must point to an isolated profile dir');
  assert.ok(existsSync(profileDir), `profile dir must exist: ${profileDir}`);
  results.env = { DSH_HOME: home, DSH_PROFILE_DIR: profileDir };
}

async function callChat(body, calls, fetcher) {
  return fetcher(URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-dsh-session-id': body.__sid },
    body: JSON.stringify({ model: body.model, messages: body.messages }),
  });
}

async function run() {
  checkEnv();
  const cfg = loadConfig({
    enabled: true,
    windowTokens: 800, outputReserveTokens: 200, hardBudgetTokens: 600, softThresholdTokens: 150,
    maxBlockTokens: 200, summaryBudgetRatio: 0.1, maxSummaryTokens: 30, summaryTimeoutMs: 2000,
    nontask: { keepRecentBlocks: 2 },
  });
  const dataRoot = dataRootOf(cfg);
  assert.ok(resolve(dataRoot).toLowerCase().startsWith(resolve(process.env.DSH_HOME, 'context-pack').toLowerCase()),
    `ledger dataRoot must be inside DSH_HOME/context-pack, got ${dataRoot}`);
  results.env.dataRoot = dataRoot;
  const ledger = openLedger(dataRoot);

  try {
    // ---------- T1 ----------
    {
      const calls = [];
      let summarizeCalls = 0;
      const summarizer = async ({ blockIndex }) => { summarizeCalls++; return `S${blockIndex}-` + 'x'.repeat(10); };
      const fakeUpstream = async (input, init) => {
        const body = init?.body ? JSON.parse(init.body) : null;
        calls.push({ url: typeof input === 'string' ? input : input?.url, body });
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
      };
      const inst = installFetchChain({ ledger, cfg, summarizer, pristineFetch: fakeUpstream });
      assert.equal(globalThis.fetch[FETCH_MARKER], true);

      const msgs = makeMessages(8, 97, `qa-t1-${Date.now()}`);
      const sid = `QA-T1-${Date.now()}`;
      const body = { __sid: sid, model: 'mock-model', messages: msgs };
      const r1 = await callChat(body, calls, globalThis.fetch);
      assert.equal(r1.status, 200);
      const blocks1 = ledger.stats(sid).blocks;
      const cov1 = ledger.coveredRefs(sid).size;
      const est1 = estimateMessagesTokens(calls[0].body.messages);

      const r2 = await callChat(body, calls, globalThis.fetch);
      assert.equal(r2.status, 200);
      assert.equal(calls.length, 2);
      assert.equal(summarizeCalls, 2, 're-send must not re-summarize');
      assert.equal(ledger.stats(sid).blocks, blocks1, 'blocks unchanged on re-send');
      assert.equal(ledger.coveredRefs(sid).size, cov1, 'coverage unchanged on re-send');
      const est2 = estimateMessagesTokens(calls[1].body.messages);
      assert.ok(est2 <= est1, 'est tokens non-increasing');
      assert.deepEqual(calls[1].body.messages, calls[0].body.messages, 'outbound stable (no nesting)');

      // 套娃尝试被 W2 拒绝
      const originals = new Map(msgs.map((m) => [refOf(m), m]));
      const coveredRef = [...ledger.coveredRefs(sid).keys()][0];
      await assert.rejects(
        compressRange({ sessionId: sid, refs: [coveredRef], originals, summarizer, ledger, cfg, trigger: 'nest-attempt' }),
        (e) => e instanceof CompressionRejected && e.code === 'input-overlap'
      );

      results.t1 = {
        status: 200, upstreamCalls: calls.length, summarizeCalls, blocks: blocks1, coverage: cov1,
        coveredRefsNotSent: calls[1].body.messages.every((m) => !ledger.coveredRefs(sid).has(refOf(m))),
        estFirst: est1, estSecond: est2,
      };
      inst.uninstall();
    }

    // ---------- T5-A 超窗本地拒绝 + 上游 0 次 ----------
    {
      const calls = [];
      const summarizer = async () => 's'.repeat(40);
      const fakeUpstream = async (input, init) => {
        calls.push({ url: typeof input === 'string' ? input : input?.url, body: init?.body ? JSON.parse(init.body) : null });
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
      };
      const cfgA = loadConfig({
        windowTokens: 300, outputReserveTokens: 100, hardBudgetTokens: 120, softThresholdTokens: 60,
        maxBlockTokens: 1000, summaryBudgetRatio: 0.1, maxSummaryTokens: 40, summaryTimeoutMs: 2000,
        nontask: { keepRecentBlocks: 2 },
      });
      const inst = installFetchChain({ ledger, cfg: cfgA, summarizer, pristineFetch: fakeUpstream });
      const msgs = makeMessages(12, 97, `qa-t5a-${Date.now()}`);
      const sid = `QA-T5A-${Date.now()}`;
      const body = { __sid: sid, model: 'mock-model', messages: msgs };
      const r = await callChat(body, calls, globalThis.fetch);
      assert.equal(r.status, 422);
      assert.equal(calls.length, 0, 'upstream must receive 0 over-window requests');
      const j = await r.json();
      assert.equal(j.error.reason, 'over-budget');
      assert.ok(j.error.detail.estTokens > j.error.detail.B);
      assert.equal(body.messages.length, 12, 'original in caller intact');
      results.t5a = {
        status: 422, reason: j.error.reason, upstreamCalls: calls.length,
        estTokens: j.error.detail.estTokens, B: j.error.detail.B, excess: j.error.detail.excess,
        compressedBlocks: j.error.detail.compressedBlocks, messagesRows: ledger.stats(sid).messages,
      };
      inst.uninstall();
    }

    // ---------- T5-B 摘要失败拒绝且原文不丢 ----------
    {
      const calls = [];
      const summarizer = async () => { throw new Error('model down'); };
      const fakeUpstream = async () => { calls.push({}); return new Response('{}', { status: 200 }); };
      const cfgB = loadConfig({
        windowTokens: 300, outputReserveTokens: 100, hardBudgetTokens: 200, softThresholdTokens: 100,
        maxBlockTokens: 1000, summaryBudgetRatio: 0.1, maxSummaryTokens: 40, summaryTimeoutMs: 2000,
      });
      const inst = installFetchChain({ ledger, cfg: cfgB, summarizer, pristineFetch: fakeUpstream });
      const msgs = makeMessages(6, 97, `qa-t5b-${Date.now()}`);
      const sid = `QA-T5B-${Date.now()}`;
      const body = { __sid: sid, model: 'mock-model', messages: msgs };
      const r = await callChat(body, calls, globalThis.fetch);
      assert.equal(r.status, 500);
      assert.equal(calls.length, 0, 'summary failure must not reach upstream');
      const j = await r.json();
      assert.equal(j.error.reason, 'compression-failed');
      assert.equal(ledger.stats(sid).blocks, 0, 'zero write on failure');
      assert.equal(ledger.coveredRefs(sid).size, 0);
      assert.equal(body.messages.length, 6, 'original messages intact in caller');
      results.t5b = {
        status: 500, reason: j.error.reason, upstreamCalls: calls.length,
        blocks: ledger.stats(sid).blocks, coverage: ledger.coveredRefs(sid).size,
        messagesRows: ledger.stats(sid).messages, originalsIntact: body.messages.length,
      };
      inst.uninstall();
    }

    results.pass = true;
  } finally {
    try { globalThis.fetch?.__dshUninstall?.(); } catch { /* ignore */ }
    try { ledger.close(); } catch { /* ignore */ }
  }
  console.log(JSON.stringify(results, null, 2));
}

run().catch((e) => {
  console.error('QA T1/T5 FAILED:', e?.stack || e);
  process.exit(1);
});
