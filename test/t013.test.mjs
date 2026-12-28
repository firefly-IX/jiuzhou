// t013.test.mjs — T013 / D-G2-1：摘要错误信息脱敏（响应 detail / 日志 / 事件），fail-closed 不变。
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeTmpRoot, removeTmpRoot, msg } from './helpers.mjs';
import { loadConfig } from '../lib/config.js';
import { openLedger } from '../lib/ledger.js';
import { installFetchChain } from '../lib/intercept.js';
import { contextCompress } from '../lib/tools.js';
import {
  redactSensitive, sanitizeErrorMessage, sanitizeErrorCode, sanitizeErrorDetail,
} from '../lib/sanitize.js';

const enc = (s) => new Response(JSON.stringify(s), { status: 200, headers: { 'content-type': 'application/json' } });
const LEAK_A = 'sk-LEAK-SECRET-AAA';
const LEAK_B = 'sk-LEAK-SECRET-BBB';

test('T013 sanitize：凭据/token/Authorization/sk-/URL query 掩码与长度压平', () => {
  const s = redactSensitive(`upstream 500 Authorization: Bearer ${LEAK_A} api_key ${LEAK_B} https://api.example.com/v1/chat/completions?api_key=${LEAK_B}&x=1`);
  assert.ok(!s.includes(LEAK_A));
  assert.ok(!s.includes(LEAK_B));
  assert.ok(s.includes('[redacted]'));
  assert.ok(s.includes('?[redacted]'));
  assert.ok(!/\n/.test(redactSensitive('a\nb\tc')));
  const long = sanitizeErrorMessage('x'.repeat(500));
  assert.ok(long.length <= 201);
  assert.equal(sanitizeErrorMessage('', 'fallback'), 'fallback');
  assert.equal(sanitizeErrorCode('summarizer-error'), 'summarizer-error');
  assert.equal(sanitizeErrorCode('bad code <script>'), 'error');
  const d = sanitizeErrorDetail({ message: `Bearer ${LEAK_A}`, code: 'ok', errors: [{ error: `${LEAK_B}` }], excess: 7 });
  assert.ok(!JSON.stringify(d).includes(LEAK_A));
  assert.ok(!JSON.stringify(d).includes(LEAK_B));
  assert.equal(d.excess, 7);
});

test('T013 chain：摘要器抛含凭据错误 → 500 响应/日志/事件均脱敏、零上游零块写，恢复后 200', async () => {
  const dir = makeTmpRoot('ctxpack-t013-');
  const ledger = openLedger(dir);
  try {
    const cfg = loadConfig({
      windowTokens: 4096, outputReserveTokens: 1024, hardBudgetTokens: 3000, softThresholdTokens: 500,
      maxBlockTokens: 200, summaryBudgetRatio: 0.1, maxSummaryTokens: 40, summaryTimeoutMs: 2000,
    });
    let failSummarizer = true;
    const calls = [];
    const logs = [];
    const h = (c) => String(c).repeat(600);
    const messages = () => [
      msg('user', `m0-${h('a')}`),
      msg('assistant', `m1-${h('b')}`),
      msg('user', `m2-${h('c')}`),
      msg('assistant', `m3-${h('d')}`),
      msg('user', `m4-${h('e')}`),
    ];
    const mock = async (url, init) => {
      calls.push({ url, body: init?.body });
      return enc({ choices: [{ message: { role: 'assistant', content: '收到。' } }] });
    };
    const summarizer = async (p) => {
      if (failSummarizer) {
        const e = new Error(`upstream 500 Authorization: Bearer ${LEAK_A} api_key ${LEAK_B} https://x.example/v1?key=${LEAK_B}`);
        e.statusCode = 500;
        throw e;
      }
      return `SUMMARY(${p.texts.length})`;
    };
    const g = {};
    const chain = installFetchChain({
      ledger, cfg, globalObj: g, pristineFetch: mock, summarizer, log: (e) => logs.push(e),
    });
    const call = () => g.fetch('http://127.0.0.1:58913/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-dsh-session-id': 'sid-t013' },
      body: JSON.stringify({ model: 'm', max_tokens: 64, messages: messages() }),
    });
    try {
      const r = await call();
      assert.equal(r.status, 500);
      const text = await r.text();
      const body = JSON.parse(text);
      assert.equal(body.error.reason, 'compression-failed');
      assert.equal(body.error.detail.code, 'summarizer-error');
      assert.equal(body.error.detail.message, 'summary request failed');
      assert.ok(!text.includes(LEAK_A) && !text.includes(LEAK_B));
      assert.ok(!JSON.stringify(logs).includes(LEAK_A) && !JSON.stringify(logs).includes(LEAK_B));
      // fail-closed：零上游、零块/覆盖写入
      assert.equal(calls.length, 0);
      const st = ledger.stats('sid-t013');
      assert.equal(st.blocks, 0);
      assert.equal(st.coverage, 0);
      // 事件同样脱敏
      const evs = ledger.events('sid-t013', 50);
      assert.ok(evs.some((e) => e.type === 'rejected'));
      assert.ok(!JSON.stringify(evs).includes(LEAK_A) && !JSON.stringify(evs).includes(LEAK_B));

      // 恢复：摘要器正常后同一请求 200，并完成压缩（块落账、上游被调 1 次）
      failSummarizer = false;
      const r2 = await call();
      assert.equal(r2.status, 200);
      assert.equal(calls.length, 1);
      const st2 = ledger.stats('sid-t013');
      assert.equal(st2.blocks, 1);
      assert.equal(st2.coverage, 1);
    } finally {
      chain.uninstall();
    }
  } finally {
    ledger.close();
    removeTmpRoot(dir);
  }
});

test('T013 tools：context_compress 摘要失败返回脱敏 message', async () => {
  const dir = makeTmpRoot('ctxpack-t013-');
  const ledger = openLedger(dir);
  try {
    const cfg = loadConfig({ windowTokens: 4096, outputReserveTokens: 1024, hardBudgetTokens: 3000, softThresholdTokens: 500, maxBlockTokens: 200 });
    const msgs = [msg('user', `a-${'x'.repeat(600)}`), msg('assistant', `b-${'y'.repeat(600)}`)];
    ledger.ingestMessages('sid-tool', msgs);
    const originals = new Map();
    for (const m of msgs) originals.set((await import('../lib/refs.js')).refOf(m), m);
    const summarizer = async () => { throw new Error(`boom Bearer ${LEAK_A} ${LEAK_B}`); };
    const res = await contextCompress({ sessionId: 'sid-tool', ledger, cfg, summarizer, originals });
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'summarizer-error');
    assert.equal(res.message, 'summary request failed');
    assert.ok(!JSON.stringify(res).includes(LEAK_A) && !JSON.stringify(res).includes(LEAK_B));
  } finally {
    ledger.close();
    removeTmpRoot(dir);
  }
});
