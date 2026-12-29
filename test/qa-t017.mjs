// qa-t017.mjs — T017 G2 隔离环境实测：双模式 taskSource（auto/master/builtin）端到端
// 覆盖：auto 降级 builtin + 非任务/任务混合压缩 + 短确认关闭 + reopen + 再关闭 + cancel + 缓存指针 + 一次性重载 + 跨会话隔离 +
//       reclassify + 严格 master degraded（fail-closed）+ master 插槽权威 + 冲突 master 赢 + JSONL offset 去重 + 显式 builtin + status 审计。
// 用法（powershell）：
//   $env:DSH_HOME='<隔离目录>/dsh-home'; $env:DSH_PROFILE_DIR='<隔离目录>/dsh-home/profiles/qa-merge'; node test/qa-t017.mjs [out.json]
// 只写 DSH_HOME/context-pack/qa-t017-*，不碰真实 ~/.dsh 与桌面 profile；不调用真实 API。
import { join, resolve } from 'node:path';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { loadConfig } from '../lib/config.js';
import { openLedger } from '../lib/ledger.js';
import { installFetchChain } from '../lib/intercept.js';
import { sweepNontask } from '../lib/cleaner.js';
import { cacheSearch, cacheRestore, cachePurge } from '../lib/cache.js';
import { computeStatus, createHttpHandler, handleCommand } from '../lib/api.js';
import { refOf } from '../lib/refs.js';
import { TASK_SOURCE_API_VERSION } from '../lib/tasksource.js';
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

async function main() {
  const env = checkEnv();
  if (!env.isolated) {
    console.error(JSON.stringify({ pass: false, env, error: 'not isolated' }, null, 2));
    process.exit(2);
  }
  const stamp = Date.now();
  const dataRoot = join(env.home, 'context-pack', `qa-t017-${stamp}`);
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
    maxBlockTokens: 400,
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
  const summed = [];
  const summarizer = async ({ texts }) => {
    summed.push({ count: texts.length });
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
  const install = (cfg, g) => {
    const chain = installFetchChain({ ledger, cfg, dataRoot, globalObj: g, pristineFetch: g.fetch, summarizer, log: () => {} });
    chains.push(chain);
    return chain;
  };
  const pad = (tag) => `${tag}:` + 'x'.repeat(110);

  try {
    // ===== A. auto 模式（无 master → 降级 builtin，记 fallback）=====
    const cfgAuto = base('auto');
    const upA = [];
    const gA = { fetch: makeUpstream(upA) };
    install(cfgAuto, gA);
    const S1 = 'qa17-auto-s1';
    const S2 = 'qa17-auto-s2';
    const hist = [msg('system', '你是 QA 助手，测试双模式任务分辨。')];
    for (let i = 0; i < 8; i++) hist.push(msg(i % 2 === 0 ? 'user' : 'assistant', pad(`n${i}`)));
    hist.push(
      msg('user', '派活：T801（混合 QA 任务）'),
      msg('assistant', 'T801 第一步完成，等待验收。'),
      msg('user', '好'),
    );
    let r = await send(gA, S1, hist);
    const sent1 = textOfBody(upA.at(-1)?.body);
    const nontaskBlocks = ledger.blocksOf(S1, ['active']).filter((b) => b.classKey === 'nontask' || b.kind === 'nontask');
    const t801v1 = ledger.blocksOfTask('T801')[0];
    const link801 = ledger.getTaskLink(S1, 'T801');
    results.readings.A_r1 = {
      status: r.status, nontaskBlocks: nontaskBlocks.length, t801Status: t801v1?.status ?? null,
      link801: link801?.state ?? null, pointer: sent1.includes('· task T801 已结束并清理'),
      latestUser: sent1.includes('"content":"好"'), taskSummaryNotInjected: !!t801v1 && !sent1.includes(`· block ${t801v1.blockId} `),
    };
    check('A1 auto 请求 200，非任务块生成、T801 短确认关闭成 cleaned 块', r.status === 200 && nontaskBlocks.length >= 1 && t801v1?.status === 'cleaned' && link801?.state === 'closed', results.readings.A_r1);
    check('A1 出站：只注入 T801 指针不注入已清理块摘要，最新 user「好」原文逐字在', results.readings.A_r1.pointer && results.readings.A_r1.taskSummaryNotInjected && results.readings.A_r1.latestUser, null);
    const evs1 = ledger.events(S1, 500);
    const audits = evs1.filter((e) => e.type === 'task_audit');
    const aClose = audits.find((e) => e.payload && e.payload.event === 'task_closed');
    const fallbackEv = evs1.find((e) => e.type === 'task_source_fallback');
    results.readings.A_audit = {
      audits: audits.length, closeSource: aClose?.payload?.source ?? null,
      closeRuleIds: aClose?.payload?.ruleIds ?? null, closeScore: aClose?.payload?.score ?? null,
      closeReasons: Array.isArray(aClose?.payload?.reasons) ? aClose.payload.reasons.length : null,
      fallback: !!fallbackEv, conflict: evs1.some((e) => e.type === 'task_source_conflict'),
    };
    check('A2 审计 task_audit 落账（source=builtin、ruleIds 含 short-confirm、score/reasons 齐全）且记 task_source_fallback',
      aClose && aClose.payload.source === 'builtin' && Array.isArray(aClose.payload.ruleIds) && aClose.payload.ruleIds.includes('T1:short-confirm-close')
      && typeof aClose.payload.score === 'number' && Array.isArray(aClose.payload.reasons) && results.readings.A_audit.fallback === true, results.readings.A_audit);

    const cacheHits = cacheSearch(dataRoot, ledger, 'T801', { now: Date.now() });
    results.readings.A_cache = { hits: cacheHits.length, coldPath: !!t801v1?.coldPath };
    check('A3 T801 清理块有 cache JSON 且缓存区可搜到', !!t801v1?.coldPath && cacheHits.length >= 1, results.readings.A_cache);

    const sweep = sweepNontask({ ledger, cfg: cfgAuto, dataRoot, now: Date.now(), summarizer });
    const t801AfterSweep = ledger.blockById(S1, t801v1.blockId);
    results.readings.A_sweep = { archived: sweep.archived.length, expired: sweep.expired.length, t801AfterSweep: t801AfterSweep?.status ?? null };
    check('A4 混合 sweepNontask 不动 cleaned 任务块（仍 cleaned）', t801AfterSweep?.status === 'cleaned', results.readings.A_sweep);

    // reopen：释放 coverage → 原文回填出站
    hist.push(msg('user', '打回：T801 需要重做'));
    r = await send(gA, S1, hist);
    const sent2 = textOfBody(upA.at(-1)?.body);
    const link801Reopen = ledger.getTaskLink(S1, 'T801');
    results.readings.A_reopen = {
      status: r.status, link: link801Reopen?.state ?? null,
      originalBack: sent2.includes('派活：T801（混合 QA 任务）'), latestUser: sent2.includes('打回：T801 需要重做'),
    };
    check('A5 reopen 后 link=reopened 且原任务派活原文回填出站、最新 user 原文在', r.status === 200 && link801Reopen?.state === 'reopened' && results.readings.A_reopen.originalBack && results.readings.A_reopen.latestUser, results.readings.A_reopen);

    // 再次关闭：新 generation 任务块 cleaned
    hist.push(msg('user', '验收：T801 通过（任务完成）'));
    r = await send(gA, S1, hist);
    const sent3 = textOfBody(upA.at(-1)?.body);
    const t801Blocks = ledger.blocksOfTask('T801');
    results.readings.A_close2 = {
      status: r.status, blocks: t801Blocks.length, statuses: t801Blocks.map((b) => b.status), generations: t801Blocks.map((b) => b.generation),
      pointer: sent3.includes('· task T801 已结束并清理'), latestUser: sent3.includes('验收：T801 通过（任务完成）'),
    };
    check('A6 再关闭：新 generation 任务块 cleaned（>=2 块全 cleaned）、指针在、最新 user 原文在',
      r.status === 200 && t801Blocks.length >= 2 && t801Blocks.every((b) => b.status === 'cleaned') && new Set(t801Blocks.map((b) => b.generation)).size === t801Blocks.length
      && results.readings.A_close2.pointer && results.readings.A_close2.latestUser, results.readings.A_close2);

    // 取消任务 T802
    hist.push(msg('user', '派活：T802（示例取消任务）'), msg('user', '取消：T802'));
    r = await send(gA, S1, hist);
    const sent4 = textOfBody(upA.at(-1)?.body);
    const t802Blocks = ledger.blocksOfTask('T802');
    const link802 = ledger.getTaskLink(S1, 'T802');
    results.readings.A_cancel = {
      status: r.status, link: link802?.state ?? null, blocks: t802Blocks.length, blockStatus: t802Blocks[0]?.status ?? null,
      coldPath: !!t802Blocks[0]?.coldPath, pointer: sent4.includes('· task T802 已取消并清理'), latestUser: sent4.includes('取消：T802'),
    };
    check('A7 cancel：link=cancelled、任务块 cleaned + cache、指针「已取消并清理」、最新 user 原文在',
      r.status === 200 && link802?.state === 'cancelled' && t802Blocks.length >= 1 && t802Blocks[0].status === 'cleaned' && results.readings.A_cancel.coldPath
      && results.readings.A_cancel.pointer && results.readings.A_cancel.latestUser, results.readings.A_cancel);

    // 缓存一次性重载
    const restore = cacheRestore({ dataRoot, ledger, sessionId: S1, blockId: t801v1.blockId, now: Date.now(), cfg: cfgAuto });
    r = await send(gA, S1, hist);
    const sent5 = textOfBody(upA.at(-1)?.body);
    r = await send(gA, S1, hist);
    const sent6 = textOfBody(upA.at(-1)?.body);
    results.readings.A_restore = {
      restoreOk: restore.ok === true, restoredReason: restore.reason ?? null,
      injectedFirst: sent5.includes(`· restored ${t801v1.blockId} `), injectedSecond: sent6.includes(`· restored ${t801v1.blockId} `),
    };
    check('A8 缓存 restore 一次性：第一次出站注入 restored 摘要、第二次不再注入',
      restore.ok === true && results.readings.A_restore.injectedFirst && !results.readings.A_restore.injectedSecond, results.readings.A_restore);

    // 跨会话隔离 S2
    const s2msgs = [msg('system', '你是另一个会话的助手。'), msg('user', 'S2-UNIQUE-CONTENT 只属于会话二'), msg('assistant', '收到 S2。')];
    r = await send(gA, S2, s2msgs);
    const sentS2 = textOfBody(upA.at(-1)?.body);
    const s2Blocks = ledger.blocksOf(S2, ['active', 'cleaned', 'archived', 'stale']);
    results.readings.A_cross = { status: r.status, blocks: s2Blocks.length, hasT801: sentS2.includes('T801'), hasSum: sentS2.includes('SUM('), hasS1: sentS2.includes('n0:') };
    check('A9 跨会话隔离：S2 出站不含 S1 指针/摘要/内容且无块', r.status === 200 && s2Blocks.length === 0 && !results.readings.A_cross.hasT801 && !results.readings.A_cross.hasSum && !results.readings.A_cross.hasS1, results.readings.A_cross);

    // status / 命令
    const st1 = computeStatus({ ledger, cfg: cfgAuto, dataRoot, sessionId: S1 });
    const cmdTs = JSON.parse(handleCommand('/context task-source', { ledger, cfg: cfgAuto, dataRoot, sessionId: S1 }));
    results.readings.A_status = {
      version: st1.version, configured: st1.taskSource.configured, source: st1.taskSource.source,
      fallback: st1.taskSource.fallback, degraded: st1.taskSource.degraded, apiVersion: cmdTs.apiVersion,
    };
    check('A10 status/命令：版本 0.3.1、auto 配置、实际 builtin、fallback=builtin、apiVersion=1',
      st1.version === '0.3.1' && st1.taskSource.configured === 'auto' && st1.taskSource.source === 'builtin'
      && st1.taskSource.fallback === 'builtin' && cmdTs.apiVersion === TASK_SOURCE_API_VERSION, results.readings.A_status);

    // reclassify（HTTP：pending 与带 messages 立即重分类）
    const S4 = 'qa17-auto-reclassify';
    const r4msgs = [msg('user', '派活：T808（重分类示例）'), msg('assistant', 'T808 进行中')];
    r = await send(gA, S4, r4msgs);
    const handler = createHttpHandler({ ledger, cfg: cfgAuto, dataRoot });
    const hPend = await handler({ url: '/dsh-context-jz/reclassify', method: 'POST', body: { sessionId: S4 } });
    const hApply = await handler({ url: '/dsh-context-jz/reclassify', method: 'POST', body: { sessionId: S4, messages: r4msgs } });
    results.readings.A_reclassify = {
      status: r.status, pendStatus: hPend.status, pend: hPend.body?.pending === true,
      applyStatus: hApply.status, applyOk: hApply.body?.ok === true, applySource: hApply.body?.source ?? null,
      processed: hApply.body?.processed ?? null, link: ledger.getTaskLink(S4, 'T808')?.state ?? null,
    };
    check('A11 reclassify：HTTP pending=true；带 messages 立即重分类 ok/source=builtin/processed>=1 且任务仍 open',
      r.status === 200 && hPend.status === 200 && hPend.body?.pending === true && hApply.status === 200 && hApply.body?.ok === true
      && hApply.body?.source === 'builtin' && hApply.body?.processed >= 1 && ledger.getTaskLink(S4, 'T808')?.state === 'open', results.readings.A_reclassify);

    // ===== B. 严格 master（无 master → degraded fail-closed，不归任务不清理）=====
    const cfgStrict = base('master');
    const upB = [];
    const gB = { fetch: makeUpstream(upB) };
    install(cfgStrict, gB);
    const S3 = 'qa17-strict-s3';
    r = await send(gB, S3, [msg('user', '派活：T803（严格模式）'), msg('user', '验收：T803 通过（任务完成）')]);
    const stStrict = computeStatus({ ledger, cfg: cfgStrict, dataRoot, sessionId: S3 });
    const strictEvs = ledger.events(S3, 200);
    results.readings.B_strict = {
      status: r.status, links: ledger.listTaskLinksBySession(S3).length, blocks: ledger.blocksOf(S3, ['active', 'cleaned', 'archived']).length,
      degradedEv: strictEvs.some((e) => e.type === 'task_source_degraded'), audit: strictEvs.filter((e) => e.type === 'task_audit').length,
      statusDegraded: stStrict.taskSource.degraded, statusSource: stStrict.taskSource.source, statusConfigured: stStrict.taskSource.configured,
    };
    check('B1 严格 master 无 master：请求 200、零 task_links/零块、记 task_source_degraded、status degraded=true source=master',
      r.status === 200 && results.readings.B_strict.links === 0 && results.readings.B_strict.blocks === 0
      && results.readings.B_strict.degradedEv && results.readings.B_strict.audit === 0
      && stStrict.taskSource.degraded === true && stStrict.taskSource.source === 'master' && stStrict.taskSource.configured === 'master', results.readings.B_strict);

    // ===== C. master 插槽权威 + 冲突 master 赢 + 端到端清理 =====
    const cfgMaster = base('master');
    const upC = [];
    const gC = { fetch: makeUpstream(upC) };
    install(cfgMaster, gC);
    const slot = {
      apiVersion: TASK_SOURCE_API_VERSION,
      ready: () => true,
      classify: ({ messages }) => {
        const decisions = [];
        for (const m of messages) {
          const t = typeof m.content === 'string' ? m.content : '';
          const ref = refOf(m);
          if (t.includes('T777')) decisions.push({ ref, kind: 'nontask', taskId: null, event: null, confidence: 100, ruleIds: ['T0:master-nontask'], reasons: ['master says nontask'] });
          else if (t.includes('派活：T804')) decisions.push({ ref, kind: 'task', taskId: 'T804', event: 'task_started', confidence: 100, ruleIds: ['T0:dispatch'], reasons: ['master dispatch'] });
          else if (t.includes('验收：T804')) decisions.push({ ref, kind: 'task', taskId: 'T804', event: 'task_closed', confidence: 100, ruleIds: ['T0:close'], reasons: ['master close'] });
          else decisions.push({ ref, kind: 'task', taskId: 'T804', event: null, confidence: 100, ruleIds: ['T0:inherit'], reasons: ['master inherit'] });
        }
        return { decisions };
      },
    };
    gC.__DSH_MASTER_TASK_SOURCE__ = slot;
    const S5 = 'qa17-master-s5';
    const m5 = [
      msg('user', '派活：T804（master 权威任务）'),
      msg('assistant', 'T804 已产出，等待验收。'),
      msg('user', '验收：T804 通过（任务完成）'),
    ];
    r = await send(gC, S5, m5);
    const sentC = textOfBody(upC.at(-1)?.body);
    const t804Blocks = ledger.blocksOfTask('T804');
    const stC = computeStatus({ ledger, cfg: cfgMaster, dataRoot, sessionId: S5 });
    const evsC = ledger.events(S5, 300);
    const cCloseAudit = evsC.filter((e) => e.type === 'task_audit').find((e) => e.payload?.event === 'task_closed');
    results.readings.C_master = {
      status: r.status, link: ledger.getTaskLink(S5, 'T804')?.state ?? null, blocks: t804Blocks.length,
      blockStatus: t804Blocks[0]?.status ?? null, pointer: sentC.includes('· task T804 已结束并清理'),
      taskSumNotInjected: !!t804Blocks[0] && !sentC.includes(`· block ${t804Blocks[0].blockId} `),
      latestUser: sentC.includes('验收：T804 通过（任务完成）'),
      statusSource: stC.taskSource.source, statusDegraded: stC.taskSource.degraded,
      auditSource: cCloseAudit?.payload?.source ?? null,
    };
    check('C1 master 插槽权威：200、T804 closed + 块 cleaned + 指针、最新 user 原文在、status source=master degraded=false、audit source=master',
      r.status === 200 && results.readings.C_master.link === 'closed' && t804Blocks.length >= 1 && t804Blocks[0].status === 'cleaned'
      && results.readings.C_master.pointer && results.readings.C_master.taskSumNotInjected && results.readings.C_master.latestUser
      && stC.taskSource.source === 'master' && stC.taskSource.degraded === false && results.readings.C_master.auditSource === 'master', results.readings.C_master);

    // 冲突：master 判 nontask，builtin 会判 task_started → master 赢，无任务，记 task_source_conflict
    const S5B = 'qa17-master-conflict';
    r = await send(gC, S5B, [msg('user', '派活：T777（示例冲突）')]);
    const evsConflict = ledger.events(S5B, 200);
    results.readings.C_conflict = {
      status: r.status, links: ledger.listTaskLinksBySession(S5B).length,
      conflict: evsConflict.some((e) => e.type === 'task_source_conflict'), winner: evsConflict.find((e) => e.type === 'task_source_conflict')?.payload?.winner ?? null,
    };
    check('C2 冲突 master 赢：无 task_link、记 task_source_conflict（winner=master）', r.status === 200 && results.readings.C_conflict.links === 0 && results.readings.C_conflict.conflict && results.readings.C_conflict.winner === 'master', results.readings.C_conflict);

    // ===== D. JSONL 兼容 + offset 去重 =====
    const jsonl = join(dataRoot, 'task-events.jsonl');
    writeFileSync(jsonl, JSON.stringify({ event: 'task_closed', taskId: 'T805', ts: Date.now() }) + '\n', 'utf8');
    const cfgJsonl = base('master', { taskEventsFile: jsonl });
    const upD = [];
    const gD = { fetch: makeUpstream(upD) };
    install(cfgJsonl, gD);
    const S6 = 'qa17-jsonl-s6';
    const s6msgs = [msg('system', '你是 QA 助手。'), msg('user', '普通对话一条'), msg('assistant', '收到。')];
    r = await send(gD, S6, s6msgs);
    await send(gD, S6, s6msgs);
    const s6Closed = ledger.events(S6, 300).filter((e) => e.type === 'task_closed');
    results.readings.D_jsonl = {
      status: r.status, link: ledger.getTaskLink(S6, 'T805')?.state ?? null, closedEvents: s6Closed.length,
      audits: ledger.events(S6, 300).filter((e) => e.type === 'task_audit').map((e) => e.payload?.source).filter(Boolean),
    };
    check('D1 JSONL 事件消费：T805 closed、两轮请求只触发一次 task_closed（offset 去重）、audit source=master',
      r.status === 200 && results.readings.D_jsonl.link === 'closed' && s6Closed.length === 1
      && results.readings.D_jsonl.audits.includes('master'), results.readings.D_jsonl);

    // ===== E. 显式 builtin 模式 =====
    const cfgBuiltin = base('builtin');
    const upE = [];
    const gE = { fetch: makeUpstream(upE) };
    install(cfgBuiltin, gE);
    const S7 = 'qa17-builtin-s7';
    const m7 = [
      msg('user', '派活：T806（显式 builtin）'),
      msg('assistant', 'T806 已完成，等待验收。'),
      msg('user', '验收：T806 通过（任务完成）'),
    ];
    r = await send(gE, S7, m7);
    const t806Blocks = ledger.blocksOfTask('T806');
    const stE = computeStatus({ ledger, cfg: cfgBuiltin, dataRoot, sessionId: S7 });
    results.readings.E_builtin = {
      status: r.status, link: ledger.getTaskLink(S7, 'T806')?.state ?? null, blocks: t806Blocks.length,
      blockStatus: t806Blocks[0]?.status ?? null, configured: stE.taskSource.configured, source: stE.taskSource.source,
      fallback: stE.taskSource.fallback, degraded: stE.taskSource.degraded,
    };
    check('E1 显式 builtin：200、T806 closed + 块 cleaned、status configured/source=builtin 无 fallback',
      r.status === 200 && results.readings.E_builtin.link === 'closed' && t806Blocks.length >= 1 && t806Blocks[0].status === 'cleaned'
      && stE.taskSource.configured === 'builtin' && stE.taskSource.source === 'builtin' && stE.taskSource.fallback == null && stE.taskSource.degraded === false, results.readings.E_builtin);

    // ===== F. class key 切块 / 非就绪短确认 / auto+插槽 / auto+JSONL / 缓存过期 =====
    const t801ClassKeys = { task: t801Blocks.map((b) => b.classKey ?? null), nontask: nontaskBlocks.map((b) => b.classKey ?? null), mixed: nontaskBlocks.some((b) => b.summary.includes('T801') || b.refs.includes(refOf(hist[9]))) };
    results.readings.F_classkey = t801ClassKeys;
    check('F1 class key 切块不混装：T801 块 classKey=task:T801、非任务块 classKey=nontask、非任务摘要/refs 不含 T801 消息',
      t801Blocks.length >= 1 && t801Blocks.every((b) => b.classKey === 'task:T801') && nontaskBlocks.length >= 1 && nontaskBlocks.every((b) => b.classKey === 'nontask') && !t801ClassKeys.mixed, t801ClassKeys);

    const S8 = 'qa17-builtin-notready';
    const m8a = [msg('system', '你是 QA 助手。'), msg('user', '派活：T809（非就绪确认）'), msg('assistant', 'T809 第一步完成，还在处理中。'), msg('user', '好')];
    r = await send(gE, S8, m8a);
    const link809a = ledger.getTaskLink(S8, 'T809');
    const blocks809a = ledger.blocksOfTask('T809');
    const evs809a = ledger.events(S8, 300);
    results.readings.F_notready = {
      status: r.status, link: link809a?.state ?? null, blocks: blocks809a.length,
      closedEvents: evs809a.filter((e) => e.type === 'task_closed').length,
      closeAudit: evs809a.some((e) => e.type === 'task_audit' && e.payload?.taskId === 'T809' && e.payload?.event === 'task_closed'),
    };
    check('F2 非就绪「好」不关闭：link 仍 open、无任务块、无 task_closed 事件/审计', r.status === 200 && link809a?.state === 'open' && blocks809a.length === 0
      && results.readings.F_notready.closedEvents === 0 && !results.readings.F_notready.closeAudit, results.readings.F_notready);

    const m8b = [...m8a, msg('assistant', 'T809 完成，等待验收。'), msg('user', '可以')];
    r = await send(gE, S8, m8b);
    const link809b = ledger.getTaskLink(S8, 'T809');
    const blocks809b = ledger.blocksOfTask('T809');
    const sent8 = textOfBody(upE.at(-1)?.body);
    results.readings.F_notready2 = {
      status: r.status, link: link809b?.state ?? null, blocks: blocks809b.length, blockStatus: blocks809b[0]?.status ?? null,
      pointer: sent8.includes('· task T809 已结束并清理'), latestUser: sent8.includes('"content":"可以"'),
    };
    check('F3 上轮就绪后短确认「可以」关闭：T809 closed + 块 cleaned + 指针 + 最新 user 原文',
      r.status === 200 && link809b?.state === 'closed' && blocks809b.length >= 1 && blocks809b[0].status === 'cleaned'
      && results.readings.F_notready2.pointer && results.readings.F_notready2.latestUser, results.readings.F_notready2);

    const slot810 = {
      apiVersion: TASK_SOURCE_API_VERSION,
      ready: () => true,
      classify: ({ messages }) => {
        const decisions = [];
        for (const m of messages) {
          const t = typeof m.content === 'string' ? m.content : '';
          const ref = refOf(m);
          if (t.includes('派活：T810')) decisions.push({ ref, kind: 'task', taskId: 'T810', event: 'task_started', confidence: 100, ruleIds: ['T0:auto-dispatch'], reasons: ['auto slot dispatch'] });
          else if (t.includes('验收：T810')) decisions.push({ ref, kind: 'task', taskId: 'T810', event: 'task_closed', confidence: 100, ruleIds: ['T0:auto-close'], reasons: ['auto slot close'] });
          else decisions.push({ ref, kind: 'task', taskId: 'T810', event: null, confidence: 100, ruleIds: ['T0:auto-inherit'], reasons: ['auto slot inherit'] });
        }
        return { decisions };
      },
    };
    const upF1 = [];
    const gF1 = { fetch: makeUpstream(upF1) };
    install(base('auto'), gF1);
    gF1.__DSH_MASTER_TASK_SOURCE__ = slot810;
    const S9 = 'qa17-auto-slot-s9';
    r = await send(gF1, S9, [msg('system', 'QA'), msg('user', '派活：T810（auto 模式插槽 mock）'), msg('user', '验收：T810 通过（任务完成）')]);
    const sent9 = textOfBody(upF1.at(-1)?.body);
    const t810Blocks = ledger.blocksOfTask('T810');
    const stF1 = computeStatus({ ledger, cfg: base('auto'), dataRoot, sessionId: S9 });
    results.readings.F_auto_master = {
      status: r.status, link: ledger.getTaskLink(S9, 'T810')?.state ?? null, blocks: t810Blocks.length, blockStatus: t810Blocks[0]?.status ?? null,
      pointer: sent9.includes('· task T810 已结束并清理'), latestUser: sent9.includes('验收：T810 通过（任务完成）'),
      configured: stF1.taskSource.configured, source: stF1.taskSource.source, fallback: stF1.taskSource.fallback, degraded: stF1.taskSource.degraded,
    };
    check('F4 auto+master 插槽 mock：T810 closed + 块 cleaned + 指针；status configured=auto/source=master/degraded=false',
      r.status === 200 && results.readings.F_auto_master.link === 'closed' && t810Blocks.length >= 1 && t810Blocks[0].status === 'cleaned'
      && results.readings.F_auto_master.pointer && results.readings.F_auto_master.latestUser
      && stF1.taskSource.configured === 'auto' && stF1.taskSource.source === 'master' && stF1.taskSource.degraded === false, results.readings.F_auto_master);

    const jsonl2 = join(dataRoot, 'task-events-auto.jsonl');
    writeFileSync(jsonl2, JSON.stringify({ event: 'task_closed', taskId: 'T811', ts: Date.now() }) + '\n', 'utf8');
    const cfgAutoJsonl = base('auto', { taskEventsFile: jsonl2 });
    const upF2 = [];
    const gF2 = { fetch: makeUpstream(upF2) };
    install(cfgAutoJsonl, gF2);
    const S10 = 'qa17-auto-jsonl-s10';
    const m10 = [msg('system', 'QA'), msg('user', '普通对话'), msg('assistant', '收到')];
    await send(gF2, S10, m10);
    r = await send(gF2, S10, m10);
    const evsF2 = ledger.events(S10, 300);
    const stF2 = computeStatus({ ledger, cfg: cfgAutoJsonl, dataRoot, sessionId: S10 });
    results.readings.F_auto_jsonl = {
      status: r.status, link: ledger.getTaskLink(S10, 'T811')?.state ?? null,
      closedEvents: evsF2.filter((e) => e.type === 'task_closed').length,
      audits: evsF2.filter((e) => e.type === 'task_audit').map((e) => e.payload?.source).filter(Boolean),
      configured: stF2.taskSource.configured, source: stF2.taskSource.source,
    };
    check('F5 auto+真实 task-events.jsonl offset 去重：T811 closed 一次、审计 source=master、status configured=auto/source=master',
      r.status === 200 && results.readings.F_auto_jsonl.link === 'closed' && results.readings.F_auto_jsonl.closedEvents === 1
      && results.readings.F_auto_jsonl.audits.includes('master') && stF2.taskSource.configured === 'auto' && stF2.taskSource.source === 'master', results.readings.F_auto_jsonl);

    const purged = cachePurge({ dataRoot, ledger, cfg: cfgAuto, now: Date.now() + 8 * 86400000 });
    const t801AfterPurge = ledger.blockById(S1, t801v1.blockId);
    const cacheHitsAfter = cacheSearch(dataRoot, ledger, 'T801', { now: Date.now() });
    results.readings.F_cacheexpire = {
      removed: purged.removed.length, kept: purged.kept.length, blockExists: !!t801AfterPurge,
      coldPathAfter: t801AfterPurge?.coldPath ?? null, statusAfter: t801AfterPurge?.status ?? null, hitsAfter: cacheHitsAfter.length,
    };
    check('F6 cache 过期 purge：删内容/清 coldPath、块元数据保留（仍 cleaned）、缓存搜索 0 命中',
      purged.removed.length >= 1 && !!t801AfterPurge && t801AfterPurge.coldPath === null && t801AfterPurge.status === 'cleaned' && cacheHitsAfter.length === 0, results.readings.F_cacheexpire);

    results.pass = checks.every((c) => c.pass);
    results.failed = checks.filter((c) => !c.pass).map((c) => c.name);
    results.summarizeCalls = summed.length;
    results.upstreamCalls = upA.length + upB.length + upC.length + upD.length + upE.length + upF1.length + upF2.length;
  } catch (e) {
    results.pass = false;
    results.error = String(e?.stack || e);
  } finally {
    for (const c of chains) { try { c.uninstall(); } catch { /* ignore */ } }
    try { ledger.close(); } catch { /* ignore */ }
    results.finishedAt = new Date().toISOString();
    const outPath = process.argv[2];
    if (outPath && outPath !== '-') {
      mkdirSync(join(outPath, '..'), { recursive: true });
      writeFileSync(outPath, JSON.stringify(results, null, 2) + '\n', 'utf8');
    }
    console.log(JSON.stringify({ pass: results.pass, failed: results.failed ?? [], checks: checks.length, passed: checks.filter((c) => c.pass).length, readings: results.readings }, null, 2));
    if (results.error) console.error(results.error);
    process.exit(results.pass ? 0 : 1);
  }
}

main().catch((e) => { console.error(String(e?.stack || e)); process.exit(1); });
