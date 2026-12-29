// T023：Responses 出站夹带 + 工具调用配对（D1 / D2）+ D3–D5 低危项回归
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { makeManifest, verifyManifest } from '../scripts/make-checksums.mjs';

import { openLedger } from '../lib/ledger.js';
import { refOf } from '../lib/refs.js';
import { estimateMessagesTokens, estimateMessageTokens } from '../lib/estimator.js';
import { buildOutbound } from '../lib/outbound.js';
import { preflight } from '../lib/gate.js';
import { extractBodyMessages, writeBackMessages } from '../lib/protocol.js';
import { analyzePairing, analyzeToolGroups, selectAtomicRefs } from '../lib/pairing.js';
import { loadConfig, loadDefaults } from '../lib/config.js';
import { apply } from '../lib/index.js';
import { cleanTaskClosed, cleanTaskCancelled } from '../lib/cleaner.js';
import { installFetchChain } from '../lib/intercept.js';
import {
  makeTmpRoot, removeTmpRoot, smallConfig, installFakeUpstream, postChat, msg,
} from './helpers.mjs';

const REPO = dirname(dirname(fileURLToPath(import.meta.url)));

function text(n, tag) {
  const p = `${tag}-`;
  return p + 'x'.repeat(Math.max(0, n - p.length));
}

const SUM = 'S-' + 'y'.repeat(18); // ~18 tokens

function makeResponseMessages() {
  // 8 条：index 0..2 可压（> soft），3=assistant tool_use/调用，4=tool_result，5..7 尾部
  const msgs = [
    msg('user', text(160, 'u0')),
    msg('assistant', text(160, 'a1')),
    msg('user', text(160, 'u2')),
    {
      role: 'assistant',
      content: [{ type: 'tool_use', id: 'toolu_01', name: 'read', input: { path: 'a.txt' } }],
    },
    {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'toolu_01', content: [{ type: 'text', text: 'result-01' }] }],
    },
    msg('assistant', text(160, 'a5')),
    msg('user', text(160, 'u6')),
    msg('assistant', text(160, 'a7')),
  ];
  return msgs;
}

async function runPreflight(msgs, cfgOverrides = {}, opts = {}) {
  const dir = makeTmpRoot('ctxpack-t023-');
  const ledger = openLedger(dir);
  const cfg = smallConfig({
    dataRoot: dir,
    windowTokens: 8000, outputReserveTokens: 1000, hardBudgetTokens: 5000, softThresholdTokens: 100,
    maxBlockTokens: 1000, maxSummaryTokens: 40, summaryBudgetRatio: 0.1, summaryTimeoutMs: 2000,
    nontask: { keepRecentBlocks: 2 },
    ...cfgOverrides,
  });
  const sid = opts.sid || 'T023-session';
  const summarizer = opts.summarizer || (async () => SUM);
  const body = opts.body || { model: 'mock-model', messages: msgs };
  const originals = new Map(msgs.map((m) => [refOf(m), m]));
  try {
    const res = await preflight({
      sessionId: sid, body, originals, ledger, cfg, summarizer, log: opts.log || null, adapter: opts.adapter,
    });
    // 账本在 finally 关闭前取快照，调用方无需再访问已关闭 DB
    const safe = (fn, fallback) => { try { return fn(); } catch { return fallback; } };
    return {
      res, ledger, cfg, dir, sid, msgs,
      stats: safe(() => ledger.stats(sid), null),
      blocks: safe(() => ledger.blocksOf(sid), []),
      covered: safe(() => ledger.coveredRefs(sid), new Map()),
      events: safe(() => ledger.events(sid), []),
    };
  } finally {
    try { ledger.close(); } catch { /* ignore */ }
    removeTmpRoot(dir);
  }
}

test('T023-D1: Responses 出站无顶层 messages，字符串/数组/未改写/改写四类都不夹带内部字段', async () => {
  const dir = makeTmpRoot('ctxpack-t023-d1-');
  const ledger = openLedger(dir);
  const cfg = smallConfig({
    dataRoot: dir,
    windowTokens: 4000, outputReserveTokens: 500, hardBudgetTokens: 2000, softThresholdTokens: 100,
    maxBlockTokens: 1000, maxSummaryTokens: 40, summaryBudgetRatio: 0.1, summaryTimeoutMs: 2000,
    nontask: { keepRecentBlocks: 2 },
  });
  const calls = [];
  const realFetch = globalThis.fetch;
  installFakeUpstream(globalThis, calls);
  const summarizer = async () => SUM;
  const inst = installFetchChain({ ledger, cfg, summarizer, pristineFetch: globalThis.fetch });
  const assertClean = (body, label) => {
    assert.equal(Object.hasOwn(body, 'messages'), false, `${label}: 不得有顶层 messages`);
    const s = JSON.stringify(body);
    assert.equal(s.includes('__origItem'), false, `${label}: 不得含 __origItem`);
    assert.equal(s.includes('__rawItem'), false, `${label}: 不得含 __rawItem`);
  };
  try {
    // ① input 字符串 + 未改写
    let r = await postChat('https://upstream.invalid/v1/responses', { model: 'm', input: 'hello-t023' }, 'S-str');
    assert.equal(r.status, 200);
    assert.equal(calls.length, 1);
    assertClean(calls[0].body, 'string');
    assert.equal(calls[0].body.input, 'hello-t023');

    // ② input 数组 + 未改写
    const input2 = [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'yo' }] },
    ];
    r = await postChat('https://upstream.invalid/v1/responses', { model: 'm', input: input2, instructions: 'inst' }, 'S-arr');
    assert.equal(r.status, 200);
    assert.equal(calls.length, 2);
    assertClean(calls[1].body, 'array-unchanged');
    assert.deepEqual(calls[1].body.input, input2, '未改写时 input 原样保留');
    assert.equal(calls[1].body.instructions, 'inst');

    // ③ input 数组 + 压缩改写（插件注入摘要）
    const input3 = [];
    for (let i = 0; i < 8; i++) {
      input3.push({
        type: 'message',
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: [{ type: i % 2 === 0 ? 'input_text' : 'output_text', text: text(160, `r${i}`) }],
      });
    }
    r = await postChat('https://upstream.invalid/v1/responses', { model: 'm', input: input3, temperature: 0 }, 'S-rew');
    assert.equal(r.status, 200, JSON.stringify(await r.clone().json().catch(() => ({}))));
    assert.equal(calls.length, 3);
    assertClean(calls[2].body, 'array-rewritten');
    assert.ok(Array.isArray(calls[2].body.input), '改写后 input 仍是数组');
    assert.ok(calls[2].body.input.length < input3.length, '压缩后条目数减少');
    assert.ok(JSON.stringify(calls[2].body.input).includes('[context-pack'), '注入摘要');
    assert.equal(calls[2].body.temperature, 0, '其他合法顶层字段保留');
  } finally {
    try { inst.uninstall?.(); } catch { /* ignore */ }
    globalThis.fetch = realFetch;
    try { ledger.close(); } catch { /* ignore */ }
    removeTmpRoot(dir);
  }
});

test('T023-D1: writeBackMessages responses-input 剥离临时 messages；chat/anthropic 不回归', () => {
  // 字符串 input 改写（例如压缩改写为数组）
  const parsedStr = extractBodyMessages({ model: 'm', input: 'long-string' });
  const rewrittenStr = writeBackMessages(
    { model: 'm', input: 'long-string', messages: parsedStr.messages },
    [{ role: 'user', content: '[context-pack · block b1 · 1 msgs · summary]\nsum' }],
    parsedStr,
  );
  assert.equal(Object.hasOwn(rewrittenStr, 'messages'), false);
  assert.equal(rewrittenStr.model, 'm');
  assert.ok(Array.isArray(rewrittenStr.input));
  assert.ok(JSON.stringify(rewrittenStr.input).includes('[context-pack'));

  // 数组 input 未改写：保留其他合法字段，无 messages
  const input = [
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'u' }] },
    { type: 'function_call', call_id: 'c1', name: 'f', arguments: '{}' },
    { type: 'function_call_output', call_id: 'c1', output: 'ok' },
  ];
  const parsedArr = extractBodyMessages({ model: 'm', input, metadata: { k: 'v' } });
  const outArr = writeBackMessages({ model: 'm', input, metadata: { k: 'v' }, messages: parsedArr.messages }, parsedArr.messages, parsedArr);
  assert.equal(Object.hasOwn(outArr, 'messages'), false);
  assert.deepEqual(outArr.input, input);
  assert.deepEqual(outArr.metadata, { k: 'v' });

  // responses 数组改写（含 raw 项保留）
  const outArr2 = writeBackMessages(
    { model: 'm', input, messages: parsedArr.messages },
    [{ role: 'user', content: 'summary-item' }, ...parsedArr.messages.slice(1)],
    parsedArr,
  );
  assert.equal(Object.hasOwn(outArr2, 'messages'), false);
  assert.equal(outArr2.input[0].content[0].text, 'summary-item');
  assert.equal(outArr2.input[1].type, 'function_call');
  assert.equal(outArr2.input[2].type, 'function_call_output');

  // chat / anthropic messages 协议行为不变
  const chat = writeBackMessages({ model: 'm', messages: [msg('user', 'a')] }, [msg('user', 'b')], { protocol: 'messages' });
  assert.deepEqual(chat.messages, [msg('user', 'b')]);
  assert.equal(Object.hasOwn(chat, 'input'), false);
  const anth = writeBackMessages({ model: 'm', system: 's', messages: [] }, [msg('user', 'c')], { protocol: 'messages' });
  assert.equal(anth.system, 's');
  assert.equal(anth.messages.length, 1);
});

test('T023-D1/D2: Responses function_call/function_call_output 在压缩边界保持配对且无夹带', async () => {
  const dir = makeTmpRoot('ctxpack-t023-raw-');
  const ledger = openLedger(dir);
  const cfg = smallConfig({
    dataRoot: dir,
    windowTokens: 4000, outputReserveTokens: 500, hardBudgetTokens: 2000, softThresholdTokens: 100,
    maxBlockTokens: 1000, maxSummaryTokens: 40, summaryBudgetRatio: 0.1, summaryTimeoutMs: 2000,
    nontask: { keepRecentBlocks: 2 },
  });
  const calls = [];
  const realFetch = globalThis.fetch;
  installFakeUpstream(globalThis, calls);
  const inst = installFetchChain({ ledger, cfg, summarizer: async () => SUM, pristineFetch: globalThis.fetch });
  const input = [
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: text(160, 'r0') }] },
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: text(160, 'r1') }] },
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: text(160, 'r2') }] },
    { type: 'function_call', call_id: 'call_1', name: 'read', arguments: '{"path":"a"}' },
    { type: 'function_call_output', call_id: 'call_1', output: 'ok' },
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: text(160, 'r5') }] },
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: text(160, 'r6') }] },
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: text(160, 'r7') }] },
  ];
  try {
    const r = await postChat('https://upstream.invalid/v1/responses', { model: 'm', input }, 'S-raw');
    assert.equal(r.status, 200);
    assert.equal(calls.length, 1);
    const sent = calls[0].body;
    assert.equal(Object.hasOwn(sent, 'messages'), false);
    assert.ok(Array.isArray(sent.input));
    assert.ok(sent.input.some((it) => JSON.stringify(it).includes('[context-pack')), '前段被压缩');
    // function_call 项原样保留 + 紧随其 function_call_output
    const iCall = sent.input.findIndex((it) => it && it.type === 'function_call' && it.call_id === 'call_1');
    assert.ok(iCall >= 0, 'function_call 保留');
    const iOut = sent.input.findIndex((it) => it && it.type === 'function_call_output' && it.call_id === 'call_1');
    assert.equal(iOut, iCall + 1, 'function_call_output 紧随其后');
    const parsed = extractBodyMessages(sent);
    assert.equal(analyzePairing(parsed.messages).ok, true, '出站 raw 配对完整');
  } finally {
    try { inst.uninstall?.(); } catch { /* ignore */ }
    globalThis.fetch = realFetch;
    try { ledger.close(); } catch { /* ignore */ }
    removeTmpRoot(dir);
  }
});

test('T023-D2: 软压尾部边界不拆散 chat tool_calls 与 role:tool', async () => {
  const msgs = [
    msg('user', text(160, 'u0')),
    msg('assistant', text(160, 'a1')),
    msg('user', text(160, 'u2')),
    {
      role: 'assistant',
      content: 'call',
      tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'read', arguments: '{}' } }],
    },
    { role: 'tool', tool_call_id: 'call_1', content: 'tool-result-1' },
    msg('assistant', text(160, 'a5')),
    msg('user', text(160, 'u6')),
    msg('assistant', text(160, 'a7')),
  ];
  const body = { model: 'mock-model', messages: msgs };
  const { res, stats, blocks } = await runPreflight(msgs, {
    windowTokens: 4000, outputReserveTokens: 500, hardBudgetTokens: 2000, softThresholdTokens: 100,
  }, { sid: 'T023-chat', body });
  assert.equal(res.action, 'send');
  const sent = res.body.messages;
  assert.equal(analyzePairing(sent).ok, true, '出站配对完整');
  const sentRefs = sent.map(refOf);
  assert.ok(sentRefs.includes(refOf(msgs[3])), 'tool_calls 原文保留（原子组被保护）');
  assert.ok(sentRefs.includes(refOf(msgs[4])), 'role:tool 原文保留');
  assert.ok(sent.some((m) => typeof m.content === 'string' && m.content.startsWith('[context-pack')), '前段已压缩');
  assert.ok(stats.blocks >= 1);
  // 压掉的块不得包含配对中的任一条
  for (const b of blocks) {
    const refs = b.refs;
    assert.equal(refs.includes(refOf(msgs[3])) || refs.includes(refOf(msgs[4])), false, '块不拆配对');
  }
});

test('T023-D2: 软压边界不拆散 anthropic tool_use/tool_result，整组在压缩区时整组同块', async () => {
  const msgs = makeResponseMessages();
  const body = { model: 'mock-model', messages: msgs };
  const { res, blocks } = await runPreflight(msgs, {
    windowTokens: 4000, outputReserveTokens: 500, hardBudgetTokens: 2000, softThresholdTokens: 100,
  }, { sid: 'T023-auth', body });
  assert.equal(res.action, 'send');
  const sent = res.body.messages;
  assert.equal(analyzePairing(sent).ok, true, '出站配对完整');
  const sentRefs = sent.map(refOf);
  assert.ok(sentRefs.includes(refOf(msgs[3])), 'tool_use 原文保留');
  assert.ok(sentRefs.includes(refOf(msgs[4])), 'tool_result 原文保留');
  for (const b of blocks) {
    assert.equal(b.refs.includes(refOf(msgs[3])) || b.refs.includes(refOf(msgs[4])), false, '不在尾部边界的块拆配对');
  }

  // 第二组：配对完全落在压缩目标里（index 1 tool_use / index 2 tool_result）→ 整组同块，出站无孤儿
  const msgs2 = [
    msg('user', text(160, 'q0')),
    { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_02', name: 'read', input: { path: 'b' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_02', content: [{ type: 'text', text: 'res-02' }] }] },
    msg('assistant', text(160, 'q3')),
    msg('user', text(160, 'q4')),
    msg('assistant', text(160, 'q5')),
    msg('user', text(160, 'q6')),
    msg('assistant', text(160, 'q7')),
  ];
  const r2 = await runPreflight(msgs2, {
    windowTokens: 4000, outputReserveTokens: 500, hardBudgetTokens: 2000, softThresholdTokens: 100,
  }, { sid: 'T023-auth2', body: { model: 'mock-model', messages: msgs2 } });
  assert.equal(r2.res.action, 'send');
  const sent2 = r2.res.body.messages;
  assert.equal(analyzePairing(sent2).ok, true);
  const blockOfCall = r2.covered.get(refOf(msgs2[1]));
  const blockOfResult = r2.covered.get(refOf(msgs2[2]));
  assert.ok(blockOfCall && blockOfResult, '配对两条均被覆盖');
  assert.equal(blockOfCall, blockOfResult, '同一配对必须在同一块');
  assert.equal(sent2.map(refOf).includes(refOf(msgs2[1])), false, '被覆盖的配对原文不再注入');
  assert.equal(sent2.map(refOf).includes(refOf(msgs2[2])), false, '被覆盖的配对原文不再注入');
});

test('T023-D2: 硬压以 tool_result 作为最新 user 时保护整组；硬压+归档不产生非法配对', async () => {
  // 最新 user 消息是一个 tool_result（anthropic：tool_use 在 assistant，tool_result 在下一条 user/content）
  const msgs = [
    msg('user', text(160, 'h0')),
    msg('assistant', text(160, 'h1')),
    msg('user', text(160, 'h2')),
    msg('assistant', text(160, 'h3')),
    { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_03', name: 'read', input: { path: 'c' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_03', content: [{ type: 'text', text: 'r3' }] }] },
    msg('assistant', text(160, 'h6')),
  ];
  const body = { model: 'mock-model', messages: msgs };
  const { res, blocks } = await runPreflight(msgs, {
    windowTokens: 4000, outputReserveTokens: 500, hardBudgetTokens: 150, softThresholdTokens: 100,
    nontask: { keepRecentBlocks: 1 },
  }, { sid: 'T023-hard', body });
  // 可能因预算拒绝或发送；但绝不能发出非法配对，也绝不能有块拆散配对
  for (const b of blocks) {
    const hasCall = b.refs.includes(refOf(msgs[4]));
    const hasResult = b.refs.includes(refOf(msgs[5]));
    assert.equal(hasCall !== hasResult, false, '块不得只压配对一侧');
  }
  if (res.action === 'send') {
    assert.equal(analyzePairing(res.body.messages).ok, true, '发送的请求必须配对合法');
  } else {
    assert.equal(res.action, 'reject');
    assert.equal(res.reason, 'over-budget');
  }
});

test('T023-D2: 旧账本拆散配对自动恢复（合法输入不 422，按原子组回退原文）', async () => {
  const scenarios = [
    {
      name: '只有 tool_use 被 active 块覆盖，tool_result 是最新 user 未覆盖',
      setup(sid, msgs, ledger) {
        ledger.createBlock(sid, { refs: [refOf(msgs[0])], summary: 'bad split', trigger: 'test' });
      },
    },
    {
      name: 'tool_use 在 active 块、tool_result 在已 cleaned 块（仅一侧可见）',
      setup(sid, msgs, ledger) {
        ledger.createBlock(sid, { refs: [refOf(msgs[0])], summary: 'active side', trigger: 'test' });
        const b = ledger.createBlock(sid, { refs: [refOf(msgs[1])], summary: 'cleaned side', trigger: 'test' });
        ledger.cleanBlock(sid, b.blockId, 'test');
      },
    },
    {
      name: 'tool_use 与 tool_result 分属两个 active 块',
      setup(sid, msgs, ledger) {
        ledger.createBlock(sid, { refs: [refOf(msgs[0])], summary: 'call block', trigger: 'test' });
        ledger.createBlock(sid, { refs: [refOf(msgs[1])], summary: 'result block', trigger: 'test' });
      },
    },
  ];
  for (const [idx, sc] of scenarios.entries()) {
    const dir = makeTmpRoot(`ctxpack-t023-recover-${idx}-`);
    const ledger = openLedger(dir);
    const cfg = smallConfig({
      dataRoot: dir,
      windowTokens: 100000, outputReserveTokens: 1000, hardBudgetTokens: 50000, softThresholdTokens: 40000,
      maxBlockTokens: 1000, maxSummaryTokens: 100, summaryBudgetRatio: 0.1,
    });
    const sid = `T023-recover-${idx}`;
    const msgs = [
      { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_legacy', name: 'read', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_legacy', content: 'ok' }] },
      msg('assistant', 'done'),
    ];
    try {
      assert.equal(analyzePairing(msgs).ok, true, `${sc.name}: 原请求本身合法`);
      ledger.ingestMessages(sid, msgs.map((m, seq) => ({ ref: refOf(m), seq, role: m.role })));
      sc.setup(sid, msgs, ledger);
      const out = buildOutbound(sid, msgs, ledger);
      assert.equal(out.pairingOk, true, `${sc.name}: buildOutbound 自动恢复合法配对`);
      assert.equal(out.fallbackRaw, false, `${sc.name}: 原子组回退即可恢复，无需整请求回退`);
      const res = await preflight({
        sessionId: sid,
        body: { model: 'mock-model', messages: msgs },
        originals: new Map(msgs.map((m) => [refOf(m), m])),
        ledger, cfg, summarizer: async () => SUM, log: null,
      });
      assert.equal(res.action, 'send', `${sc.name}: 原本合法的请求必须能发送，不得 422`);
      assert.equal(analyzePairing(res.body.messages).ok, true, `${sc.name}: 发送请求配对完整`);
      const sentRefs = res.body.messages.map(refOf);
      // 最新 user 是 tool_result → 其配对 tool_use 整组回退原文
      assert.ok(sentRefs.includes(refOf(msgs[0])), `${sc.name}: tool_use 原文回退`);
      assert.ok(sentRefs.includes(refOf(msgs[1])), `${sc.name}: 最新 user tool_result 原文保留`);
    } finally {
      try { ledger.close(); } catch { /* ignore */ }
      removeTmpRoot(dir);
    }
  }
});

test('T023-D2: 输入请求本身非法配对仍 fail-closed 422', async () => {
  const dir = makeTmpRoot('ctxpack-t023-fc-');
  const ledger = openLedger(dir);
  const cfg = smallConfig({
    dataRoot: dir,
    windowTokens: 100000, outputReserveTokens: 1000, hardBudgetTokens: 50000, softThresholdTokens: 40000,
    maxBlockTokens: 1000, maxSummaryTokens: 100, summaryBudgetRatio: 0.1,
  });
  const sid = 'T023-failclosed';
  const msgs = [
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_orphan', content: 'ok' }] },
    msg('assistant', 'done'),
  ];
  try {
    assert.equal(analyzePairing(msgs).ok, false, '输入本身非法');
    ledger.ingestMessages(sid, msgs.map((m, seq) => ({ ref: refOf(m), seq, role: m.role })));
    const out = buildOutbound(sid, msgs, ledger);
    assert.equal(out.pairingOk, false, 'buildOutbound 识别输入本身孤立配对');
    const res = await preflight({
      sessionId: sid,
      body: { model: 'mock-model', messages: msgs },
      originals: new Map(msgs.map((m) => [refOf(m), m])),
      ledger, cfg, summarizer: async () => SUM, log: null,
    });
    assert.equal(res.action, 'reject', '必须本地拒绝');
    assert.equal(res.status, 422);
    assert.equal(res.reason, 'tool-pairing');
    assert.ok(ledger.events(sid).some((e) => e.type === 'rejected'));
  } finally {
    try { ledger.close(); } catch { /* ignore */ }
    removeTmpRoot(dir);
  }
});

for (const [terminal, cleanFn] of [['closed', cleanTaskClosed], ['cancelled', cleanTaskCancelled]]) {
  test(`T023-D2 补修: cleanTask${terminal === 'closed' ? 'Closed' : 'Cancelled'} 跳过最新 user 及其工具配对原子组`, async () => {
    const dir = makeTmpRoot(`ctxpack-t023-clean-${terminal}-`);
    const ledger = openLedger(dir);
    const cfg = smallConfig({
      dataRoot: dir,
      windowTokens: 100000, outputReserveTokens: 1000, hardBudgetTokens: 50000, softThresholdTokens: 40000,
      maxBlockTokens: 1000, maxSummaryTokens: 100, summaryBudgetRatio: 0.1, summaryTimeoutMs: 2000,
    });
    const sid = `T023-clean-${terminal}`;
    const msgs = [
      msg('user', text(160, 'task-start')),
      msg('assistant', text(160, 'hist-1')),
      msg('user', text(160, 'hist-2')),
      { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_latest', name: 'read', input: { path: 'z' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_latest', content: [{ type: 'text', text: 'zr' }] }] },
    ];
    const refs = msgs.map(refOf);
    try {
      ledger.setTaskLink(sid, 'T900', { firstRef: refs[0], lastRef: refs[4], state: 'open' });
      ledger.ingestMessages(sid, msgs);
      for (const r of refs) ledger.setMessageTask(sid, r, 'T900');
      const originals = new Map(msgs.map((m) => [refOf(m), m]));
      const protectedRefs = new Set([refs[3], refs[4]]);
      const res = await cleanFn({
        taskId: 'T900', ledger, cfg, dataRoot: dir, originals,
        summarizer: async () => 'SUM', now: Date.now(), protectedRefs,
      });
      assert.equal(res.errors.length, 0, '清理无错误');
      const allBlocks = [...res.createdBlocks, ...res.cleanedExistingBlocks];
      assert.ok(allBlocks.length >= 1, '其余历史仍正常清理成任务块');
      for (const b of allBlocks) {
        const row = ledger.blockById(sid, b.blockId);
        assert.ok(row && Array.isArray(row.refs), '块存在');
        assert.equal(row.refs.some((r) => protectedRefs.has(r)), false, '任务块不得包含受保护的配对成员');
      }
      // 受保护成员仍是未覆盖原文（coverage 未被任务块占用）
      const covered = ledger.coveredRefs(sid);
      assert.equal(covered.has(refs[3]) || covered.has(refs[4]), false, '受保护配对组保持未覆盖');
      const out = buildOutbound(sid, msgs, ledger);
      assert.equal(out.pairingOk, true, '清理后出站配对合法');
      const sentRefs = out.messages.map(refOf);
      assert.ok(sentRefs.includes(refs[3]) && sentRefs.includes(refs[4]), '最新 user 配对组原文保留');
      const pf = await preflight({
        sessionId: sid, body: { model: 'mock-model', messages: msgs }, originals,
        ledger, cfg, summarizer: async () => 'SUM', log: null,
      });
      assert.equal(pf.action, 'send', `preflight 不得返回 422（${terminal}）`);
      assert.equal(analyzePairing(pf.body.messages).ok, true, '发送请求配对完整');
      const pfRefs = pf.body.messages.map(refOf);
      assert.ok(pfRefs.includes(refs[3]) && pfRefs.includes(refs[4]), '发送请求保留受保护原文');
    } finally {
      try { ledger.close(); } catch { /* ignore */ }
      removeTmpRoot(dir);
    }
  });
}

test('T023-D2 补修: 已有 active 任务块含最新 user 配对组时 cleanTaskClosed 不清理该块', async () => {
  const dir = makeTmpRoot('ctxpack-t023-clean-active-');
  const ledger = openLedger(dir);
  const cfg = smallConfig({
    dataRoot: dir,
    windowTokens: 100000, outputReserveTokens: 1000, hardBudgetTokens: 50000, softThresholdTokens: 40000,
    maxBlockTokens: 1000, maxSummaryTokens: 100, summaryBudgetRatio: 0.1, summaryTimeoutMs: 2000,
  });
  const sid = 'T023-clean-active';
  const msgs = [
    msg('user', text(160, 'task-start')),
    msg('assistant', text(160, 'hist-1')),
    { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_active', name: 'read', input: { path: 'y' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_active', content: [{ type: 'text', text: 'yr' }] }] },
  ];
  const refs = msgs.map(refOf);
  try {
    ledger.setTaskLink(sid, 'T901', { firstRef: refs[0], lastRef: refs[3], state: 'open' });
    ledger.ingestMessages(sid, msgs);
    for (const r of refs) ledger.setMessageTask(sid, r, 'T901');
    const activeBlock = ledger.createBlock(sid, {
      kind: 'task', taskId: 'T901', generation: 0, refs: [refs[2], refs[3]], summary: 'existing active group', trigger: 'test',
    });
    const originals = new Map(msgs.map((m) => [refOf(m), m]));
    const protectedRefs = new Set([refs[2], refs[3]]);
    const res = await cleanTaskClosed({
      taskId: 'T901', ledger, cfg, dataRoot: dir, originals,
      summarizer: async () => 'SUM', now: Date.now(), protectedRefs,
    });
    assert.equal(res.errors.length, 0);
    assert.equal(ledger.blockById(sid, activeBlock.blockId).status, 'active', '含受保护成员的既有 active 块保持 active');
    assert.equal(res.cleanedExistingBlocks.some((b) => b.blockId === activeBlock.blockId), false, '不清理受保护块');
    assert.ok(res.createdBlocks.some((b) => b.blockId !== activeBlock.blockId), '其余历史已清理');
    const out = buildOutbound(sid, msgs, ledger);
    assert.equal(out.pairingOk, true, '出站配对合法');
    const outRefs = out.messages.map(refOf);
    assert.ok(outRefs.includes(refs[2]) && outRefs.includes(refs[3]), '最新 user 配对组原文保留');
    const pf = await preflight({
      sessionId: sid, body: { model: 'mock-model', messages: msgs }, originals,
      ledger, cfg, summarizer: async () => 'SUM', log: null,
    });
    assert.equal(pf.action, 'send', 'preflight 发送不 422');
    assert.equal(analyzePairing(pf.body.messages).ok, true, '发送请求配对完整');
  } finally {
    try { ledger.close(); } catch { /* ignore */ }
    removeTmpRoot(dir);
  }
});

test('T023-D2: 配对分析器识别孤儿/缺失/重复 id，原子选择不拆组', () => {
  const okChat = [
    { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'f', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: 'r' },
  ];
  assert.equal(analyzePairing(okChat).ok, true);
  assert.equal(analyzePairing([okChat[0]]).ok, false, '缺结果 → 孤儿 tool_use');
  assert.equal(analyzePairing([okChat[1]]).ok, false, '无调用 → 孤儿 tool_result');
  assert.equal(analyzePairing([
    { role: 'assistant', content: [{ type: 'tool_use', id: '', name: 'f', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: '', content: 'r' }] },
  ]).ok, false, '空 id 非法');
  assert.equal(analyzePairing([okChat[0], okChat[1], okChat[1]]).ok, false, '重复结果');

  const refs = okChat.map(refOf);
  const { groups } = analyzeToolGroups(okChat);
  assert.equal(groups.length, 1);
  assert.equal(selectAtomicRefs(refs, new Set([refs[0]]), groups).length, 0, '只允许一侧时整组跳过');
  assert.equal(selectAtomicRefs(refs, new Set(refs), groups).length, 2, '整组允许时全选');
});

test('T023-D3: 无消费者的三个配置键已移除且不再作为假开关进入 cfg', () => {
  const defaults = loadDefaults();
  for (const k of ['estimatorDivisor', 'taskCloseDelayMs', 'archiveRetentionDays']) {
    assert.equal(Object.hasOwn(defaults, k), false, `${k} 应从 config.json 移除`);
    const cfg = loadConfig({ [k]: 123 });
    assert.equal(Object.hasOwn(cfg, k), false, `${k} 不应进入 cfg`);
    assert.ok(cfg._warnings.some((w) => w.includes(k)), `${k} 应给出移除警告`);
  }
});

test('T023-D4: SHA256SUMS.txt 存在、可重算校验，脚本可生成到指定路径', () => {
  const rootSums = join(REPO, 'SHA256SUMS.txt');
  assert.ok(existsSync(rootSums), '仓库根应有 SHA256SUMS.txt');
  const tmpDir = makeTmpRoot('ctxpack-t023-sums-');
  try {
    const outFile = join(tmpDir, 'SHA256SUMS.txt');
    // 直接调用脚本导出函数（不用子进程：Windows 沙盒下 node spawn pipe 会 EPERM）
    writeFileSync(outFile, makeManifest(), 'utf8');
    const verify = (file) => {
      const lines = readFileSync(file, 'utf8').trim().split(/\r?\n/).filter(Boolean);
      assert.ok(lines.length > 5, '清单行数');
      const listed = new Set();
      for (const line of lines) {
        const m = /^([0-9a-f]{64})  (.+)$/.exec(line);
        assert.ok(m, `格式错误: ${line}`);
        const rel = m[2];
        listed.add(rel);
        const actual = createHash('sha256').update(readFileSync(join(REPO, ...rel.split('/')))).digest('hex');
        assert.equal(actual, m[1], `${rel} 校验和一致`);
      }
      for (const must of ['package.json', 'config.json', 'lib/index.js', 'lib/protocol.js', 'README.md', 'CHANGELOG.md']) {
        assert.ok(listed.has(must), `清单应包含 ${must}`);
      }
      return listed;
    };
    const a = verify(rootSums);
    const b = verify(outFile);
    assert.deepEqual([...a].sort(), [...b].sort(), '仓库根清单与脚本输出一致');
    // CLI 入口的 --verify 验证（同文件进程内调用 verifyManifest）
    const verified = verifyManifest(rootSums);
    assert.deepEqual(verified, [], 'verifyManifest 无错误');
  } finally {
    removeTmpRoot(tmpDir);
  }
});

test('T023-D5: loadConfig 警告与账本打开失败可由宿主日志/警告看到（不再落空条件）', () => {
  const root = makeTmpRoot('ctxpack-t023-d5-');
  const realFetch = globalThis.fetch;
  try {
    // 1) 配置警告经 logger.warn
    const warns = [];
    const errors = [];
    let dispose;
    const ctx = {
      config: { dataRoot: join(root, 'ok-data'), windowTokens: 1000, outputReserveTokens: 100, hardBudgetTokens: 10, softThresholdTokens: 999999 },
      effect: (fn) => { dispose = fn; },
      logger: {
        info: () => {}, debug: () => {},
        warn: (m) => warns.push(String(m)),
        error: (m) => errors.push(String(m)),
      },
    };
    apply(ctx, ctx.config);
    const joinedWarn = warns.join('\n');
    assert.ok(joinedWarn.includes('softThresholdTokens'), '配置回退警告应出现');
    try { dispose?.(); } catch { /* ignore */ }
    globalThis.fetch = realFetch;

    // 2) 账本打开失败：logger.error 带 ledger-open-failed，且返回禁用对象不崩
    // dataRoot 指向普通文件下的子路径 → openLedger 必然失败
    writeFileSync(join(root, 'file-blocker'), 'x');
    const errs2 = [];
    const ctx2 = {
      config: { dataRoot: join(root, 'file-blocker', 'context-pack') },
      logger: { info: () => {}, debug: () => {}, warn: () => {}, error: (m) => errs2.push(String(m)) },
    };
    const r2 = apply(ctx2, ctx2.config);
    assert.equal(r2?.ok, false);
    assert.equal(r2?.disabled, true);
    const joinedErr = errs2.join('\n');
    assert.ok(joinedErr.includes('ledger-open-failed'), '账本打开失败应可被日志看到');
    assert.ok(errs2.length >= 1);
  } finally {
    globalThis.fetch = realFetch;
    removeTmpRoot(root);
  }
});
