// t026.test.mjs — T026 dsh-master 权威 taskSource 适配集成：真实 MasterTaskProvider + 临时 SQLite + context-jz 账本/压缩/混合隔离
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openLedger } from '../lib/ledger.js';
import { refOf } from '../lib/refs.js';
import { applyTaskClassification } from '../lib/tasksource.js';
import { compressRangeByClass } from '../lib/compress.js';
import { makeTmpRoot, removeTmpRoot, msg, smallConfig } from './helpers.mjs';
import { MasterTaskProvider } from '../../dsh-master/lib/master-task-provider.js';

const summarizer = async () => '摘要' + 'x'.repeat(10);
const originalsOf = (messages) => new Map(messages.map((m) => [refOf(m), m]));

function header(from, to, task, label, key, stamp = '2026-12-30 03:12') {
  const parts = ['dsh-master 消息', `来自 ${from}`, `发给 ${to}`];
  if (task) parts.push(task);
  if (label) parts.push(label);
  parts.push(stamp);
  return `[${parts.join(' · ')}]（消息键 ${key}）`;
}
const userMsg = (text) => msg('user', text);
const assistantReport = (args) => ({
  role: 'assistant', content: '',
  tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'master_report', arguments: JSON.stringify(args) } }],
});

function makeMasterDb(file, { sessions = [], tasks = [], events = [], messages = [] } = {}) {
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY, role TEXT, title TEXT, cwd TEXT, handbook TEXT, status TEXT);
    CREATE TABLE IF NOT EXISTS tasks(id TEXT PRIMARY KEY, kind TEXT, title TEXT, owner TEXT, state TEXT, gate TEXT, meta TEXT, created_at TEXT, updated_at TEXT);
    CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT, task TEXT, session TEXT, type TEXT, data TEXT);
    CREATE TABLE IF NOT EXISTS messages(seq INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT, at_ms INTEGER, key TEXT UNIQUE, from_id TEXT, to_id TEXT, task TEXT, mode TEXT, text TEXT);
  `);
  for (const s of sessions) db.prepare('INSERT INTO sessions(id,role,title,cwd,handbook,status) VALUES (?,?,?,?,?,?)').run(s.id, s.role || 'exec', s.title || s.id, s.cwd || '', null, s.status || 'active');
  for (const t of tasks) db.prepare('INSERT INTO tasks(id,kind,title,owner,state,gate,meta,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)').run(
    t.id, t.kind || 'heavy', t.title || t.id, t.owner, t.state || '进行中', t.gate ?? null, JSON.stringify(t.meta || {}), t.created_at || '2026-12-30T03:00:00+08:00', t.updated_at || '2026-12-30T03:00:00+08:00');
  for (const e of events) db.prepare('INSERT INTO events(at,task,session,type,data) VALUES (?,?,?,?,?)').run(
    e.at || '2026-12-30T03:00:00+08:00', e.task ?? null, e.session ?? null, e.type, JSON.stringify(e.data || {}));
  for (const m of messages) db.prepare('INSERT INTO messages(at,at_ms,key,from_id,to_id,task,mode,text) VALUES (?,?,?,?,?,?,?,?)').run(
    m.at || '2026-12-30T03:00:00+08:00', m.at_ms || 1767000000000, m.key, m.from_id || 'master', m.to_id || 'm1', m.task ?? null, m.mode || 'followup', m.text);
  db.close();
}

function setup(prefix = 'ctxpack-t026-') {
  const root = makeTmpRoot(prefix);
  const dataRoot = join(root, 'data');
  const ledger = openLedger(dataRoot);
  return { root, dataRoot, ledger };
}
function teardown({ root, ledger }) {
  try { ledger.close(); } catch { /* ignore */ }
  removeTmpRoot(root);
}

test('T026-1 权威消息生命周期：派活/打回/验收完成 → 5 类事件落地 + 任务块归属', async () => {
  const ctx = setup();
  try {
    const dbFile = join(ctx.root, 'master.db');
    const dText = `${header('master', 'm1', 'T100', '派活', 'dispatch:T100:G1:k1')}\n派活：T100（重任务 · 闸门 G1）示例任务\n到闸门用 master_report(state=就绪) 回报并停下等验收。`;
    const rText = `${header('master', 'm1', 'T100', '验收', 'review:T100:G1:打回:k2')}\n验收：T100 闸门 G1 打回\n\n问题说明\n\n按上面逐条改，改完再用 master_report(state=就绪) 回报。`;
    const cText = `${header('master', 'm1', 'T100', '验收', 'review:T100:G1:通过:k3')}\n验收：T100 闸门 G1 通过（任务完成）\n\n验收通过\n\n任务到此结束。`;
    makeMasterDb(dbFile, {
      sessions: [{ id: 'm1' }],
      tasks: [{ id: 'T100', kind: 'heavy', owner: 'm1', state: '进行中' }],
      messages: [
        { key: 'dispatch:T100:G1:k1', task: 'T100', text: dText },
        { key: 'review:T100:G1:打回:k2', task: 'T100', text: rText },
        { key: 'review:T100:G1:通过:k3', task: 'T100', text: cText },
      ],
    });
    const g = {};
    const provider = new MasterTaskProvider({ dbFiles: [dbFile], globalObj: g });
    provider.install(g);
    const cfg = smallConfig({ taskSource: 'master' });
    const dMsg = userMsg(dText); const rMsg = userMsg(rText); const cMsg = userMsg(cText);

    // canonical ref 一致性：provider 与 context-jz 必须算出同一 ref
    assert.equal(provider.refOf(dMsg), refOf(dMsg));

    const r1 = await applyTaskClassification({ sessionId: 'm1', ledger: ctx.ledger, cfg, globalObj: g, messages: [dMsg] });
    assert.equal(r1.source, 'master');
    assert.equal(r1.degraded, false);
    assert.deepEqual(r1.events.map((e) => `${e.event}:${e.taskId}:${e.attribution}`), ['task_started:T100:master-message']);
    assert.equal(ctx.ledger.getTaskLink('m1', 'T100').state, 'open');
    const row1 = ctx.ledger.messageByRef('m1', refOf(dMsg));
    assert.equal(row1.taskId, 'T100');
    assert.equal(row1.attribution, 'master-message');

    // 压缩按 task:T100 成块
    const blocks = await compressRangeByClass({
      sessionId: 'm1', refs: [refOf(dMsg)], originals: originalsOf([dMsg]), summarizer, ledger: ctx.ledger, cfg, trigger: 'test',
    });
    assert.equal(blocks.length, 1);
    assert.equal(blocks[0].classKey, 'task:T100');
    assert.equal(blocks[0].kind, 'task');

    const r2 = await applyTaskClassification({ sessionId: 'm1', ledger: ctx.ledger, cfg, globalObj: g, messages: [dMsg, rMsg] });
    assert.deepEqual(r2.events.map((e) => `${e.event}:${e.taskId}`), ['task_reopened:T100']);
    assert.equal(ctx.ledger.getTaskLink('m1', 'T100').state, 'reopened');

    const r3 = await applyTaskClassification({ sessionId: 'm1', ledger: ctx.ledger, cfg, globalObj: g, messages: [dMsg, rMsg, cMsg] });
    assert.deepEqual(r3.events.map((e) => `${e.event}:${e.taskId}`), ['task_closed:T100']);
    assert.equal(ctx.ledger.getTaskLink('m1', 'T100').state, 'closed');
    provider.close();
  } finally { teardown(ctx); }
});

test('T026-2 master_report 工具调用 + 轻任务关闭 + 权威 events 表 + 跨会话隔离', async () => {
  const ctx = setup();
  try {
    const dbFile = join(ctx.root, 'master.db');
    makeMasterDb(dbFile, {
      sessions: [{ id: 'm2' }, { id: 'm4' }],
      tasks: [
        { id: 'T200', kind: 'heavy', owner: 'm2', state: '进行中' },
        { id: 'T201', kind: 'light', owner: 'm2', state: '完成' },
        { id: 'T400', kind: 'heavy', owner: 'm4', state: '进行中' },
      ],
      events: [
        { task: 'T400', session: 'm4', type: 'task/user-cancel', data: { by: 'user' } },
      ],
    });
    const g = {};
    const provider = new MasterTaskProvider({ dbFiles: [dbFile], globalObj: g });
    provider.install(g);
    const cfg = smallConfig({ taskSource: 'master' });

    const reportMsg = assistantReport({ task: 'T200', state: '进展', action: '继续' });
    assert.equal(provider.refOf(reportMsg), refOf(reportMsg));
    const r1 = await applyTaskClassification({ sessionId: 'm2', ledger: ctx.ledger, cfg, globalObj: g, messages: [userMsg('继续做'), reportMsg] });
    const evs = r1.events.map((e) => `${e.event}:${e.taskId}:${e.attribution}`);
    assert.ok(evs.includes('task_report:T200:master-report-tool'));
    assert.equal(ctx.ledger.messageByRef('m2', refOf(reportMsg)).taskId, 'T200');

    const lightMsg = assistantReport({ task: 'T201', state: '完成', action: 'done' });
    const r2 = await applyTaskClassification({ sessionId: 'm2', ledger: ctx.ledger, cfg, globalObj: g, messages: [lightMsg] });
    assert.ok(r2.events.some((e) => e.event === 'task_closed' && e.taskId === 'T201'));

    // 另一会话 m4：DB 权威事件 task/user-cancel → task_cancelled，只有 m4 活跃任务 T400
    const r4 = await applyTaskClassification({ sessionId: 'm4', ledger: ctx.ledger, cfg, globalObj: g, messages: [userMsg('先这样')] });
    assert.ok(r4.events.some((e) => e.event === 'task_cancelled' && e.taskId === 'T400' && e.attribution === 'master-event'));
    assert.equal(ctx.ledger.getTaskLink('m4', 'T400').state, 'cancelled');
    const m4row = ctx.ledger.messageByRef('m4', refOf(userMsg('先这样')));
    assert.equal(m4row.taskId, 'T400');
    assert.equal(m4row.attribution, 'master-session');
    provider.close();
  } finally { teardown(ctx); }
});

test('T026-3 混合隔离与守卫：task:<id> 与 nontask 各自成块、守卫消息不算任务', async () => {
  const ctx = setup();
  try {
    const dbFile = join(ctx.root, 'master.db');
    const dText = `${header('master', 'm3', 'T300', '派活', 'dispatch:T300:G1:k1')}\n派活：T300（示例）\n开始。`;
    makeMasterDb(dbFile, {
      sessions: [{ id: 'm3' }],
      tasks: [{ id: 'T300', kind: 'heavy', owner: 'm3', state: '进行中' }],
      messages: [{ key: 'dispatch:T300:G1:k1', task: 'T300', text: dText }],
    });
    const g = {};
    const provider = new MasterTaskProvider({ dbFiles: [dbFile], globalObj: g });
    provider.install(g);
    const cfg = smallConfig({ taskSource: 'master', maxBlockTokens: 2000 });
    const msgs = [
      userMsg(dText),
      userMsg('继续处理剩下的细节'),
      userMsg('[dsh-master 前情提醒（自动推送）] 旧的派活：T999 记忆，不算任务'),
      userMsg('[memsearch] Recall available'),
      assistantReport({ task: 'T300', state: '进展' }),
    ];
    const r = await applyTaskClassification({ sessionId: 'm3', ledger: ctx.ledger, cfg, globalObj: g, messages: msgs });
    const rows = msgs.map((m) => ctx.ledger.messageByRef('m3', refOf(m)));
    assert.deepEqual(rows.map((x) => `${x.taskId ?? '-'}/${x.attribution}`), [
      'T300/master-message', 'T300/master-session', '-/nontask', '-/nontask', 'T300/master-report-tool',
    ]);
    assert.ok(r.events.some((e) => e.event === 'task_started' && e.taskId === 'T300'));
    assert.ok(!r.events.some((e) => e.taskId === 'T999'));
    const blocks = await compressRangeByClass({
      sessionId: 'm3', refs: msgs.map(refOf), originals: originalsOf(msgs), summarizer, ledger: ctx.ledger, cfg, trigger: 'test',
    });
    const keys = blocks.map((b) => b.classKey).sort();
    assert.deepEqual(keys, ['nontask', 'task:T300']);
    for (const b of blocks) {
      const row = ctx.ledger.blockById('m3', b.blockId);
      const refRows = row.refs.map((x) => ctx.ledger.messageByRef('m3', x));
      assert.ok(refRows.every((x) => (b.classKey === 'task:T300' ? x.taskId === 'T300' : !x.taskId)));
    }
    provider.close();
  } finally { teardown(ctx); }
});

test('T026-4 冲突 master 赢（builtin 仅 hint 审计）；master 缺席严格 fail-closed / auto 降级', async () => {
  const ctx = setup();
  try {
    const dbFile = join(ctx.root, 'master.db');
    const dText = `${header('master', 'm5', 'T500', '派活', 'dispatch:T500:G1:k9')}\n派活：T500（示例）\n开始。`;
    makeMasterDb(dbFile, {
      sessions: [{ id: 'm5' }],
      tasks: [{ id: 'T500', kind: 'heavy', owner: 'm5', state: '进行中' }],
      // 权威 messages 行 task 为空 → master 判 nontask；builtin 会按控制位判 task_started
      messages: [{ key: 'dispatch:T500:G1:k9', task: null, text: dText }],
    });
    const g = {};
    const provider = new MasterTaskProvider({ dbFiles: [dbFile], globalObj: g });
    provider.install(g);
    const r = await applyTaskClassification({ sessionId: 'm5', ledger: ctx.ledger, cfg: smallConfig({ taskSource: 'master' }), globalObj: g, messages: [userMsg(dText)] });
    assert.equal(r.source, 'master'); assert.equal(r.events.length, 0);
    assert.equal(ctx.ledger.listTaskLinksBySession('m5').length, 0);
    assert.equal(ctx.ledger.messageByRef('m5', refOf(userMsg(dText))).taskId, null);
    const conflicts = ctx.ledger.events('m5', 100).filter((e) => e.type === 'task_source_conflict');
    assert.ok(conflicts.length >= 1 && conflicts[0].payload.winner === 'master');
    provider.close();

    // 无 master：严格 master fail-closed
    const strict = await applyTaskClassification({
      sessionId: 'm6', ledger: ctx.ledger, cfg: smallConfig({ taskSource: 'master' }), globalObj: {},
      messages: [userMsg('派活：T600（示例）')],
    });
    assert.equal(strict.source, 'master'); assert.equal(strict.degraded, true); assert.equal(strict.events.length, 0);
    assert.equal(ctx.ledger.listTaskLinksBySession('m6').length, 0);
    // auto 降级 builtin
    const auto = await applyTaskClassification({
      sessionId: 'm7', ledger: ctx.ledger, cfg: smallConfig({ taskSource: 'auto' }), globalObj: {},
      messages: [userMsg('派活：T700（示例）')],
    });
    assert.equal(auto.source, 'builtin'); assert.equal(auto.fallback, 'builtin');
    assert.equal(ctx.ledger.getTaskLink('m7', 'T700').state, 'open');
  } finally { teardown(ctx); }
});

test('T026-5 JSONL 双路径：provider syncEventsToFile → context-jz 按 offset 去重消费', async () => {
  const ctx = setup();
  try {
    const dbFile = join(ctx.root, 'master.db');
    const eventsFile = join(ctx.root, 'task-events.jsonl');
    makeMasterDb(dbFile, {
      sessions: [{ id: 'm8' }],
      tasks: [{ id: 'T800', kind: 'heavy', owner: 'm8', state: '取消' }],
      events: [
        { task: 'T800', session: 'm8', type: 'task/dispatched', data: {} },
        { task: 'T800', session: 'm8', type: 'task/user-cancel', data: { by: 'user' } },
      ],
    });
    const p = new MasterTaskProvider({ dbFiles: [dbFile], eventsFile, globalObj: {} });
    const synced = p.syncEventsToFile();
    assert.equal(synced.written, 2);
    const cfg = smallConfig({ taskSource: 'auto', taskEventsFile: eventsFile });
    const r1 = await applyTaskClassification({ sessionId: 'm8', ledger: ctx.ledger, cfg, globalObj: {}, messages: [userMsg('普通对话')] });
    assert.equal(r1.source, 'master'); assert.equal(r1.mode, 'jsonl');
    assert.ok(r1.events.some((e) => e.event === 'task_cancelled' && e.taskId === 'T800' && e.attribution === 'master-jsonl'));
    assert.equal(ctx.ledger.getTaskLink('m8', 'T800').state, 'cancelled');
    const r2 = await applyTaskClassification({ sessionId: 'm8', ledger: ctx.ledger, cfg, globalObj: {}, messages: [userMsg('普通对话')] });
    assert.equal(r2.events.filter((e) => e.taskId === 'T800').length, 0, 'offset 去重');
    p.close();
  } finally { teardown(ctx); }
});
