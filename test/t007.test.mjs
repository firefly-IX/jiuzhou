// t007.test.mjs — T007 G1 回归：A 同会话并发 / B 多块部分写 / C 会话身份
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { makeTmpRoot, removeTmpRoot, makeMessages } from './helpers.mjs';
import { openLedger } from '../lib/ledger.js';
import { loadConfig } from '../lib/config.js';
import { refOf } from '../lib/refs.js';
import { installFetchChain, deriveSessionId } from '../lib/intercept.js';

function withTmp(fn) {
  const root = makeTmpRoot('ctxpack-t007-');
  return Promise.resolve().then(() => fn(root)).finally(() => removeTmpRoot(root));
}

function mkSum({ delayMs = 0, throwAfter = null } = {}) {
  const st = { calls: 0 };
  const sum = async (p) => {
    st.calls += 1;
    if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
    if (throwAfter !== null && st.calls > throwAfter) throw new Error('T007 injected summarizer failure');
    return `T007摘要[${p.blockIndex}] ` + '摘'.repeat(40);
  };
  sum.st = st;
  return sum;
}

// 类 T006 T09 配置：480+ 字/条 ≈ 300+ tokens，maxBlockTokens=300 使每条消息独立成块；
// 8 条消息 → 尾部保留 4 条 → 压缩目标 4 条 → 4 块（各 1 条）。
function makeChain(root, { name = 'x', cfgOverride = {}, summarizer, reuseDataRoot = false } = {}) {
  const dataRoot = join(root, name);
  const cfg = loadConfig({
    dataRoot,
    windowTokens: 1e6,
    outputReserveTokens: 250000,
    hardBudgetTokens: 750000,
    softThresholdTokens: 100,
    maxBlockTokens: 300,
    maxSummaryTokens: 200,
    summaryBudgetRatio: 0.5,
    summaryTimeoutMs: 3000,
    ...cfgOverride,
  });
  const ledger = openLedger(dataRoot);
  const calls = [];
  const pristine = async (url, init) => {
    let b = null;
    try { b = JSON.parse(init.body); } catch { b = null; }
    calls.push({ url: String(url), method: init?.method, body: b });
    return new Response(JSON.stringify({ ok: true, choices: [{ message: { role: 'assistant', content: 'ok' } }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  const g = { fetch: async () => { throw new Error('base fetch must not be called'); } };
  installFetchChain({ ledger, cfg, dataRoot, globalObj: g, pristineFetch: pristine, summarizer });
  const post = async (body, sessionId) => {
    const headers = { 'content-type': 'application/json', ...(sessionId ? { 'x-dsh-session-id': sessionId } : {}) };
    const res = await g.fetch('http://example.test/v1/chat/completions', { method: 'POST', headers, body: JSON.stringify(body) });
    let json = null;
    try { json = await res.clone().json(); } catch { /* ignore */ }
    return { status: res.status, json };
  };
  const close = () => {
    try { g.fetch.__dshUninstall?.(); } catch { /* ignore */ }
    try { ledger.close(); } catch { /* ignore */ }
  };
  return { ledger, cfg, g, calls, post, close, reuseDataRoot };
}

function bigSet(n, tag = 'm') {
  const out = [];
  for (let i = 0; i < n; i++) {
    const prefix = `${tag}-${i}-`;
    out.push({ role: i % 2 === 0 ? 'user' : 'assistant', content: prefix + '字'.repeat(Math.max(0, 800 - prefix.length)) });
  }
  return out;
}

test('A: 同会话并发压缩不 500、块不重复、账本一致、顺序重发不再建块', () => withTmp(async (root) => {
  const sum = mkSum({ delayMs: 15 });
  const c = makeChain(root, { name: 'a', summarizer: sum });
  try {
    const body = { model: 'm', stream: true, messages: bigSet(8, 'a') };
    const [r1, r2] = await Promise.all([c.post(body, 'D1'), c.post(body, 'D1')]);
    assert.equal(r1.status, 200, '并发请求 1 应 200');
    assert.equal(r2.status, 200, '并发请求 2 应 200（不再 500 coverage UNIQUE）');
    const blocks = c.ledger.blocksOf('D1');
    assert.equal(blocks.length, 4, '4 个压缩目标块（各 1 条原文）');
    assert.equal(sum.st.calls, 4, '只压一次：并发其中一个请求完成压缩，另一个复用已建块');
    // 账本一致：块内 ref 两两不交、coverage 恰好等于块 ref 并集、无重复块
    const allRefs = blocks.flatMap((b) => b.refs);
    assert.equal(new Set(allRefs).size, allRefs.length, '同一 ref 不应出现在多个块里');
    const cov = c.ledger.coveredRefs('D1');
    assert.equal(cov.size, allRefs.length);
    for (const r of allRefs) assert.ok(cov.has(r));
    const summaryTexts = blocks.map((b) => b.summary);
    assert.equal(new Set(summaryTexts).size, blocks.length, '摘要内容对应 4 个不同块');
    // 顺序重发：200、块数不变、不再调摘要器
    const r3 = await c.post(body, 'D1');
    assert.equal(r3.status, 200);
    assert.equal(c.ledger.blocksOf('D1').length, 4);
    assert.equal(sum.st.calls, 4);
    // 异会话并发互不阻塞失败
    const [e1, e2, e3, e4] = await Promise.all(['E1', 'E2', 'E3', 'E4'].map((sid) => c.post(body, sid)));
    assert.deepEqual([e1.status, e2.status, e3.status, e4.status], [200, 200, 200, 200]);
    for (const sid of ['E1', 'E2', 'E3', 'E4']) assert.equal(c.ledger.blocksOf(sid).length, 4);
  } finally {
    c.close();
  }
}));

test('B: 多块压缩中途摘要失败 → 500 fail-closed、账本零新增、原文不丢可重试', () => withTmp(async (root) => {
  const sumFail = mkSum({ delayMs: 1, throwAfter: 1 });
  const body = { model: 'm', stream: true, messages: bigSet(8, 'b') };
  const c = makeChain(root, { name: 'b', summarizer: sumFail });
  let r;
  try {
    r = await c.post(body, 'E1');
    assert.equal(r.status, 500, '摘要中途失败必须 fail-closed');
    assert.equal(r.json?.error?.type, 'dsh-context-pack-reject');
    assert.equal(r.json?.error?.reason, 'compression-failed');
    assert.equal(r.json?.error?.detail?.code, 'summarizer-error');
    assert.equal(c.ledger.blocksOf('E1').length, 0, '第 2 块失败后不应留下第 1 块（零部分写）');
    assert.equal(c.ledger.coveredRefs('E1').size, 0, 'coverage 也应为 0');
    assert.equal(sumFail.st.calls, 2, '第 1 块摘要成功、第 2 块抛错');
    // 账本只记消息 ref（不存原文）；未压任何块
    assert.equal(c.ledger.stats('E1').messages, 8);
  } finally {
    c.close();
  }
  // 原文未丢：同一批原文重发（摘要器恢复正常）→ 200 并成功压成 4 块
  const sumOk = mkSum({});
  const c2 = makeChain(root, { name: 'b', summarizer: sumOk, reuseDataRoot: true });
  try {
    const r2 = await c2.post(body, 'E1');
    assert.equal(r2.status, 200, '原文重发应能正常压缩');
    assert.equal(c2.ledger.blocksOf('E1').length, 4);
    assert.equal(c2.ledger.coveredRefs('E1').size, 4);
    assert.equal(sumOk.st.calls, 4);
  } finally {
    c2.close();
  }
}));

test('B2: 多块落账事务中途冲突 → 整批回滚（无部分写、无重复块）', () => withTmp(async (root) => {
  const ledger = openLedger(join(root, 'b2'));
  try {
    const m = makeMessages(3, 40, 'b2');
    const refs = m.map(refOf);
    assert.throws(
      () => ledger.transaction(() => {
        ledger.createBlock('s', { refs: [refs[0]], summary: 's1', trigger: 't' });
        ledger.createBlock('s', { refs: [refs[1]], summary: 's2', trigger: 't' });
        ledger.createBlock('s', { refs: [refs[1]], summary: 'dup', trigger: 't' });
      }),
      /coverage UNIQUE constraint:/i
    );
    assert.equal(ledger.stats('s').blocks, 0, '冲突后整批回滚，不留前两块');
    assert.equal(ledger.stats('s').coverage, 0);
    // 回滚后可正常重建
    const blk = ledger.createBlock('s', { refs: [refs[0]], summary: 'ok', trigger: 't' });
    assert.ok(blk.blockId);
    assert.equal(ledger.stats('s').blocks, 1);
  } finally {
    ledger.close();
  }
}));

test('C: 会话身份：共享 system prompt 不同首条 user → 不同 id；同会话多轮稳定；头优先', () => {
  const SYS = { role: 'system', content: '你是同一个系统提示词（所有会话共享，内容相同）。' };
  const u1 = { role: 'user', content: '会话甲第一句：请帮我写一个排序函数' };
  const u2 = { role: 'user', content: '会话乙第一句：今天午饭吃什么' };
  const idA = deriveSessionId('model-a', [SYS, u1], {});
  const idB = deriveSessionId('model-a', [SYS, u2], {});
  assert.notEqual(idA, idB, '同 system prompt 不同首条 user 的会话必须得到不同 id');
  // 同会话多轮：追加 assistant/user 后 id 稳定
  const turn2 = [SYS, u1, { role: 'assistant', content: '好的' }, { role: 'user', content: '继续' }];
  const turn3 = [...turn2, { role: 'assistant', content: '嗯' }, { role: 'user', content: '再来' }];
  assert.equal(deriveSessionId('model-a', turn2, {}), idA);
  assert.equal(deriveSessionId('model-a', turn3, {}), idA);
  // 真实会话头优先
  assert.equal(deriveSessionId('model-a', [SYS, u1], { 'x-dsh-session-id': 'real-sid' }), 'real-sid');
  assert.equal(deriveSessionId('model-a', [SYS, u1], { 'x-session-id': 'real-sid-2' }), 'real-sid-2');
  // DSH provider SDK 的 session-affinity 入口（T007 核查 asar）：x-session-affinity / x-opencode-session / prompt_cache_key
  assert.equal(deriveSessionId('model-a', [SYS, u1], { 'x-session-affinity': 'aff-1' }), 'aff-1');
  assert.equal(deriveSessionId('model-a', [SYS, u1], { 'x-opencode-session': 'oc-1' }), 'oc-1');
  assert.equal(deriveSessionId('model-a', [SYS, u1], {}, { prompt_cache_key: 'pck-1' }), 'pck-1');
  // 显式 x-dsh-session-id 优先于 affinity 头
  assert.equal(deriveSessionId('model-a', [SYS, u1], { 'x-dsh-session-id': 'mine', 'x-session-affinity': 'other' }), 'mine');
  // 模型不同 → id 不同
  assert.notEqual(deriveSessionId('model-b', [SYS, u1], {}), idA);
  // 空/异常输入不崩
  assert.equal(typeof deriveSessionId(null, [], {}), 'string');
  assert.equal(typeof deriveSessionId('m', null, null), 'string');
});

test('C2: 无会话头的两个会话（同 system prompt）→ 账本两会话互不串号；会内多轮稳定', () => withTmp(async (root) => {
  const c = makeChain(root, { name: 'c', summarizer: mkSum({ delayMs: 1 }) });
  try {
    const SYS = { role: 'system', content: '同一套系统提示词（内容完全一致）' };
    const a0 = { role: 'user', content: '甲-0-' + '字'.repeat(800) };
    const b0 = { role: 'user', content: '乙-0-' + '字'.repeat(800) };
    const [ra, rb] = await Promise.all([
      c.post({ model: 'm', messages: [SYS, a0] }, null),
      c.post({ model: 'm', messages: [SYS, b0] }, null),
    ]);
    assert.equal(ra.status, 200);
    assert.equal(rb.status, 200);
    const sessions = c.ledger.listAllSessions();
    assert.equal(sessions.length, 2, '两个不同首句的会话必须落成两个账本会话 id');
    for (const sid of sessions) assert.equal(c.ledger.stats(sid).messages, 2, '每个会话只应有一条自己的消息（+1 条 system）');
    // 会话甲第二轮：追加 assistant + user，id 稳定、消息增到 4、不新增会话
    const sidA = deriveSessionId('m', [SYS, a0], {});
    const a1 = { role: 'user', content: '甲-1-' + '字'.repeat(800) };
    const ra2 = await c.post({ model: 'm', messages: [SYS, a0, { role: 'assistant', content: '甲-回复' }, a1] }, null);
    assert.equal(ra2.status, 200);
    assert.equal(c.ledger.listAllSessions().length, 2, '同会话第二轮 id 必须稳定');
    assert.equal(c.ledger.stats(sidA).messages, 4, '第二轮消息归入同一会话');
    const refsA = new Set(c.ledger.messagesOf(sidA).map((m) => m.ref));
    assert.ok(refsA.has(refOf(a0)) && refsA.has(refOf(a1)));
    assert.ok(!refsA.has(refOf(b0)), '会话甲不得混入会话乙的消息');
    const sidB = deriveSessionId('m', [SYS, b0], {});
    assert.equal(c.ledger.stats(sidB).messages, 2, '会话乙不受甲影响');
  } finally {
    c.close();
  }
}));
