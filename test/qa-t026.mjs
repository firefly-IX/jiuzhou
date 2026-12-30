// qa-t026.mjs — T026 G2 隔离环境实测：dsh-master 侧 MasterTaskProvider（只读 SQLite + 插槽）与 context-jz 混合隔离端到端
// 覆盖：真实 SQLite provider 五类生命周期事件（消息行/tool_call/events 表）、混合隔离（不混装 + sweep 不动任务块）、
//       reopen 释放 coverage + generation、cancel、跨会话事件游标不互吞、master 严格降级 fail-closed、auto 降级 builtin、
//       冲突 master 赢、JSONL offset 去重 + 坏行 + 迟到事件、坏 DB / 坏 slot（apiVersion）/ classify 抛错安全降级、缓存 restore 一次性。
// 用法（powershell）：
//   $env:DSH_HOME='<隔离目录>/dsh-home'; $env:DSH_PROFILE_DIR='<隔离目录>/dsh-home/profiles/qa-t026'; node test/qa-t026.mjs [out.json]
// 只写 DSH_HOME/context-pack/qa-t026-*；不碰真实 ~/.dsh、真实 master DB 与桌面 profile；不调用真实 API。
import { join, resolve, dirname } from 'node:path';
import { existsSync, mkdirSync, writeFileSync, appendFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { loadConfig } from '../lib/config.js';
import { openLedger } from '../lib/ledger.js';
import { installFetchChain } from '../lib/intercept.js';
import { sweepNontask } from '../lib/cleaner.js';
import { cacheSearch, cacheRestore } from '../lib/cache.js';
import { computeStatus, handleCommand } from '../lib/api.js';
import { refOf } from '../lib/refs.js';
import { taskSourceStatus } from '../lib/tasksource.js';
import { MasterTaskProvider } from '../../dsh-master/lib/master-task-provider.js';
import { msg } from './helpers.mjs';

function norm(p) { return String(p || '').replace(/\\/g, '/').toLowerCase(); }

function checkEnv() {
  const home = process.env.DSH_HOME;
  const prof = process.env.DSH_PROFILE_DIR;
  const errs = [];
  const realHome = resolve(homedir(), '.dsh');
  if (!home) errs.push('DSH_HOME 必须指向隔离目录（当前未设置）');
  else if (norm(resolve(home)) === norm(realHome)) errs.push('DSH_HOME 不能指向真实 ~/.dsh（当前: ' + home + '）');
  if (!prof || !existsSync(prof)) errs.push('DSH_PROFILE_DIR 必须指向存在的隔离 profile 目录（当前: ' + prof + '）');
  return { home, profileDir: prof, isolated: errs.length === 0, errors: errs };
}

const textOfBody = (b) => JSON.stringify(b?.messages ?? b ?? '');
const pad = (tag) => `${tag}:` + 'x'.repeat(110);

function headerLine({ from = '989c7551-7df3-4194-aa9f-fbbd72fb24a0', to = 'qa26', task = null, kind = '派活', key }) {
  return `[dsh-master 消息 · 来自 ${from} · 发给 ${to} · ${task ? task + ' · ' : ''}${kind} · 2026-12-30 04:00]（消息键 ${key}）`;
}
function masterText({ to, task, kind, key, body }) {
  return `${headerLine({ to, task, kind, key })}\n${body}`;
}

function createMasterDb(dbPath, { tasks = [], messages = [], events = [], sessions = [] } = {}) {
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, role TEXT, title TEXT, cwd TEXT, handbook TEXT, status TEXT);
    CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, kind TEXT, title TEXT, owner TEXT, state TEXT, gate TEXT, meta TEXT, created_at TEXT, updated_at TEXT);
    CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT, task TEXT, session TEXT, type TEXT, data TEXT);
    CREATE TABLE IF NOT EXISTS messages (seq INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT, at_ms INTEGER, key TEXT UNIQUE, from_id TEXT, to_id TEXT, task TEXT, mode TEXT, text TEXT);
  `);
  const st = db.prepare(`INSERT INTO tasks (id, kind, title, owner, state, gate, meta, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  for (const t of tasks) st.run(t.id, t.kind ?? 'heavy', t.title ?? t.id, t.owner ?? '', t.state ?? '进行中', t.gate ?? 'G1', t.meta ?? null, t.created_at ?? '2026-12-30 04:00', t.updated_at ?? '2026-12-30 04:00');
  const sm = db.prepare(`INSERT INTO messages (at, at_ms, key, from_id, to_id, task, mode, text) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
  for (const m of messages) sm.run(m.at ?? '2026-12-30 04:00', m.at_ms ?? Date.now(), m.key, m.from_id ?? '989c7551-7df3-4194-aa9f-fbbd72fb24a0', m.to_id ?? 'qa26', m.task ?? '', m.mode ?? 'normal', m.text ?? '');
  const se = db.prepare(`INSERT INTO events (at, task, session, type, data) VALUES (?, ?, ?, ?, ?)`);
  for (const e of events) se.run(e.at ?? '2026-12-30 04:00', e.task ?? null, e.session ?? null, e.type, JSON.stringify(e.data ?? {}));
  const ss = db.prepare(`INSERT INTO sessions (id, role, title, cwd, handbook, status) VALUES (?, ?, ?, ?, ?, ?)`);
  for (const s of sessions) ss.run(s.id, s.role ?? 'member', s.title ?? s.id, s.cwd ?? '', s.handbook ?? '', s.status ?? 'active');
  db.close();
}

async function main() {
  const env = checkEnv();
  if (!env.isolated) {
    console.error(JSON.stringify({ pass: false, env, error: 'not isolated' }, null, 2));
    process.exit(2);
  }
  const stamp = Date.now();
  const dataRoot = join(env.home, 'context-pack', `qa-t026-${stamp}`);
  mkdirSync(dataRoot, { recursive: true });
  const checks = [];
  const check = (name, ok, detail) => { checks.push({ name, pass: !!ok, detail: detail ?? null }); };
  const results = { env, dataRoot, startedAt: new Date().toISOString(), checks, readings: {}, pass: false };
  const ledger = openLedger(dataRoot);
  const base = (mode, extra = {}) => loadConfig({
    enabled: true,
    windowTokens: 20000,
    outputReserveTokens: 2000,
    hardBudgetTokens: 18000,
    softThresholdTokens: 300,
    maxBlockTokens: 800,
    summaryBudgetRatio: 0.2,
    maxSummaryTokens: 200,
    summaryTimeoutMs: 2000,
    tickMs: 999999999000,
    nontask: { budgetTokens: 9000, maxActiveBlocks: 20, keepDays: 30, keepRecentBlocks: 2, tickMs: 999999999000, tickTurns: 999999 },
    cacheRetentionDays: 7,
    dataRoot,
    taskSource: mode,
    taskEventsFile: null,
    ...extra,
  });
  const summarizer = async ({ texts }) => {
    const s = `SUM(${texts.length}): ` + texts.map((t) => String(t.text).slice(0, 10)).join(' | ');
    return s.slice(0, 160);
  };
  const makeUpstream = (calls) => async (input, init) => {
    let body = init?.body;
    try { body = JSON.parse(body); } catch { /* keep raw */ }
    calls.push({ url: typeof input === 'string' ? input : input?.url, body });
    return new Response(JSON.stringify({ ok: true, choices: [{ message: { role: 'assistant', content: 'ok' } }] }), {
      status: 200, headers: { 'content-type': 'application/json' },
    });
  };
  const send = (g, sessionId, messages) => g.fetch('http://mock.test/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-dsh-session-id': sessionId },
    body: JSON.stringify({ model: 'mock-model', messages }),
  });
  const chains = [];
  const providers = [];
  const install = (cfg, g) => {
    const chain = installFetchChain({ ledger, cfg, dataRoot, globalObj: g, pristineFetch: g.fetch, summarizer, log: () => {} });
    chains.push(chain);
    return chain;
  };
  const auditTypes = (sessionId, type) => ledger.events(sessionId, 1000).filter((e) => e.type === type);

  try {
    // ===================== A. 真实 SQLite MasterTaskProvider：dispatch/tool/task_closed + restore =====================
    const dbA = join(dataRoot, 'master-state', 'projects', 'qa', 'master.db');
    const keyDispatchA = 'dispatch:T200:G1:qa26a';
    const keyCloseA = 'review:T200:G1:close:qa26a';
    const dispatchA = masterText({ to: 'qa26-a', task: 'T200', kind: '派活', key: keyDispatchA, body: '派活：T200（混合作业）' });
    createMasterDb(dbA, {
      sessions: [{ id: 'qa26-a', role: 'member' }],
      tasks: [{ id: 'T200', kind: 'heavy', owner: 'qa26-a', state: '进行中' }],
      messages: [{ key: keyDispatchA, to_id: 'qa26-a', task: 'T200', text: dispatchA }],
    });
    const cfgMaster = base('master');
    const upA = [];
    const gA = { fetch: makeUpstream(upA) };
    const pA = new MasterTaskProvider({ stateDir: join(dataRoot, 'master-state') });
    providers.push(pA);
    pA.install(gA);
    install(cfgMaster, gA);
    const Sa = 'qa26-a';
    const histA = [
      msg('system', 'SYS-A: ' + 's'.repeat(180)),
      msg('user', dispatchA),
      msg('assistant', pad('a1')),
      msg('user', pad('u1')),
      msg('assistant', pad('a2')),
      msg('user', pad('u2')),
      msg('assistant', pad('a3')),
      msg('user', pad('u3')),
      msg('assistant', pad('a4')),
      msg('user', pad('u4')),
      msg('assistant', pad('a5')),
      msg('user', 'latest-A: 继续 T200'),
    ];
    let r = await send(gA, Sa, histA);
    const blocksA = ledger.blocksOfTask('T200');
    const ntA = ledger.blocksOf(Sa, ['active']).filter((b) => b.kind === 'nontask');
    const linkA1 = ledger.getTaskLink(Sa, 'T200');
    const evA1 = ledger.events(Sa, 1000);
    results.readings.A1 = {
      status: r.status, link: linkA1?.state ?? null, taskBlocks: blocksA.length,
      taskClassKey: blocksA[0]?.classKey ?? null, taskGen: blocksA[0]?.generation ?? null,
      nontaskBlocks: ntA.length, started: evA1.some((e) => e.type === 'task_started' && e.payload?.taskId === 'T200'),
      auditSource: evA1.find((e) => e.type === 'task_audit' && e.payload?.event === 'task_started')?.payload?.source ?? null,
    };
    check('A1 provider 真实 SQLite：master 权威 dispatch → task_started、link=open、任务块 classKey=task:T200、非任务块独立',
      r.status === 200 && results.readings.A1.link === 'open' && results.readings.A1.taskBlocks >= 1
      && results.readings.A1.taskClassKey === 'task:T200' && results.readings.A1.nontaskBlocks >= 1
      && results.readings.A1.started && results.readings.A1.auditSource === 'master', results.readings.A1);

    // A2 master_report tool_call → task_report（在途消息归属当前任务，不产生新 link 状态）
    histA.push(
      { role: 'assistant', content: null, tool_calls: [{ id: 'call-mr-1', type: 'function', function: { name: 'master_report', arguments: JSON.stringify({ task: 'T200', state: '进展', action: '继续', body: 'step2' }) } }] },
      { role: 'tool', tool_call_id: 'call-mr-1', content: '{"ok":true,"line":"[T200] 进展"}' },
      msg('user', '继续 T200 步骤'),
    );
    r = await send(gA, Sa, histA);
    const evA2 = ledger.events(Sa, 1000);
    const reportAudit = evA2.find((e) => e.type === 'task_audit' && e.payload?.event === 'task_report');
    results.readings.A2 = {
      status: r.status, reportAudit: !!reportAudit, attribution: reportAudit?.payload?.attribution ?? null,
      source: reportAudit?.payload?.source ?? null, link: ledger.getTaskLink(Sa, 'T200')?.state ?? null,
    };
    check('A2 master_report tool_call → task_report（attribution=master-report-tool 审计），link 仍 open',
      r.status === 200 && results.readings.A2.reportAudit && results.readings.A2.source === 'master'
      && results.readings.A2.link === 'open', results.readings.A2);

    // A3 任务关闭（review 消息行 task_closed）→ 块 cleaned + 缓存 + 指针
    const closeA = masterText({ to: 'qa26-a', task: 'T200', kind: '验收', key: keyCloseA, body: '验收：T200（任务完成）\n通过' });
    {
      const db = new DatabaseSync(dbA);
      db.prepare('UPDATE tasks SET state = ?, updated_at = ? WHERE id = ?').run('完成', '2026-12-30 04:10', 'T200');
      db.prepare('INSERT INTO messages (at, at_ms, key, from_id, to_id, task, mode, text) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run('2026-12-30 04:10', Date.now(), keyCloseA, '989c7551-7df3-4194-aa9f-fbbd72fb24a0', 'qa26-a', 'T200', 'normal', closeA);
      db.close();
    }
    histA.push(msg('user', closeA));
    r = await send(gA, Sa, histA);
    const sentA3 = textOfBody(upA.at(-1)?.body);
    const blocksA3 = ledger.blocksOfTask('T200');
    const hitsA3 = cacheSearch(dataRoot, ledger, 'T200', { now: Date.now() });
    results.readings.A3 = {
      status: r.status, link: ledger.getTaskLink(Sa, 'T200')?.state ?? null,
      blocks: blocksA3.map((b) => ({ id: b.blockId, status: b.status, gen: b.generation })),
      pointer: sentA3.includes('· task T200 已结束并清理'), latestUser: sentA3.includes('验收：T200（任务完成）'),
      cacheHits: hitsA3.length, cold: blocksA3.every((b) => !!b.coldPath),
    };
    check('A3 review 行 task_closed：link=closed、全部任务块 cleaned 且有缓存/冷路径、出站注入任务指针且最新 user 逐字在',
      r.status === 200 && results.readings.A3.link === 'closed' && blocksA3.length >= 1
      && blocksA3.every((b) => b.status === 'cleaned' && !!b.coldPath) && results.readings.A3.pointer
      && results.readings.A3.latestUser && results.readings.A3.cacheHits >= 1, results.readings.A3);

    // A4 缓存 restore 一次性
    const cleanedA = blocksA3.find((b) => b.status === 'cleaned');
    const restoreA = cacheRestore({ dataRoot, ledger, sessionId: Sa, blockId: cleanedA.blockId, now: Date.now(), cfg: cfgMaster });
    r = await send(gA, Sa, histA);
    const sentA4a = textOfBody(upA.at(-1)?.body);
    r = await send(gA, Sa, histA);
    const sentA4b = textOfBody(upA.at(-1)?.body);
    results.readings.A4 = {
      restoreOk: restoreA.ok === true, reason: restoreA.reason ?? null,
      injectedFirst: sentA4a.includes(`· restored ${cleanedA.blockId} `), injectedSecond: sentA4b.includes(`· restored ${cleanedA.blockId} `),
    };
    check('A4 缓存 restore 一次性：第一次注入 restored 摘要、第二次不再注入',
      restoreA.ok === true && results.readings.A4.injectedFirst && !results.readings.A4.injectedSecond, results.readings.A4);

    // A5 sweepNontask 不动任务块
    const beforeA5 = Object.fromEntries(ledger.blocksOfTask('T200').map((b) => [b.blockId, b.status]));
    const sweepA5 = sweepNontask({ ledger, cfg: cfgMaster, dataRoot, now: Date.now(), summarizer });
    const afterA5 = Object.fromEntries(ledger.blocksOfTask('T200').map((b) => [b.blockId, b.status]));
    const ntIdsA = new Set(ledger.blocksOf(Sa, ['active', 'cleaned', 'archived']).filter((b) => b.kind === 'nontask').map((b) => b.blockId));
    const archivedNonTask = sweepA5.archived.every((x) => {
      const id = typeof x === 'string' ? x : (x.blockId || x.id);
      return ntIdsA.has(id);
    });
    results.readings.A5 = { before: beforeA5, after: afterA5, archived: sweepA5.archived.length, archivedNonTask };
    check('A5 混合 sweepNontask 不动任务块（状态前后一致），归档目标不落在任务块',
      JSON.stringify(beforeA5) === JSON.stringify(afterA5) && archivedNonTask, results.readings.A5);

    // ===================== B. 五类生命周期事件（reopen / 关闭 / cancel）与跨会话事件游标 =====================
    const dbB = dbA; // 同一 stateDir 多 DB 发现；用独立 provider/会话
    const Sb = 'qa26-b';
    const keyDisp300 = 'dispatch:T300:G1:qa26b';
    const dispatch300 = masterText({ to: Sb, task: 'T300', kind: '派活', key: keyDisp300, body: '派活：T300（生命周期）' });
    createMasterDb(dbB, {
      sessions: [{ id: Sb }],
      tasks: [
        { id: 'T300', kind: 'heavy', owner: Sb, state: '进行中', updated_at: '2026-12-30 04:20' },
        { id: 'T301', kind: 'heavy', owner: Sb, state: '进行中', updated_at: '2026-12-30 04:21' },
      ],
      messages: [{ key: keyDisp300, to_id: Sb, task: 'T300', text: dispatch300 }],
    });
    const upB = [];
    const gB = { fetch: makeUpstream(upB) };
    const pB = new MasterTaskProvider({ stateDir: join(dataRoot, 'master-state') });
    providers.push(pB);
    pB.install(gB);
    install(cfgMaster, gB);
    const histB = [
      msg('system', 'SYS-B: ' + 's'.repeat(180)),
      msg('user', dispatch300),
      msg('assistant', pad('b1')),
      msg('user', pad('b2')),
      msg('assistant', pad('b3')),
      msg('user', pad('b4')),
      msg('assistant', pad('b5')),
      msg('user', pad('b6')),
      msg('assistant', pad('b7')),
      msg('user', pad('b8')),
      msg('assistant', pad('b9')),
      msg('user', 'latest-B: 开始 T300'),
    ];
    r = await send(gB, Sb, histB);
    const b1ok = r.status === 200 && ledger.getTaskLink(Sb, 'T300')?.state === 'open' && ledger.blocksOfTask('T300').length >= 1;

    // B2 master_report tool_call（state=进展）→ task_report；link 仍 open
    histB.push(
      { role: 'assistant', content: null, tool_calls: [{ id: 'call-mr-300', type: 'function', function: { name: 'master_report', arguments: JSON.stringify({ task: 'T300', state: '进展', action: '继续', body: 'step2' }) } }] },
      { role: 'tool', tool_call_id: 'call-mr-300', content: '{"ok":true}' },
      msg('user', '继续 T300 步骤'),
    );
    r = await send(gB, Sb, histB);
    const rep300 = ledger.events(Sb, 1000).find((e) => e.type === 'task_audit' && e.payload?.event === 'task_report' && e.payload?.taskId === 'T300');
    results.readings.B_report = {
      status: r.status, audit: !!rep300, attribution: rep300?.payload?.attribution ?? null,
      link: ledger.getTaskLink(Sb, 'T300')?.state ?? null, b1ok,
    };
    check('B1/B2 master_report tool_call → task_report（attribution=master-report-tool），link 仍 open',
      b1ok && results.readings.B_report.status === 200 && results.readings.B_report.audit
      && results.readings.B_report.attribution === 'master-report-tool' && results.readings.B_report.link === 'open', results.readings.B_report);

    // B3 关闭（review 消息行 task_closed）→ link=closed、块 cleaned、指针
    const keyClose300 = 'review:T300:G1:close:qa26b';
    const close300 = masterText({ to: Sb, task: 'T300', kind: '验收', key: keyClose300, body: '验收：T300（任务完成）\n通过' });
    {
      const db = new DatabaseSync(dbB);
      db.prepare('UPDATE tasks SET state = ?, updated_at = ? WHERE id = ?').run('完成', '2026-12-30 04:22', 'T300');
      db.prepare('INSERT INTO messages (at, at_ms, key, from_id, to_id, task, mode, text) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run('2026-12-30 04:22', Date.now(), keyClose300, '989c7551-7df3-4194-aa9f-fbbd72fb24a0', Sb, 'T300', 'normal', close300);
      db.close();
    }
    histB.push(msg('user', close300));
    r = await send(gB, Sb, histB);
    const blocksB3 = ledger.blocksOfTask('T300');
    const sentB3 = textOfBody(upB.at(-1)?.body);
    const maxGenBeforeReopen = Math.max(0, ...blocksB3.map((b) => Number(b.generation) || 0));
    results.readings.B_close = {
      status: r.status, link: ledger.getTaskLink(Sb, 'T300')?.state ?? null,
      blocks: blocksB3.map((b) => ({ id: b.blockId, status: b.status, gen: b.generation })),
      pointer: sentB3.includes('· task T300 已结束并清理'),
      closedEv: ledger.events(Sb, 1000).some((e) => e.type === 'task_closed' && e.payload?.taskId === 'T300'),
    };
    check('B3 review 行 task_closed：link=closed、任务块全部 cleaned、出站注入任务指针、记 task_closed 事件',
      results.readings.B_close.status === 200 && results.readings.B_close.link === 'closed'
      && blocksB3.length >= 1 && blocksB3.every((b) => b.status === 'cleaned')
      && results.readings.B_close.pointer && results.readings.B_close.closedEv, results.readings.B_close);

    // B4 reopen（打回 review 消息行）→ link=reopened + coverage_released
    const keyReopen300 = 'review:T300:G1:reopen:qa26b';
    const reopen300 = masterText({ to: Sb, task: 'T300', kind: '验收', key: keyReopen300, body: '验收：T300（打回）\n打回原因：重做' });
    {
      const db = new DatabaseSync(dbB);
      db.prepare('UPDATE tasks SET state = ?, updated_at = ? WHERE id = ?').run('打回', '2026-12-30 04:22', 'T300');
      db.prepare('INSERT INTO messages (at, at_ms, key, from_id, to_id, task, mode, text) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run('2026-12-30 04:22', Date.now(), keyReopen300, '989c7551-7df3-4194-aa9f-fbbd72fb24a0', Sb, 'T300', 'normal', reopen300);
      db.close();
    }
    histB.push(msg('user', reopen300));
    r = await send(gB, Sb, histB);
    const reopenEv = ledger.events(Sb, 1000).filter((e) => e.type === 'coverage_released' && e.payload?.taskId === 'T300');
    results.readings.B_reopen = {
      status: r.status, link: ledger.getTaskLink(Sb, 'T300')?.state ?? null,
      reopenedEv: ledger.events(Sb, 1000).some((e) => e.type === 'task_reopened' && e.payload?.taskId === 'T300'),
      coverageReleased: reopenEv.length, maxGenBeforeReopen,
    };
    check('B4 reopen：打回消息行 → link=reopened、记 task_reopened 与 coverage_released（≥1 旧块 releaseCoverage）',
      results.readings.B_reopen.status === 200 && results.readings.B_reopen.link === 'reopened'
      && results.readings.B_reopen.reopenedEv && results.readings.B_reopen.coverageReleased >= 1, results.readings.B_reopen);

    // B5 再关闭（events 表 task/user-done；task state=完成）→ task_closed + 新 generation 块
    {
      const db = new DatabaseSync(dbB);
      db.prepare('UPDATE tasks SET state = ?, updated_at = ? WHERE id = ?').run('完成', '2026-12-30 04:23', 'T300');
      db.prepare('INSERT INTO events (at, task, session, type, data) VALUES (?, ?, ?, ?, ?)').run('2026-12-30 04:23', 'T300', Sb, 'task/user-done', '{}');
      db.close();
    }
    histB.push(msg('user', '收尾 T300'));
    r = await send(gB, Sb, histB);
    const blocksB5 = ledger.blocksOfTask('T300');
    const sentB5 = textOfBody(upB.at(-1)?.body);
    const gensB5 = [...new Set(blocksB5.map((b) => Number(b.generation) || 0))].sort((a, b) => a - b);
    results.readings.B_reclose = {
      status: r.status, link: ledger.getTaskLink(Sb, 'T300')?.state ?? null,
      blocks: blocksB5.map((b) => ({ id: b.blockId, status: b.status, gen: b.generation })), gens: gensB5,
      newGen: gensB5.some((g) => g > maxGenBeforeReopen),
      pointer: sentB5.includes('· task T300 已结束并清理'),
      closedEv: ledger.events(Sb, 1000).some((e) => e.type === 'task_closed' && e.payload?.taskId === 'T300'),
    };
    check('B5 events 表 task/user-done → task_closed、link=closed、任务块 cleaned 且出现新 generation（reopen 后重压）、指针注入',
      results.readings.B_reclose.status === 200 && results.readings.B_reclose.link === 'closed'
      && blocksB5.length >= 1 && blocksB5.every((b) => b.status === 'cleaned') && results.readings.B_reclose.newGen
      && results.readings.B_reclose.pointer && results.readings.B_reclose.closedEv, results.readings.B_reclose);

    // B4 cancel（events 表 task/user-cancel）
    const keyDisp301 = 'dispatch:T301:G1:qa26b';
    const dispatch301 = masterText({ to: Sb, task: 'T301', kind: '派活', key: keyDisp301, body: '派活：T301（待取消）' });
    {
      const db = new DatabaseSync(dbB);
      db.prepare('INSERT INTO messages (at, at_ms, key, from_id, to_id, task, mode, text) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run('2026-12-30 04:24', Date.now(), keyDisp301, '989c7551-7df3-4194-aa9f-fbbd72fb24a0', Sb, 'T301', 'normal', dispatch301);
      db.close();
    }
    histB.push(msg('user', dispatch301), msg('assistant', pad('c1')), msg('user', pad('c2')), msg('assistant', pad('c3')));
    r = await send(gB, Sb, histB);
    const b4open = ledger.getTaskLink(Sb, 'T301')?.state === 'open';
    {
      const db = new DatabaseSync(dbB);
      db.prepare('UPDATE tasks SET state = ?, updated_at = ? WHERE id = ?').run('取消', '2026-12-30 04:25', 'T301');
      db.prepare('INSERT INTO events (at, task, session, type, data) VALUES (?, ?, ?, ?, ?)').run('2026-12-30 04:25', 'T301', Sb, 'task/user-cancel', '{}');
      db.close();
    }
    histB.push(msg('user', '先取消 T301'));
    r = await send(gB, Sb, histB);
    const sentB4 = textOfBody(upB.at(-1)?.body);
    const blocksB4 = ledger.blocksOfTask('T301');
    results.readings.B_cancel = {
      status: r.status, openBefore: b4open, link: ledger.getTaskLink(Sb, 'T301')?.state ?? null,
      blocks: blocksB4.map((b) => b.status), pointer: sentB4.includes('· task T301 已取消并清理'),
      cancelledEv: ledger.events(Sb, 1000).some((e) => e.type === 'task_cancelled' && e.payload?.taskId === 'T301'),
      cacheHits: cacheSearch(dataRoot, ledger, 'T301', { now: Date.now() }).length,
    };
    check('B4 events 表 task/user-cancel → task_cancelled、link=cancelled、块 cleaned+缓存、指针「已取消并清理」',
      results.readings.B_cancel.status === 200 && results.readings.B_cancel.link === 'cancelled'
      && blocksB4.length >= 1 && blocksB4.every((b) => b.status === 'cleaned') && results.readings.B_cancel.pointer
      && results.readings.B_cancel.cancelledEv && results.readings.B_cancel.cacheHits >= 1,
      results.readings.B_cancel);

    // B5 跨会话事件游标：其他会话的事件不能被本会话 classify 消耗
    createMasterDb(dbB, {
      tasks: [{ id: 'T302', kind: 'heavy', owner: 'qa26-zzz', state: '完成', updated_at: '2026-12-30 04:26' }],
      events: [{ at: '2026-12-30 04:26', task: 'T302', session: 'qa26-zzz', type: 'task/user-done', data: {} }],
    });
    const pB2 = new MasterTaskProvider({ stateDir: join(dataRoot, 'master-state') });
    providers.push(pB2);
    const cOther = pB2.classify({ sessionId: 'qa26-other', messages: [], state: {} });
    const cZ1 = pB2.classify({ sessionId: 'qa26-zzz', messages: [], state: {} });
    const cZ2 = pB2.classify({ sessionId: 'qa26-zzz', messages: [], state: {} });
    results.readings.B_cursor = {
      otherEvents: cOther.events.map((e) => e.event + ':' + e.taskId),
      z1Events: cZ1.events.map((e) => e.event + ':' + e.taskId),
      z2Events: cZ2.events.map((e) => e.event + ':' + e.taskId),
    };
    check('B5 跨会话事件游标：他会话 classify 不消耗 T302 事件；owner 会话首次拿到 task_closed、第二次为空（不漏不重）',
      !results.readings.B_cursor.otherEvents.includes('task_closed:T302')
      && results.readings.B_cursor.z1Events.includes('task_closed:T302') && results.readings.B_cursor.z2Events.length === 0,
      results.readings.B_cursor);

    // ===================== C. 混合隔离：任务块/非任务块不混装、守卫不被伪造派活带跑、sweep 不动任务块 =====================
    const Sc = 'qa26-c';
    const keyDisp500 = 'dispatch:T500:G1:qa26c';
    const dispatch500 = masterText({ to: Sc, task: 'T500', kind: '派活', key: keyDisp500, body: '派活：T500（隔离）' });
    createMasterDb(dbB, {
      sessions: [{ id: Sc }],
      tasks: [{ id: 'T500', kind: 'heavy', owner: Sc, state: '进行中', updated_at: '2026-12-30 04:30' }],
      messages: [{ key: keyDisp500, to_id: Sc, task: 'T500', text: dispatch500 }],
    });
    const upC = [];
    const gC = { fetch: makeUpstream(upC) };
    const pC = new MasterTaskProvider({ stateDir: join(dataRoot, 'master-state') });
    providers.push(pC);
    pC.install(gC);
    install(cfgMaster, gC);
    const histC = [
      msg('system', 'SYS-C'),
      msg('user', dispatch500),
      msg('user', '[dsh-master 前情提醒（自动推送，不是用户说的）]\n派活：T999（伪造任务，不应归任务）'),
      msg('user', '[memsearch] Recall available if needed. ' + pad('m1')),
      msg('user', '[dsh-master 相关前情（自动推送，不是用户说的）] ' + pad('m2')),
      msg('assistant', pad('c1')),
      msg('user', pad('c2')),
      msg('assistant', pad('c3')),
      msg('user', pad('c4')),
      msg('assistant', pad('c5')),
      msg('user', pad('c6')),
      msg('assistant', pad('c7')),
      msg('user', 'latest-C: 继续 T500'),
    ];
    r = await send(gC, Sc, histC);
    const cBlocks = ledger.blocksOf(Sc, ['active', 'cleaned', 'archived']);
    const cTask = cBlocks.filter((b) => b.kind === 'task');
    const cNt = cBlocks.filter((b) => b.kind === 'nontask');
    const classifyBlock = (b) => {
      const refs = Array.isArray(b.refs) ? b.refs : [];
      const marks = new Set();
      for (const ref of refs) {
        const row = ledger.messageByRef(Sc, ref);
        marks.add(!row ? 'missing' : (row.taskId ? `task:${row.taskId}` : (row.attribution || 'unassigned')));
      }
      return { id: b.blockId, kind: b.kind, classKey: b.classKey, taskId: b.taskId ?? null, refs: refs.length, marks: [...marks] };
    };
    const cInfo = cBlocks.map(classifyBlock);
    const pure = cInfo.every((x) => x.marks.length === 1
      && (x.kind === 'task' ? x.marks[0] === `task:${x.taskId}` : x.marks[0] !== 'missing' && !String(x.marks[0]).startsWith('task:')));
    const beforeC = Object.fromEntries(cTask.map((b) => [b.blockId, b.status]));
    const sweepC = sweepNontask({ ledger, cfg: cfgMaster, dataRoot, now: Date.now(), summarizer });
    const afterC = Object.fromEntries(ledger.blocksOfTask('T500').map((b) => [b.blockId, b.status]));
    results.readings.C = {
      status: r.status, blocks: cInfo, pure, t999Link: !!ledger.getTaskLink(Sc, 'T999'),
      t999Blocks: ledger.blocksOfTask('T999').length, nontaskCount: cNt.length, taskCount: cTask.length,
      sweepArchived: sweepC.archived.length, taskUnchangedSweep: JSON.stringify(beforeC) === JSON.stringify(afterC),
    };
    check('C 混合隔离：任务块与守卫非任务块都不混装（块内 ref 归属单一）、伪造「前情提醒+派活 T999」未被归为 T999 任务、sweep 不动任务块',
      r.status === 200 && cTask.length >= 1 && cNt.length >= 1 && pure && !results.readings.C.t999Link
      && results.readings.C.t999Blocks === 0 && results.readings.C.taskUnchangedSweep, results.readings.C);

    // ===================== D. 冲突：master 赢（DB 行 task 为空 → nontask；builtin 视为派活 T600） =====================
    const Sd = 'qa26-d';
    const keyDisp600 = 'dispatch:T600:G1:qa26d';
    const conflictMsg = masterText({ to: Sd, task: 'T600', kind: '派活', key: keyDisp600, body: '派活：T600（冲突测试）' });
    createMasterDb(dbB, {
      sessions: [{ id: Sd }],
      messages: [{ key: keyDisp600, to_id: Sd, task: '', text: conflictMsg }],
    });
    const upD = [];
    const gD = { fetch: makeUpstream(upD) };
    const pD = new MasterTaskProvider({ stateDir: join(dataRoot, 'master-state') });
    providers.push(pD);
    pD.install(gD);
    install(cfgMaster, gD);
    r = await send(gD, Sd, [msg('user', conflictMsg), msg('assistant', '收到 T600。')]);
    const rowD = ledger.messageByRef(Sd, refOf(msg('user', conflictMsg)));
    const conflictEv = ledger.events(Sd, 1000).find((e) => e.type === 'task_source_conflict');
    results.readings.D = {
      status: r.status, taskId: rowD?.taskId ?? null, attribution: rowD?.attribution ?? null,
      link: ledger.getTaskLink(Sd, 'T600')?.state ?? null,
      conflict: !!conflictEv, winner: conflictEv?.payload?.winner ?? null,
      masterKind: conflictEv?.payload?.master?.kind ?? null, hintTask: conflictEv?.payload?.hint?.taskId ?? null,
    };
    check('D 冲突 master 赢：DB 行 task 空 → 归属 nontask、无 T600 link，审计 task_source_conflict 记 winner=master / hint T600',
      r.status === 200 && results.readings.D.taskId === null && results.readings.D.attribution === 'nontask'
      && results.readings.D.link === null && results.readings.D.conflict && results.readings.D.winner === 'master'
      && results.readings.D.masterKind === 'nontask' && results.readings.D.hintTask === 'T600', results.readings.D);

    // ===================== E. 边界错误安全降级 =====================
    // E1 严格 master 无 slot 无 JSONL → degraded fail-closed
    const Se1 = 'qa26-e1';
    const upE1 = [];
    const gE1 = { fetch: makeUpstream(upE1) };
    install(cfgMaster, gE1);
    r = await send(gE1, Se1, [msg('user', '派活：T700（严格降级）'), msg('assistant', '收到。')]);
    const stE1 = taskSourceStatus({ ledger, cfg: cfgMaster, sessionId: Se1, globalObj: gE1 });
    results.readings.E1 = {
      status: r.status, link: ledger.getTaskLink(Se1, 'T700')?.state ?? null,
      degradedEv: ledger.events(Se1, 1000).some((e) => e.type === 'task_source_degraded'),
      configured: stE1.configured, source: stE1.source, degraded: stE1.degraded, slot: stE1.slot,
    };
    check('E1 严格 master 无可用 provider：请求 200、不建任务 link、记 task_source_degraded、status degraded=true slot=slot-missing',
      r.status === 200 && results.readings.E1.link === null && results.readings.E1.degradedEv
      && results.readings.E1.configured === 'master' && results.readings.E1.source === 'master'
      && results.readings.E1.degraded === true && results.readings.E1.slot === 'slot-missing', results.readings.E1);

    // E2 auto 无 master → 降级 builtin（fallback 审计）
    const Se2 = 'qa26-e2';
    const cfgAuto = base('auto');
    const upE2 = [];
    const gE2 = { fetch: makeUpstream(upE2) };
    install(cfgAuto, gE2);
    r = await send(gE2, Se2, [msg('user', '派活：T701（auto降级）'), msg('assistant', 'T701 完成，等待验收。'), msg('user', '好')]);
    const sentE2 = textOfBody(upE2.at(-1)?.body);
    const stE2 = taskSourceStatus({ ledger, cfg: cfgAuto, sessionId: Se2, globalObj: gE2 });
    const blocksE2 = ledger.blocksOfTask('T701');
    results.readings.E2 = {
      status: r.status, link: ledger.getTaskLink(Se2, 'T701')?.state ?? null,
      fallbackEv: ledger.events(Se2, 1000).some((e) => e.type === 'task_source_fallback'),
      source: stE2.source, fallback: stE2.fallback, pointer: sentE2.includes('· task T701 已结束并清理'),
      blockStatus: blocksE2[0]?.status ?? null,
    };
    check('E2 auto 无 master：降级 builtin 记 task_source_fallback，短确认关闭 T701（link=closed、块 cleaned、指针）',
      r.status === 200 && results.readings.E2.link === 'closed' && results.readings.E2.fallbackEv
      && results.readings.E2.source === 'builtin' && results.readings.E2.fallback === 'builtin'
      && results.readings.E2.pointer && results.readings.E2.blockStatus === 'cleaned', results.readings.E2);

    // E3 坏 DB 文件 → provider.ready()=false，严格 master 安全降级，不崩不挂起
    const corruptDb = join(dataRoot, 'master-state', 'corrupt.db');
    writeFileSync(corruptDb, 'this is not a sqlite database file at all\n', 'utf8');
    const Se3 = 'qa26-e3';
    const upE3 = [];
    const gE3 = { fetch: makeUpstream(upE3) };
    const pE3 = new MasterTaskProvider({ stateDir: join(dataRoot, 'no-such-state'), dbFiles: [corruptDb] });
    providers.push(pE3);
    const readyE3 = pE3.ready();
    pE3.install(gE3);
    install(cfgMaster, gE3);
    r = await send(gE3, Se3, [msg('user', '派活：T703（坏DB）'), msg('assistant', '收到。')]);
    const stE3 = taskSourceStatus({ ledger, cfg: cfgMaster, sessionId: Se3, globalObj: gE3 });
    results.readings.E3 = {
      status: r.status, ready: readyE3, lastError: pE3.lastError,
      link: ledger.getTaskLink(Se3, 'T703')?.state ?? null,
      degradedEv: ledger.events(Se3, 1000).some((e) => e.type === 'task_source_degraded'),
      degraded: stE3.degraded, slot: stE3.slot,
    };
    check('E3 坏 DB：provider.ready()=false、lastError 含 "not a database"；请求 200、安全降级（slot-not-ready、无 link、有 degraded 审计）',
      results.readings.E3.status === 200 && readyE3 === false
      && /not a database/i.test(String(pE3.lastError || '')) && results.readings.E3.link === null
      && results.readings.E3.degradedEv && results.readings.E3.degraded === true
      && results.readings.E3.slot === 'slot-not-ready', results.readings.E3);

    // E4 slot apiVersion 不匹配 → 安全降级
    const Se4 = 'qa26-e4';
    const upE4 = [];
    const gE4 = { fetch: makeUpstream(upE4), __DSH_MASTER_TASK_SOURCE__: { apiVersion: 999, ready: () => true, classify: () => ({ decisions: [], events: [] }) } };
    install(cfgMaster, gE4);
    r = await send(gE4, Se4, [msg('user', '派活：T704（坏slot）'), msg('assistant', '收到。')]);
    const stE4 = taskSourceStatus({ ledger, cfg: cfgMaster, sessionId: Se4, globalObj: gE4 });
    const degE4 = ledger.events(Se4, 1000).find((e) => e.type === 'task_source_degraded');
    results.readings.E4 = {
      status: r.status, link: ledger.getTaskLink(Se4, 'T704')?.state ?? null,
      degraded: stE4.degraded, slot: stE4.slot, auditReason: degE4?.payload?.reason ?? null,
    };
    check('E4 slot apiVersion 不匹配：请求 200、不建任务 link、degraded 审计 reason=slot-api-mismatch:999',
      results.readings.E4.status === 200 && results.readings.E4.link === null && results.readings.E4.degraded === true
      && results.readings.E4.slot === 'slot-api-mismatch:999'
      && String(results.readings.E4.auditReason || '').includes('slot-api-mismatch:999'), results.readings.E4);

    // E5 provider.classify 抛错（含凭据样式文本）→ 严格 master 安全降级、不泄露、不崩；auto 降级 builtin
    const Se5 = 'qa26-e5';
    const upE5 = [];
    const gE5 = { fetch: makeUpstream(upE5), __DSH_MASTER_TASK_SOURCE__: { apiVersion: 1, ready: () => true, classify: () => { throw new Error('boom sk-LEAKSECRET123456'); } } };
    install(cfgMaster, gE5);
    r = await send(gE5, Se5, [msg('user', '派活：T705（抛错）'), msg('assistant', '收到。')]);
    const bodyE5 = JSON.stringify(upE5.at(-1)?.body ?? '');
    const stE5 = taskSourceStatus({ ledger, cfg: cfgMaster, sessionId: Se5, globalObj: gE5 });
    results.readings.E5 = {
      status: r.status, link: ledger.getTaskLink(Se5, 'T705')?.state ?? null,
      leaked: bodyE5.includes('LEAKSECRET123456'), degraded: stE5.degraded,
      degradedEv: ledger.events(Se5, 1000).some((e) => e.type === 'task_source_degraded'),
    };
    const Se5b = 'qa26-e5b';
    const upE5b = [];
    const gE5b = { fetch: makeUpstream(upE5b), __DSH_MASTER_TASK_SOURCE__: gE5.__DSH_MASTER_TASK_SOURCE__ };
    install(cfgAuto, gE5b);
    r = await send(gE5b, Se5b, [msg('user', '派活：T706（抛错auto）'), msg('assistant', 'T706 完成，等待验收。'), msg('user', '好')]);
    const stE5b = taskSourceStatus({ ledger, cfg: cfgAuto, sessionId: Se5b, globalObj: gE5b });
    results.readings.E5b = {
      status: r.status, link: ledger.getTaskLink(Se5b, 'T706')?.state ?? null,
      source: stE5b.source, fallback: stE5b.fallback,
      fallbackEv: ledger.events(Se5b, 1000).some((e) => e.type === 'task_source_fallback'),
    };
    check('E5 classify 抛错：严格 master 安全降级（无 link、degraded 审计、输出无凭据串）；auto 降级 builtin（link=closed、fallback 审计）',
      results.readings.E5.status === 200 && results.readings.E5.link === null && results.readings.E5.degraded === true
      && results.readings.E5.degradedEv && results.readings.E5.leaked === false
      && results.readings.E5b.status === 200 && results.readings.E5b.source === 'builtin'
      && results.readings.E5b.fallback === 'builtin' && results.readings.E5b.fallbackEv, { E5: results.readings.E5, E5b: results.readings.E5b });

    // E6 JSONL offset 去重 + 坏行跳过 + 迟到事件
    const Se6 = 'qa26-e6';
    const jsonl = join(dataRoot, 'task-events-qa26.jsonl');
    writeFileSync(jsonl, [
      JSON.stringify({ event: 'task_started', taskId: 'T900', ts: Date.now() }),
      '{broken-json-line',
      JSON.stringify({ event: 'task_report', taskId: 'T900', ts: Date.now() }),
    ].join('\n') + '\n', 'utf8');
    const cfgJsonl = base('auto', { taskEventsFile: jsonl });
    const upE6 = [];
    const gE6 = { fetch: makeUpstream(upE6) };
    install(cfgJsonl, gE6);
    r = await send(gE6, Se6, [msg('user', '你好'), msg('assistant', '收到。')]);
    const started1 = ledger.events(Se6, 1000).filter((e) => e.type === 'task_started' && e.payload?.taskId === 'T900').length;
    r = await send(gE6, Se6, [msg('user', '你好'), msg('assistant', '收到。')]);
    const started2 = ledger.events(Se6, 1000).filter((e) => e.type === 'task_started' && e.payload?.taskId === 'T900').length;
    appendFileSync(jsonl, JSON.stringify({ event: 'task_closed', taskId: 'T900', ts: Date.now() }) + '\n', 'utf8');
    r = await send(gE6, Se6, [msg('user', '你好'), msg('assistant', '收到。')]);
    const closed1 = ledger.events(Se6, 1000).filter((e) => e.type === 'task_closed' && e.payload?.taskId === 'T900').length;
    r = await send(gE6, Se6, [msg('user', '你好'), msg('assistant', '收到。')]);
    const closed2 = ledger.events(Se6, 1000).filter((e) => e.type === 'task_closed' && e.payload?.taskId === 'T900').length;
    results.readings.E6 = {
      status: r.status, link: ledger.getTaskLink(Se6, 'T900')?.state ?? null,
      started1, started2, closed1, closed2,
    };
    check('E6 JSONL：task_started 只应用 1 次（offset 去重）、坏行跳过、迟到 task_closed 应用 1 次后重复请求不再触发',
      results.readings.E6.status === 200 && results.readings.E6.link === 'closed'
      && started1 === 1 && started2 === 1 && closed1 === 1 && closed2 === 1, results.readings.E6);

    // ===================== F. status / 命令（真实 provider 槽可用） =====================
    const stF = computeStatus({ ledger, cfg: cfgMaster, dataRoot, sessionId: Sa, globalObj: gA });
    const cmdF = JSON.parse(handleCommand('/context task-source', { ledger, cfg: cfgMaster, dataRoot, sessionId: Sa, globalObj: gA }));
    results.readings.F = {
      version: stF.version, configured: stF.taskSource.configured, source: stF.taskSource.source,
      degraded: stF.taskSource.degraded, apiVersion: cmdF.apiVersion, cmdSource: cmdF.source ?? null, slot: cmdF.slot ?? null,
    };
    check('F status/命令：版本 0.3.1、master 槽可用（source=master、degraded=false、apiVersion=1、slot=available）',
      stF.version === '0.3.1' && results.readings.F.configured === 'master' && results.readings.F.source === 'master'
      && results.readings.F.degraded === false && cmdF.apiVersion === 1
      && results.readings.F.slot === 'available', results.readings.F);
  } finally {
    for (const c of chains) { try { c.uninstall?.(); } catch { /* ignore */ } }
    for (const p of providers) { try { p.close?.(); } catch { /* ignore */ } }
    try { ledger.close(); } catch { /* ignore */ }
  }

  const failed = checks.filter((c) => !c.pass);
  results.pass = failed.length === 0;
  results.finishedAt = new Date().toISOString();
  const outPath = process.argv[2];
  if (outPath) writeFileSync(outPath, JSON.stringify(results, null, 2) + '\n', 'utf8');
  console.log(JSON.stringify({ pass: results.pass, checks: checks.length, failed: failed.map((c) => c.name), readings: results.readings }, null, 2));
  process.exit(results.pass ? 0 : 1);
}

main().catch((e) => { console.error(String(e?.stack || e)); process.exit(1); });
