// t008.test.mjs — T008 回归：D1 重复 ref / C1 无头会话碰撞安全降级 / O1 常驻原文内存限界
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { makeTmpRoot, removeTmpRoot, makeMessages } from './helpers.mjs';
import { openLedger } from '../lib/ledger.js';
import { loadConfig } from '../lib/config.js';
import { refOf } from '../lib/refs.js';
import { installFetchChain, deriveSessionId } from '../lib/intercept.js';
import { buildOutbound } from '../lib/outbound.js';
import { compressRange, CompressionRejected } from '../lib/compress.js';

function withTmp(fn) {
  const root = makeTmpRoot('ctxpack-t008-');
  return Promise.resolve().then(() => fn(root)).finally(() => removeTmpRoot(root));
}

function mkCfg(dataRoot, overrides = {}) {
  return loadConfig({
    dataRoot,
    windowTokens: 1e6,
    outputReserveTokens: 250000,
    hardBudgetTokens: 750000,
    softThresholdTokens: 100,
    maxBlockTokens: 300,
    maxSummaryTokens: 200,
    summaryBudgetRatio: 0.5,
    summaryTimeoutMs: 3000,
    ...overrides,
  });
}

function mkChain(root, { name = 'x', cfgOverride = {}, summarizer } = {}) {
  const dataRoot = join(root, name);
  const cfg = mkCfg(dataRoot, cfgOverride);
  const ledger = openLedger(dataRoot);
  const upstream = [];
  const pristineFetch = async (url, init) => {
    let body = null;
    try { body = JSON.parse(init.body); } catch { body = null; }
    upstream.push({ url: String(url), body });
    return new Response(JSON.stringify({ ok: true, choices: [{ message: { role: 'assistant', content: 'ok' } }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  const g = { fetch: async () => { throw new Error('base fetch must not be called'); } };
  const installed = installFetchChain({ ledger, cfg, dataRoot, globalObj: g, pristineFetch, summarizer });
  const post = async (body, sid) => {
    const headers = { 'content-type': 'application/json', ...(sid ? { 'x-dsh-session-id': sid } : {}) };
    const res = await g.fetch('http://example.test/v1/chat/completions', { method: 'POST', headers, body: JSON.stringify(body) });
    const text = await res.clone().text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* ignore */ }
    return { status: res.status, json, text };
  };
  const close = () => {
    try { installed.uninstall(); } catch { /* ignore */ }
    try { ledger.close(); } catch { /* ignore */ }
  };
  return { ledger, cfg, g, upstream, installed, post, close };
}

test('D1: 同批重复 ref（两条 assistant 收到）→ 200、只压一次、二次重发 200、账本一致', () => withTmp(async (root) => {
  let sumCalls = 0;
  const summarizer = async (p) => { sumCalls += 1; return `D1摘要[${p.blockIndex}] ` + '摘'.repeat(30); };
  const c = mkChain(root, { name: 'd1', summarizer });
  try {
    const msgs = [
      { role: 'system', content: '回执会话' },
      { role: 'user', content: '第一段 ' + '字'.repeat(600) },
      { role: 'assistant', content: '收到' },
      { role: 'user', content: '第二段 ' + '字'.repeat(600) },
      { role: 'assistant', content: '收到' },
      { role: 'user', content: '尾1 占位 ' + '占'.repeat(120) },
      { role: 'user', content: '尾2 ' + '占'.repeat(120) },
      { role: 'user', content: '尾3 ' + '占'.repeat(120) },
      { role: 'user', content: '尾4 ' + '占'.repeat(120) },
    ];
    const body = { model: 't008-d1', stream: true, messages: msgs };
    const r1 = await c.post(body, 'DUP-REPRO');
    assert.equal(r1.status, 200, `首请求应 200，实际 ${r1.status}: ${r1.text}`);
    const blocks = c.ledger.blocksOf('DUP-REPRO');
    assert.ok(blocks.length >= 1, '应生成块');
    const allRefs = blocks.flatMap((b) => b.refs);
    assert.equal(new Set(allRefs).size, allRefs.length, '块间 ref 不得重复');
    for (const b of blocks) assert.equal(new Set(b.refs).size, b.refs.length, '块内 ref 不得重复');
    const cov = c.ledger.coveredRefs('DUP-REPRO');
    assert.equal(cov.size, allRefs.length, 'coverage 恰好等于块 ref 并集');
    for (const r of allRefs) assert.ok(cov.has(r));
    const dupRef = refOf(msgs[2]);
    assert.equal(refOf(msgs[4]), dupRef, '两条「收到」同 ref');
    assert.equal(allRefs.filter((r) => r === dupRef).length, 1, '重复 ref 只被覆盖一次');
    assert.equal(sumCalls, blocks.length, '每个块只调一次摘要器（重复 ref 不多压）');
    const out = buildOutbound('DUP-REPRO', msgs, c.ledger);
    assert.equal(out.injectedBlocks.length, blocks.length);
    assert.equal(new Set(out.uncoveredRefs).size, out.uncoveredRefs.length, 'uncoveredRefs 去重');
    // 二次重发（幂等）：200、块不增、摘要器不再被调、不重复 500
    const r2 = await c.post(body, 'DUP-REPRO');
    assert.equal(r2.status, 200, `二次重发应 200，实际 ${r2.status}: ${r2.text}`);
    assert.equal(c.ledger.blocksOf('DUP-REPRO').length, blocks.length);
    assert.equal(sumCalls, blocks.length);
    // 账本按 ref 去重存消息：两条「收到」同 ref 只有 1 行（8 个唯一 ref）
    assert.equal(c.ledger.stats('DUP-REPRO').messages, new Set(msgs.map(refOf)).size);
    assert.equal(new Set(msgs.map(refOf)).size, 8);
    assert.equal(c.upstream.length, 2);
  } finally {
    c.close();
  }
}));

test('D1 单元：refs 数组内重复只记一次；跨块/已覆盖仍拒绝（W2/W4 不变）；compressRange 输入去重', () => withTmp(async (root) => {
  const ledger = openLedger(join(root, 'd1u'));
  try {
    const m = makeMessages(3, 300, 'd1u');
    const refs = m.map(refOf);
    const blk = ledger.createBlock('s', { refs: [refs[0], refs[0]], summary: 'summary-1', trigger: 'test' });
    assert.deepEqual(blk.refs, [refs[0]], '块内重复 ref 只记一次');
    assert.equal(ledger.coveredRefs('s').size, 1);
    assert.throws(
      () => ledger.createBlock('s', { refs: [refs[0]], summary: 'dup', trigger: 'test' }),
      /UNIQUE|constraint/i,
      '跨块/已覆盖仍拒绝（禁套娃）'
    );
    const originals = new Map(m.map((x) => [refOf(x), x]));
    const cfg = mkCfg(join(root, 'd1u'));
    let calls = 0;
    const created = await compressRange({
      sessionId: 's', refs: [refs[1], refs[1], refs[2]], originals,
      summarizer: async () => { calls += 1; return 'summary-2'; },
      ledger, cfg, trigger: 'test',
    });
    assert.equal(calls, created.length, '每个块一次摘要');
    const coveredRefs = created.flatMap((b) => b.refs);
    assert.equal(new Set(coveredRefs).size, coveredRefs.length, '跨块 ref 不重复');
    assert.ok(coveredRefs.includes(refs[1]) && coveredRefs.includes(refs[2]));
    await assert.rejects(
      compressRange({ sessionId: 's', refs: [refs[1]], originals, summarizer: async () => 'x', ledger, cfg, trigger: 'test' }),
      (e) => e instanceof CompressionRejected && e.code === 'input-overlap'
    );
  } finally {
    ledger.close();
  }
}));

test('C1: 无头碰撞会话（同 system+首条 user）→ 不注入别会话摘要、原文照发、新块只含当前请求 ref；有头仍隔离', () => withTmp(async (root) => {
  const SYS = { role: 'system', content: '同一套系统提示词 T008-C1' };
  // U0 较短 + maxBlockTokens=600：甲的块1=[SYS,U0,甲专属-1]（混合块必须含甲的 ref），
  // 这样乙请求（缺甲专属-1）命中覆盖但块不全 → 子集守卫触发 → 原文照发、不注入摘要。
  const U0 = { role: 'user', content: '共同开场 ' + '共'.repeat(190) };
  const A = [1, 2, 3, 4, 5].map((i) => ({ role: 'user', content: `甲专属-${i}-` + '甲'.repeat(600) }));
  const B = [1, 2, 3, 4, 5].map((i) => ({ role: 'user', content: `乙专属-${i}-` + '乙'.repeat(600) }));
  assert.equal(deriveSessionId('m-c1', [SYS, U0], {}), deriveSessionId('m-c1', [SYS, U0], {}));
  const summarizer = async (p) => {
    const joined = (p.texts || []).map((t) => t.text).join('\n');
    if (joined.includes('甲专属')) return `甲摘要标记-SECRET-${p.blockIndex}`;
    if (joined.includes('乙专属')) return `乙摘要标记-${p.blockIndex}`;
    return `共用摘要-${p.blockIndex}`;
  };
  const c = mkChain(root, { name: 'c1', summarizer, cfgOverride: { maxBlockTokens: 600 } });
  try {
    const bodyA = { model: 'm-c1', messages: [SYS, U0, ...A] };
    const rA = await c.post(bodyA, null);
    assert.equal(rA.status, 200, rA.text);
    assert.equal(c.ledger.listAllSessions().length, 1);
    const sid = c.ledger.listAllSessions()[0];
    const blocksA = c.ledger.blocksOf(sid);
    assert.ok(blocksA.length >= 1, '会话甲应建块');
    const idsA = new Set(blocksA.map((b) => b.blockId));
    const bodyB = { model: 'm-c1', messages: [SYS, U0, ...B] };
    const rB = await c.post(bodyB, null);
    assert.equal(rB.status, 200, rB.text);
    const sentB = c.upstream[c.upstream.length - 1].body;
    const rawB = JSON.stringify(sentB);
    assert.ok(!rawB.includes('甲摘要标记-SECRET'), '乙请求不得注入甲的块摘要');
    assert.ok(!rawB.includes('甲专属'), '乙请求不得包含甲专属原文');
    assert.ok(rawB.includes('同一套系统提示词 T008-C1'), '乙请求应保留共同原文');
    assert.ok(rawB.includes('乙专属'), '乙请求应包含乙原文');
    const presentB = new Set(bodyB.messages.map(refOf));
    const blocksAll = c.ledger.blocksOf(sid);
    for (const b of blocksAll) {
      if (idsA.has(b.blockId)) continue;
      assert.ok(b.refs.every((r) => presentB.has(r)), '乙新建块的 refs 必须全部来自乙当前请求');
    }
    // 有会话头隔离
    const c2 = mkChain(root, { name: 'c1h', summarizer });
    try {
      const ra = await c2.post(bodyA, 'SID-A');
      const rb = await c2.post(bodyB, 'SID-B');
      assert.equal(ra.status, 200, ra.text);
      assert.equal(rb.status, 200, rb.text);
      assert.deepEqual(c2.ledger.listAllSessions().sort(), ['SID-A', 'SID-B']);
      const sentB2 = JSON.stringify(c2.upstream[c2.upstream.length - 1].body);
      assert.ok(!sentB2.includes('甲摘要标记-SECRET'), '有头会话乙不得看到甲摘要');
    } finally {
      c2.close();
    }
  } finally {
    c.close();
  }
}));

test('C1 单元：pending_restore 带 refs 时只在 refs 全在请求里才注入，否则保留待重载', () => withTmp(async (root) => {
  const ledger = openLedger(join(root, 'c1r'));
  try {
    const a = { role: 'user', content: '甲秘密原文' };
    const b = { role: 'user', content: '乙普通' };
    ledger.setAccount('s', 'pending_restore', JSON.stringify({
      blockId: 'blk-x', taskId: 'T1', refs: [refOf(a)], summary: 'SECRET-SUMMARY',
      expiresAt: Date.now() + 3600000, restoredAt: Date.now(),
    }));
    const outB = buildOutbound('s', [b], ledger);
    assert.equal(outB.restored, null, '不得在缺 ref 的请求里注入恢复摘要');
    assert.ok(!outB.messages.some((m) => typeof m.content === 'string' && m.content.includes('SECRET-SUMMARY')));
    assert.ok(ledger.getAccount('s', 'pending_restore'), '未匹配请求不得消费 pending');
    const outA = buildOutbound('s', [a], ledger);
    assert.ok(outA.restored, 'refs 全在请求里应注入一次性恢复');
    assert.ok(outA.messages.some((m) => typeof m.content === 'string' && m.content.includes('SECRET-SUMMARY')));
  } finally {
    ledger.close();
  }
}));

test('O1: 常驻原文只保留未覆盖部分、受字符预算/会话数限界；summarizer LRU；覆盖后立即释放', () => withTmp(async (root) => {
  const summarizer = async () => 'O1摘要-' + '摘'.repeat(20);
  const c = mkChain(root, {
    name: 'o1', summarizer,
    cfgOverride: {
      maxRetainedOriginalChars: 3000,
      maxRetainedOriginalSessions: 2,
      maxRetainedSummarizers: 2,
      softThresholdTokens: 100,
      maxBlockTokens: 300,
      maxSummaryTokens: 200,
    },
  });
  try {
    const mkBody = (tag) => ({ model: 'm-o1', messages: makeMessages(6, 500, tag) });
    const r1 = await c.post(mkBody('s1'), 'S1');
    assert.equal(r1.status, 200, r1.text);
    const kept1 = c.installed.originalsOf('S1');
    assert.ok(kept1, 'S1 未覆盖尾部应保留');
    const cov1 = c.ledger.coveredRefs('S1');
    for (const ref of kept1.keys()) assert.ok(!cov1.has(ref), '已覆盖 ref 不得留在常驻原文');
    let chars1 = 0;
    for (const m of kept1.values()) chars1 += m.content.length;
    assert.ok(chars1 <= 3000, `保留字符 ${chars1} 应 ≤ 3000`);
    // 第 2 个会话后合计超字符预算 3000 → 淘汰最老（S1）
    const r2 = await c.post(mkBody('s2'), 'S2');
    assert.equal(r2.status, 200, r2.text);
    assert.ok(c.installed.originalsOf('S2'), 'S2 保留');
    assert.equal(c.installed.originalsOf('S1'), undefined, '超预算后 S1 应被淘汰');
    const r3 = await c.post(mkBody('s3'), 'S3');
    assert.equal(r3.status, 200, r3.text);
    assert.ok(c.installed.originalsOf('S3'));
    assert.equal(c.installed.originalsOf('S2'), undefined, '超预算后 S2 应被淘汰');
    assert.equal(c.installed.getSummarizer('S1'), undefined, 'summarizer LRU 上限 2 应淘汰 S1');
    assert.ok(c.installed.getSummarizer('S3'), 'S3 summarizer 保留');
    let resident = 0;
    for (const sid of ['S1', 'S2', 'S3']) if (c.installed.originalsOf(sid)) resident += 1;
    assert.ok(resident <= 2, '常驻会话数应有界');
  } finally {
    c.close();
  }
}));
