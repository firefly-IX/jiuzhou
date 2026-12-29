// T017.test.mjs — 双模式 taskSource（master + 自带规则）、来源过滤、生命周期、切块隔离、审计、config/status/reclassify
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openLedger } from '../lib/ledger.js';
import { refOf } from '../lib/refs.js';
import { loadConfig } from '../lib/config.js';
import {
  detectSourceFilter, scoreBuiltinFeatures, bandConfidence, BuiltinTaskSource,
  applyTaskClassification, reclassifyMessages, taskSourceStatus, TASK_SOURCE_API_VERSION,
} from '../lib/tasksource.js';
import { compressRangeByClass } from '../lib/compress.js';
import { cleanTaskCancelled, cleanTaskClosed } from '../lib/cleaner.js';
import { buildOutbound } from '../lib/outbound.js';
import { computeStatus, handleCommand, createHttpHandler } from '../lib/api.js';
import { installFetchChain } from '../lib/intercept.js';
import { makeTmpRoot, removeTmpRoot, msg, smallConfig } from './helpers.mjs';

function setup() {
  const root = makeTmpRoot('ctxpack-t017-');
  const dataRoot = join(root, 'data');
  const ledger = openLedger(dataRoot);
  return { root, dataRoot, ledger };
}
function teardown({ root, ledger }) {
  try { ledger.close(); } catch { /* ignore */ }
  removeTmpRoot(root);
}
const summarizer = async () => '摘要' + 'x'.repeat(10);
const originalsOf = (messages) => new Map(messages.map((m) => [refOf(m), m]));

test('T017-1 来源过滤 + 特征评分：记忆/提醒/摘要不算任务，控制位才触发事件', () => {
  assert.equal(detectSourceFilter(msg('user', '<system-reminder> 任务 T001')).excluded, true);
  assert.equal(detectSourceFilter(msg('user', '[memsearch] Recall available')).excluded, true);
  assert.equal(detectSourceFilter(msg('user', 'Time sampled while preparing turn')).excluded, true);
  assert.equal(detectSourceFilter(msg('user', '[dsh-master 相关前情（自动推送）] 派活：T001')).excluded, true);
  assert.equal(detectSourceFilter(msg('user', '[compressed] 摘要: 验收通过')).excluded, true);
  assert.equal(detectSourceFilter(msg('user', '派活：T001（示例）')).excluded, false);

  const mem = '[T009 记忆注入｜fixture/sample.md｜段1/2｜seq 65]\n- 正文：某项工作要验收通过才算完成。\n- 派活：L1223-1 示例长测\n- 规则：任务分类器讨论一下验收';
  const feat = scoreBuiltinFeatures(msg('user', mem), mem, mem);
  assert.equal(feat.veto, 'veto:meta');
  assert.ok(feat.raw <= 20);
  assert.ok(bandConfidence(feat.raw) <= 20);
  const longText = '派活：T099（示例）\n' + 'x'.repeat(5000);
  assert.equal(scoreBuiltinFeatures(msg('user', longText), longText, longText).veto, 'veto:long-text');
  const control = scoreBuiltinFeatures(msg('user', '派活：T001（示例）'), '派活：T001（示例）', '派活：T001（示例）');
  assert.ok(control.taskId === 'T001');
});

test('T017-2 自带规则生命周期：派活→就绪→短确认关闭；取消事件；无就绪时「好」不关闭', async () => {
  const ctx = setup();
  try {
    // 无 agent 就绪时「好」不触发关闭
    const s0 = 's0';
    await applyTaskClassification({
      sessionId: s0, ledger: ctx.ledger, cfg: smallConfig({ taskSource: 'builtin' }), globalObj: {},
      messages: [msg('user', '派活：T003（示例）'), msg('assistant', '普通回复'), msg('user', '好')],
    });
    assert.equal(ctx.ledger.getTaskLink(s0, 'T003').state, 'open');
    const ev0 = ctx.ledger.events(s0, 50).filter((e) => e.type === 'task_closed');
    assert.equal(ev0.length, 0);

    // 有 agent 就绪后「好」→ short-confirm task_closed
    const s1 = 's1';
    const r1 = await applyTaskClassification({
      sessionId: s1, ledger: ctx.ledger, cfg: smallConfig({ taskSource: 'builtin' }), globalObj: {},
      messages: [
        msg('user', '派活：T002（示例）'),
        { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'master_report', arguments: JSON.stringify({ task: 'T002', state: '就绪' }) } }] },
        msg('user', '好'),
      ],
    });
    const ev = r1.events.map((e) => `${e.event}:${e.taskId}:${e.attribution}`);
    assert.ok(ev.includes('task_started:T002:dispatch'));
    assert.ok(ev.includes('task_report:T002:tool-param'));
    assert.ok(ev.includes('task_closed:T002:short-confirm'));
    assert.equal(ctx.ledger.getTaskLink(s1, 'T002').state, 'closed');
    // 审计事件带 source/ruleIds/score/reasons
    const audits = ctx.ledger.events(s1, 100).filter((e) => e.type === 'task_audit');
    assert.ok(audits.length >= 3);
    const last = audits.find((e) => e.payload && e.payload.event === 'task_closed');
    assert.equal(last.payload.source, 'builtin');
    assert.ok(Array.isArray(last.payload.ruleIds) && last.payload.ruleIds.includes('T1:short-confirm-close'));
    assert.ok(typeof last.payload.score === 'number' && Array.isArray(last.payload.reasons));

    // 取消事件 + cleanTaskCancelled：任务块 cleaned + 缓存 + 指针（已取消并清理）
    const s2 = 's2';
    const msgs2 = [msg('user', '派活：T004（示例）'), msg('user', '取消：T004')];
    const r2 = await applyTaskClassification({
      sessionId: s2, ledger: ctx.ledger, cfg: smallConfig({ taskSource: 'builtin' }), globalObj: {}, messages: msgs2,
    });
    assert.ok(r2.events.some((e) => e.event === 'task_cancelled' && e.taskId === 'T004'));
    assert.equal(ctx.ledger.getTaskLink(s2, 'T004').state, 'cancelled');
    const res = await cleanTaskCancelled({
      taskId: 'T004', ledger: ctx.ledger, cfg: smallConfig({ taskSource: 'builtin' }), dataRoot: ctx.dataRoot,
      originals: originalsOf(msgs2), summarizer,
    });
    assert.ok(res.createdBlocks.length >= 1);
    assert.ok(res.pointers.length >= 1);
    const blocks = ctx.ledger.blocksOfTask('T004');
    assert.equal(blocks[0].status, 'cleaned');
    assert.ok(blocks[0].coldPath);
    const out = buildOutbound(s2, msgs2, ctx.ledger);
    assert.ok(out.messages.some((m) => /已取消并清理/.test(String(m.content))));
    // task_links 表迁移后能存 cancelled
    assert.equal(ctx.ledger.listTaskLinksByTask('T004')[0].state, 'cancelled');
  } finally { teardown(ctx); }
});

test('T017-3 341 段记忆注入（合成）零 lifecycle 事件、零 task block、零混装', async () => {
  const ctx = setup();
  try {
    const mems = [];
    for (let i = 0; i < 120; i++) {
      mems.push(msg('user', `[T009 记忆注入｜创世纪/卷${i}｜段${i}]\n内容：曾经派活：T900 处理某事，后来验收通过；这里只是记忆。\n规则：分类器示例`));
    }
    const r = await applyTaskClassification({
      sessionId: 'mem', ledger: ctx.ledger, cfg: smallConfig({ taskSource: 'builtin' }), globalObj: {}, messages: mems,
    });
    assert.equal(r.events.length, 0);
    assert.equal(ctx.ledger.listTaskLinksBySession('mem').length, 0);
    const eventsOfType = (t) => ctx.ledger.events('mem', 500).filter((e) => e.type === t);
    for (const t of ['task_started', 'task_report', 'task_closed', 'task_reopened', 'task_cancelled']) {
      assert.equal(eventsOfType(t).length, 0, `不得出现 ${t}`);
    }
    // 全部 nontask（或 unassigned）→ 压缩只生成 nontask 块，无 task 块
    const refs = mems.map(refOf);
    const blocks = await compressRangeByClass({
      sessionId: 'mem', refs, originals: originalsOf(mems), summarizer, ledger: ctx.ledger,
      cfg: smallConfig({ taskSource: 'builtin', maxBlockTokens: 3000 }), trigger: 'test',
    });
    assert.ok(blocks.length >= 1);
    assert.ok(blocks.every((b) => b.kind === 'nontask' && b.classKey === 'nontask'));
    assert.equal(ctx.ledger.blocksOfTask('T900').length, 0);
  } finally { teardown(ctx); }
});

test('T017-4 master 严格模式：无 master 时 fail-closed degraded（不归任务、不清理）；auto 降级 builtin 记 fallback', async () => {
  const ctx = setup();
  try {
    const strict = await applyTaskClassification({
      sessionId: 'm1', ledger: ctx.ledger, cfg: smallConfig({ taskSource: 'master' }), globalObj: {},
      messages: [msg('user', '派活：T005（示例）'), msg('user', '验收：T005 通过（任务完成）')],
    });
    assert.equal(strict.source, 'master');
    assert.equal(strict.degraded, true);
    assert.equal(strict.events.length, 0);
    assert.equal(ctx.ledger.listTaskLinksBySession('m1').length, 0);
    assert.ok(ctx.ledger.events('m1', 50).some((e) => e.type === 'task_source_degraded'));
    const st1 = computeStatus({ ledger: ctx.ledger, cfg: smallConfig({ taskSource: 'master' }), dataRoot: ctx.dataRoot, sessionId: 'm1' });
    assert.equal(st1.taskSource.source, 'master');
    assert.equal(st1.taskSource.degraded, true);
    assert.equal(st1.taskSource.configured, 'master');

    const auto = await applyTaskClassification({
      sessionId: 'm2', ledger: ctx.ledger, cfg: smallConfig({ taskSource: 'auto' }), globalObj: {},
      messages: [msg('user', '派活：T006（示例）')],
    });
    assert.equal(auto.source, 'builtin');
    assert.equal(auto.fallback, 'builtin');
    assert.ok(ctx.ledger.events('m2', 50).some((e) => e.type === 'task_source_fallback'));
    assert.equal(ctx.ledger.getTaskLink('m2', 'T006').state, 'open');
  } finally { teardown(ctx); }
});

test('T017-5 master 插槽权威 + 冲突 master 赢（builtin 仅 hint 审计）+ JSONL 兼容 offset 去重', async () => {
  const ctx = setup();
  try {
    const msgs = [msg('user', '派活：T007（示例）')];
    const ref = refOf(msgs[0]);
    const calls = [];
    const g = {
      __DSH_MASTER_TASK_SOURCE__: {
        apiVersion: TASK_SOURCE_API_VERSION,
        ready: () => true,
        classify: (args) => {
          calls.push(args);
          return {
            decisions: [{ ref, kind: 'nontask', taskId: null, event: null, confidence: 100, ruleIds: ['T0:master-rule'] }],
          };
        },
      },
    };
    const r = await applyTaskClassification({
      sessionId: 'm3', ledger: ctx.ledger, cfg: smallConfig({ taskSource: 'master' }), globalObj: g, messages: msgs,
    });
    assert.equal(r.source, 'master');
    assert.equal(r.degraded, false);
    assert.equal(r.events.length, 0, 'master 说 nontask，则不触发 builtin 的 task_started');
    assert.equal(ctx.ledger.listTaskLinksBySession('m3').length, 0);
    assert.equal(ctx.ledger.messageByRef('m3', ref).taskId, null);
    const conflicts = ctx.ledger.events('m3', 100).filter((e) => e.type === 'task_source_conflict');
    assert.ok(conflicts.length >= 1, '冲突应记 task_source_conflict 审计');
    assert.equal(conflicts[0].payload.winner, 'master');
    const audit = ctx.ledger.events('m3', 100).find((e) => e.type === 'task_audit');
    assert.equal(audit.payload.source, 'master');
    assert.ok(audit.payload.hint && audit.payload.hint.ruleIds.includes('T1:control-dispatch'));

    // JSONL 兼容：task_closed 事件消费 + offset 去重
    const file = join(ctx.root, 'task-events.jsonl');
    writeFileSync(file, JSON.stringify({ event: 'task_closed', taskId: 'T800', ts: Date.now() }) + '\n');
    const cfg = smallConfig({ taskSource: 'auto', taskEventsFile: file });
    const r1 = await applyTaskClassification({ sessionId: 'm4', ledger: ctx.ledger, cfg, globalObj: {}, messages: [msg('user', '普通对话')] });
    assert.equal(r1.source, 'master');
    assert.ok(r1.events.some((e) => e.event === 'task_closed' && e.taskId === 'T800'));
    assert.equal(ctx.ledger.getTaskLink('m4', 'T800').state, 'closed');
    const r2 = await applyTaskClassification({ sessionId: 'm4', ledger: ctx.ledger, cfg, globalObj: {}, messages: [msg('user', '普通对话')] });
    assert.equal(r2.events.filter((e) => e.event === 'task_closed' && e.taskId === 'T800').length, 0, 'offset 去重：不重复处理同一行');
  } finally { teardown(ctx); }
});

test('T017-6 按 class key 切块不混装（task:<id> / nontask / unassigned 各自成块）', async () => {
  const ctx = setup();
  try {
    const noneMsgs = [msg('user', '派活：T010（示例）'), msg('assistant', 'T010 进展【就绪】'), msg('user', '今天天气不错，聊聊天')];
    await applyTaskClassification({
      sessionId: 'c1', ledger: ctx.ledger, cfg: smallConfig({ taskSource: 'builtin' }), globalObj: {}, messages: noneMsgs,
    });
    const rows = noneMsgs.map((m) => ctx.ledger.messageByRef('c1', refOf(m)));
    const kinds = rows.map((r) => `${r.taskId ?? '-'}/${r.attribution}`);
    assert.ok(kinds.some((k) => k.startsWith('T010/')));
    const blocks = await compressRangeByClass({
      sessionId: 'c1', refs: noneMsgs.map(refOf), originals: originalsOf(noneMsgs), summarizer,
      ledger: ctx.ledger, cfg: smallConfig({ taskSource: 'builtin', maxBlockTokens: 2000 }), trigger: 'test',
    });
    const keys = blocks.map((b) => b.classKey).sort();
    assert.ok(keys.includes('task:T010'));
    assert.ok(keys.includes('nontask'));
    assert.equal(new Set(keys).size, keys.length, '每类一块（小消息未超块上限）');
    for (const b of blocks) {
      const row = ctx.ledger.blockById('c1', b.blockId);
      assert.equal(row.classKey, b.classKey);
      const refRows = row.refs.map((r) => ctx.ledger.messageByRef('c1', r));
      assert.ok(refRows.every((r) => (b.classKey === 'task:T010' ? r.taskId === 'T010' : !r.taskId ? b.classKey === 'nontask' || b.classKey === 'unassigned' : false)));
    }
  } finally { teardown(ctx); }
});

test('T017-7 config 校验 / status 字段 / reclassify（命令+HTTP+pending）', async () => {
  const ctx = setup();
  try {
    const c1 = loadConfig({ taskSource: 'bogus' });
    assert.equal(c1.taskSource, 'auto');
    assert.ok(c1._warnings.some((w) => w.includes('taskSource')));
    assert.equal(loadConfig({ taskSource: 'master' }).taskSource, 'master');

    const msgs = [msg('user', '派活：T020（示例）')];
    await applyTaskClassification({
      sessionId: 'r1', ledger: ctx.ledger, cfg: smallConfig({ taskSource: 'builtin' }), globalObj: {}, messages: msgs,
    });
    assert.equal(ctx.ledger.getTaskLink('r1', 'T020').state, 'open');

    // pending reclassify：无 messages 时记待办，下次请求重算
    const pend = await reclassifyMessages({ sessionId: 'r1', messages: null, ledger: ctx.ledger, cfg: smallConfig({ taskSource: 'master' }), globalObj: {} });
    assert.equal(pend.pending, true);
    const r2 = await applyTaskClassification({
      sessionId: 'r1', ledger: ctx.ledger, cfg: smallConfig({ taskSource: 'master' }), globalObj: {}, messages: msgs,
    });
    assert.equal(r2.degraded, true);
    assert.equal(r2.appliedEvents, 0, '重分类后严格 master 不可用 → 不应用事件');

    // 命令与 HTTP
    const st = JSON.parse(handleCommand('/context status', { ledger: ctx.ledger, cfg: smallConfig({ taskSource: 'auto' }), dataRoot: ctx.dataRoot, sessionId: 'r1' }));
    assert.equal(st.version, '0.3.1');
    assert.ok(st.taskSource && st.taskSource.configured === 'auto');
    const blk = JSON.parse(handleCommand('/context blocks', { ledger: ctx.ledger, cfg: smallConfig(), dataRoot: ctx.dataRoot, sessionId: 'r1' }));
    assert.ok(Array.isArray(blk));
    const ts = JSON.parse(handleCommand('/context task-source', { ledger: ctx.ledger, cfg: smallConfig(), dataRoot: ctx.dataRoot }));
    assert.equal(ts.apiVersion, TASK_SOURCE_API_VERSION);
    const h = createHttpHandler({ ledger: ctx.ledger, cfg: smallConfig(), dataRoot: ctx.dataRoot });
    const resp = await h({ url: '/dsh-context-jz/reclassify', method: 'POST', body: { sessionId: 'r1' } });
    assert.equal(resp.status, 200);
    assert.equal(resp.body.pending, true);
    const s = computeStatus({ ledger: ctx.ledger, cfg: smallConfig(), dataRoot: ctx.dataRoot, sessionId: 'r1' });
    assert.equal(s.version, '0.3.1');
    assert.equal(s.sessions[0].taskSource.source, 'master');
    assert.equal(s.sessions[0].taskSource.degraded, true);
  } finally { teardown(ctx); }
});

test('T017-8 拦截器端到端：master 权威（派活文本被判 nontask 时不产生任务）+ 请求 200', async () => {
  const ctx = setup();
  try {
    const upstreamCalls = [];
    const upstream = async (url, init) => {
      upstreamCalls.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const g = { fetch: upstream };
    const messages = [msg('user', '派活：T777（示例）')];
    g.__DSH_MASTER_TASK_SOURCE__ = {
      apiVersion: TASK_SOURCE_API_VERSION,
      ready: () => true,
      classify: () => ({ decisions: [{ ref: refOf(messages[0]), kind: 'nontask', taskId: null, event: null, confidence: 100 }] }),
    };
    const cfg = smallConfig({ taskSource: 'master', dataRoot: ctx.dataRoot });
    const installed = installFetchChain({ ledger: ctx.ledger, cfg, dataRoot: ctx.dataRoot, globalObj: g, pristineFetch: upstream, summarizer, log: null });
    const resp = await g.fetch('https://upstream.invalid/v1/chat/completions', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-dsh-session-id': 'e2e-t017' },
      body: JSON.stringify({ model: 'm', messages }),
    });
    assert.equal(resp.status, 200);
    assert.equal(upstreamCalls.length, 1);
    assert.equal(ctx.ledger.listTaskLinksBySession('e2e-t017').length, 0);
    assert.ok(ctx.ledger.events('e2e-t017', 100).some((e) => e.type === 'task_source_conflict'));
    installed.uninstall();
  } finally { teardown(ctx); }
});
