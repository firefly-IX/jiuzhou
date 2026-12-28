// T010.test.mjs — D2（最新 user 消息原文保底出站）与 D3（任务分类误触发收紧）回归
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openLedger } from '../lib/ledger.js';
import { refOf } from '../lib/refs.js';
import { classifyMessage, attributeMessages } from '../lib/classifier.js';
import { cleanTaskClosed } from '../lib/cleaner.js';
import { buildOutbound } from '../lib/outbound.js';
import { preflight } from '../lib/gate.js';
import { installFetchChain } from '../lib/intercept.js';
import {
  makeTmpRoot, removeTmpRoot, msg, smallConfig, installFakeUpstream, postChat, makeMessages,
} from './helpers.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..', '..', '..');
// 341 段长测注入回归需要只读快照；默认从 test/fixtures 读取（不存在则跳过），可用环境变量指向本地快照
const T009_TIMELINE = process.env.CONTEXT_JZ_T009_TIMELINE || join(HERE, 'fixtures', 't009-timeline.json');
const T009_SNAP = process.env.CONTEXT_JZ_T009_SNAPSHOT || join(HERE, 'fixtures', 't009-memory-snapshot');
const URL = 'https://upstream.invalid/v1/chat/completions';

function simpleSummarizer() {
  return async () => '摘要' + 'x'.repeat(20);
}

test('T010-1 分类边界：控制位命令保留，正文/列表里的关键词不再误触发', () => {
  // 原有语义保留
  assert.deepEqual(
    (({ event, taskId }) => ({ event, taskId }))(classifyMessage(msg('user', '[dsh-master 消息] 派活：T020（示例）'), {})),
    { event: 'task_started', taskId: 'T020' });
  assert.deepEqual(
    (({ event, taskId }) => ({ event, taskId }))(classifyMessage(msg('user', '[dsh-master 消息] T003 · 派活：T003（跨会话任务）'), {})),
    { event: 'task_started', taskId: 'T003' });
  assert.equal(classifyMessage(msg('user', '验收：T020 通过（任务完成）'), {}).event, 'task_closed');
  assert.equal(classifyMessage(msg('user', '打回：T020 返工'), {}).event, 'task_reopened');
  assert.equal(classifyMessage(msg('user', '验收：T020 打回（返工）'), {}).event, 'task_reopened');
  // dsh-master 真实信封两行格式
  const env = '[dsh-master 消息 · 来自 00000000-0000-4000-8000-000000000000 · 发给 worker · T020 · 验收 · 2026-01-01 0000]（消息键 review:T020:G1:通过）\n验收：T020 闸门 G1 通过';
  assert.equal(classifyMessage(msg('user', env), {}).event, 'task_closed');
  assert.equal(classifyMessage(msg('user', env), {}).taskId, 'T020');
  // 正文关键词不触发
  const mem18 = '[TEST-FIXTURE 长测注入｜fixture/sample.md｜段1/2｜seq 65｜虚拟日 17]\n' +
    '- 示例正文：某项工作需要审核并验收通过后才算完成。\n- 派活：T999 示例长测\n';
  const c1 = classifyMessage(msg('user', mem18), { currentTask: null });
  assert.equal(c1.event, null, '正文里的验收通过/派活：不得触发事件');
  assert.equal(c1.taskId, null);
  assert.equal(classifyMessage(msg('user', '- 示例材料的要求已经写进派活：**3–5 分钟**'), {}).event, null);
  assert.equal(classifyMessage(msg('user', '- 验收：'), {}).event, null);
  assert.equal(classifyMessage(msg('user', '验收通过'), {}).event, null, '裸「验收通过」不再算控制消息');
  // 长消息（> 4000 字）即使开头是控制行也不算控制消息
  const long = '派活：T099（示例）\n' + 'x'.repeat(5000);
  assert.equal(classifyMessage(msg('user', long), {}).event, null);
  // 控制行位于 600 字窗口之外不算
  const far = 'y\n'.repeat(400) + '派活：T099（示例）';
  assert.equal(classifyMessage(msg('user', far), {}).event, null);
  // 非 user 角色不触发
  assert.equal(classifyMessage(msg('assistant', '派活：T098（示例）'), {}).event, null);
  // 任务号只从控制行取，不从正文/标题抓
  const inline = '派活：T020（示例）\n正文提到 T999 与 out/T888/';
  const c2 = classifyMessage(msg('user', inline), {});
  assert.equal(c2.taskId, 'T020');
  assert.equal(c2.event, 'task_started');
});

test('T010-1b 341 段长测注入消息（只读快照）零误触发', (t) => {
  if (!existsSync(T009_TIMELINE) || !existsSync(T009_SNAP)) {
    t.skip('T009 快照/时间线不存在，跳过 341 段回归');
    return;
  }
  const timeline = JSON.parse(readFileSync(T009_TIMELINE, 'utf8'));
  const segs = timeline.segments;
  assert.equal(segs.length, 341);
  const texts = segs.map((s) => {
    const raw = readFileSync(join(T009_SNAP, s.file), 'utf8').slice(s.start, s.end);
    return `[LONG-TEST 长测注入｜${s.file}｜段${s.segIndex}/${s.segTotal}｜seq ${s.seq}｜虚拟日 ${s.day}]\n` + raw;
  });
  for (let i = 0; i < texts.length; i++) {
    const c = classifyMessage(msg('user', texts[i]), { currentTask: null });
    assert.equal(c.event, null, `seq${segs[i].seq} 不得触发事件 (${c.event})`);
    assert.equal(c.taskId, null, `seq${segs[i].seq} 不得归属任务 (${c.taskId})`);
  }
  const dir = makeTmpRoot('ctxpack-t010-mem-');
  const ledger = openLedger(dir);
  try {
    const att = attributeMessages({ sessionId: 'mem341', messages: texts.map((x) => msg('user', x)), ledger });
    assert.equal(att.events.length, 0);
    assert.equal(att.unassigned, 341);
    assert.equal(ledger.listTaskLinksBySession('mem341').length, 0);
    assert.equal(ledger.blocksOf('mem341', ['active', 'cleaned', 'archived']).length, 0);
    assert.equal(ledger.stats('mem341').messages, 341);
  } finally {
    ledger.close();
    removeTmpRoot(dir);
  }
});

test('T010-2 D2 最新 user 消息在任何覆盖状态下都原文出站', async () => {
  const dir = makeTmpRoot('ctxpack-t010-d2-');
  const ledger = openLedger(dir);
  const cfg = smallConfig({});
  try {
    // (a) 被任务清理成 cleaned 块：闭包消息（最新 user）仍逐字出站
    const sid = 'sess-d2-task';
    const msgs = [
      msg('user', '派活：T010（示例任务）'),
      msg('user', '任务细节：请实现模块甲并跑测试，输出到 out/T010/'),
      msg('assistant', '我正在实现模块甲，写完了 120 行代码。'),
      msg('user', '验收：T010 通过（任务完成）'),
    ];
    const originals = new Map(msgs.map((m) => [refOf(m), m]));
    const att = attributeMessages({ sessionId: sid, messages: msgs, ledger });
    assert.ok(att.events.some((e) => e.event === 'task_closed'));
    const res = await cleanTaskClosed({ taskId: 'T010', ledger, cfg, dataRoot: dir, originals: () => originals, summarizer: simpleSummarizer() });
    assert.ok(res.createdBlocks.length >= 1);
    const latest = msgs[msgs.length - 1];
    const latestRef = refOf(latest);
    // 账本侧（不存原文正文，只存 ref/归属/覆盖；验证消息记录与块覆盖完整、缓存摘要落盘）
    assert.ok(ledger.messageByRef(sid, latestRef), '消息记录不丢');
    const tb = ledger.blocksOfTask('T010');
    assert.ok(tb.some((b) => b.refs.includes(latestRef)), '任务块 refs 含最新 user');
    for (const b of tb) {
      assert.ok(b.coldPath && existsSync(join(dir, b.coldPath)), '缓存 JSON 存在');
    }
    const out = buildOutbound(sid, msgs, ledger);
    assert.ok(out.messages.some((m) => m.role === 'user' && m.content === latest.content), 'D2(a) 最新 user 原文逐字出站');
    const outText = JSON.stringify(out.messages);
    assert.ok(!outText.includes('正在实现模块甲'), '旧任务原文已清理');
    assert.ok(outText.includes('[context-pack · task T010 已结束并清理'), '指针仍在');
    assert.equal(out.uncoveredRefs.filter((r) => msgs.some((m) => refOf(m) === r)).length, 0, 'T3 uncoveredRefs 语义不变');

    // (b) 最新 user 被归档块覆盖 → 仍原文出站
    const sid2 = 'sess-d2-arch';
    const m2 = makeMessages(4, 60, 'arch');
    ledger.ingestMessages(sid2, m2);
    const lastUser2 = [...m2].reverse().find((m) => m.role === 'user');
    const blk2 = ledger.createBlock(sid2, { kind: 'nontask', refs: m2.map(refOf), summary: '摘要归档', trigger: 'test' });
    ledger.archiveBlock(sid2, blk2.blockId, 'test');
    const out2 = buildOutbound(sid2, m2, ledger);
    assert.ok(out2.messages.some((m) => refOf(m) === refOf(lastUser2) && m.content === lastUser2.content), 'D2(b) 归档后最新 user 原文在');

    // (c) 最新 user 被 active 块覆盖 → 摘要注入 + 最新 user 原文同时在
    const sid3 = 'sess-d2-active';
    const m3 = makeMessages(4, 60, 'active');
    ledger.ingestMessages(sid3, m3);
    const lastUser3 = [...m3].reverse().find((m) => m.role === 'user');
    ledger.createBlock(sid3, { kind: 'nontask', refs: m3.map(refOf), summary: '摘要活跃', trigger: 'test' });
    const out3 = buildOutbound(sid3, m3, ledger);
    assert.ok(out3.messages.some((m) => refOf(m) === refOf(lastUser3) && m.content === lastUser3.content), 'D2(c) active 块覆盖后最新 user 原文在');
    assert.ok(injectedBlockCount(out3) >= 1);
  } finally {
    ledger.close();
    removeTmpRoot(dir);
  }
  function injectedBlockCount(out) {
    return out.messages.filter((m) => String(m.content).startsWith('[context-pack · block ')).length;
  }
});

test('T010-3 D2 硬门压缩目标排除最新 user（软/硬两阶段），超预算时 fail-closed 不压它', async () => {
  const dir = makeTmpRoot('ctxpack-t010-gate-');
  const ledger = openLedger(dir);
  const sid = 'sess-d2-gate';
  const msgs = [
    ...makeMessages(8, 120, 'g'),
    msg('user', '最新任务指令原文-必须保底出站-' + 'z'.repeat(80)),
  ];
  const originals = new Map(msgs.map((m) => [refOf(m), m]));
  const latestUser = msgs[msgs.length - 1];
  const latestRef = refOf(latestUser);
  const calls = [];
  const summarizer = async (p) => { calls.push(p); return 'S' + 'x'.repeat(30); };
  try {
    const cfg = smallConfig({
      windowTokens: 500, outputReserveTokens: 100, hardBudgetTokens: 400, softThresholdTokens: 150,
      maxBlockTokens: 1000, summaryBudgetRatio: 0.2, maxSummaryTokens: 60, summaryTimeoutMs: 2000,
    });
    const dec = await preflight({ sessionId: sid, body: { model: 'm', messages: msgs }, originals, ledger, cfg, summarizer });
    assert.equal(dec.action, 'send');
    const sentText = JSON.stringify(dec.body.messages);
    assert.ok(sentText.includes(latestUser.content), '最新 user 原文逐字在出站');
    for (const b of ledger.blocksOf(sid, ['active', 'archived', 'stale', 'cleaned'])) {
      assert.ok(!b.refs.includes(latestRef), '任何块都不得覆盖最新 user ref');
    }
    // 最新 user 本身超出硬预算：硬压其他消息后仍超 → 422（不压最新 user）
    const dir2 = makeTmpRoot('ctxpack-t010-gate2-');
    const ledger2 = openLedger(dir2);
    try {
      const hugeLatest = msg('user', '超长最新指令' + 'q'.repeat(1200));
      const msgs2 = [msg('user', 'old-1 ' + 'a'.repeat(100)), msg('assistant', 'old-2 ' + 'b'.repeat(100)), hugeLatest];
      const originals2 = new Map(msgs2.map((m) => [refOf(m), m]));
      ledger2.ingestMessages('sess-d2-gate2', msgs2);
      const cfg2 = smallConfig({
        windowTokens: 300, outputReserveTokens: 100, hardBudgetTokens: 200, softThresholdTokens: 100,
        maxBlockTokens: 1000, summaryBudgetRatio: 0.2, maxSummaryTokens: 40, summaryTimeoutMs: 2000,
      });
      const dec2 = await preflight({ sessionId: 'sess-d2-gate2', body: { model: 'm', messages: msgs2 }, originals: originals2, ledger: ledger2, cfg: cfg2, summarizer: async () => 'S' + 'x'.repeat(20) });
      assert.equal(dec2.action, 'reject');
      assert.equal(dec2.status, 422);
      assert.equal(dec2.reason, 'over-budget');
      for (const b of ledger2.listAllBlocks()) assert.ok(!b.refs.includes(refOf(hugeLatest)), '被拒也不得把最新 user 压进块');
      assert.ok(ledger2.messageByRef('sess-d2-gate2', refOf(hugeLatest)), '消息记录仍在');
    } finally {
      ledger2.close();
      removeTmpRoot(dir2);
    }
  } finally {
    ledger.close();
    removeTmpRoot(dir);
  }
});

test('T010-4 D2/D3 端到端（fetch 链）：seq65 式「标题含任务号 + 正文含验收通过」200、最新 user 原文在、不触发清理', async () => {
  const dir = makeTmpRoot('ctxpack-t010-e2e-');
  const ledger = openLedger(dir);
  const calls = [];
  const realFetch = globalThis.fetch;
  installFakeUpstream(globalThis, calls);
  const cfg = smallConfig({
    windowTokens: 3000, outputReserveTokens: 500, hardBudgetTokens: 2500, softThresholdTokens: 800,
    maxBlockTokens: 200, summaryBudgetRatio: 0.2, maxSummaryTokens: 60, summaryTimeoutMs: 2000,
  });
  const summarizer = async () => 'T010摘要#' + 'x'.repeat(20);
  const fakeUpstream = globalThis.fetch;
  installFetchChain({ ledger, cfg, summarizer, pristineFetch: fakeUpstream });
  try {
    const sid = 'T010-e2e-seq65';
    const hist = [
      msg('system', '你是测试助手。'),
      msg('user', '历史消息一：' + 'h'.repeat(200)),
      msg('assistant', '历史回复一：' + 'a'.repeat(200)),
      msg('user', '历史消息二：' + 'h'.repeat(200)),
      msg('assistant', '历史回复二：' + 'a'.repeat(200)),
    ];
    const latestText = '[TEST-FIXTURE 长测注入｜fixture/sample.md｜段1/2｜seq 65｜虚拟日 17]\n' +
      '- 示例正文：某项工作需要审核并验收通过后才算完成。\n' +
      '- 示例要求：交付内容已写明派活：步骤与时间安排。\n' + '正文'.repeat(200);
    const msgs = [...hist, msg('user', latestText)];
    const r = await postChat(URL, { model: 'mock-model', messages: msgs }, sid);
    assert.equal(r.status, 200);
    assert.equal(calls.length, 1, '上游 1 次');
    const sent = calls[0].body.messages;
    const found = sent.some((m) => m.role === 'user' && typeof m.content === 'string' && m.content === latestText);
    assert.equal(found, true, '最新 user 原文逐字出站');
    assert.equal(ledger.listTaskLinksBySession(sid).length, 0, '无任务误触发');
    const ev = ledger.events(sid, 200);
    assert.equal(ev.filter((e) => e.type === 'task_closed' || e.type === 'task_started' || e.type === 'cleaned').length, 0);
    assert.equal(ledger.blocksOfTask('T999').length, 0);
    assert.ok(ledger.messageByRef(sid, refOf(msg('user', latestText))), '账本消息记录不丢');
    // 合法的验收控制消息仍能触发（发送之后补发真实验收）
    const r2 = await postChat(URL, { model: 'mock-model', messages: [...msgs, msg('user', '验收：T010 通过（任务完成）')] }, sid);
    assert.equal(r2.status, 200);
    const ev2 = ledger.events(sid, 200);
    assert.ok(ev2.some((e) => e.type === 'task_closed' && e.payload?.taskId === 'T010'), '真实验收仍触发 task_closed');
  } finally {
    try { globalThis.fetch?.__dshUninstall?.(); } catch { /* ignore */ }
    globalThis.fetch = realFetch;
    try { ledger.close(); } catch { /* ignore */ }
    removeTmpRoot(dir);
  }
});
