// qa-mixed.mjs — G2 隔离环境实测：混合「任务块 + 非任务块」场景（fetch 链端到端，mock 摘要器 + fake 上游）
// 用法（powershell）：
//   $env:DSH_HOME='<隔离目录>/dsh-home'; $env:DSH_PROFILE_DIR='<隔离目录>/dsh-home/profiles/qa-merge'; node test/qa-mixed.mjs [out.json]
// 只写 DSH_HOME/context-pack/mixed-qa-*，不碰真实 ~/.dsh 与桌面 profile；不调用真实 API。
import { join, resolve } from 'node:path';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { loadConfig } from '../lib/config.js';
import { openLedger } from '../lib/ledger.js';
import { installFetchChain } from '../lib/intercept.js';
import { sweepNontask } from '../lib/cleaner.js';
import { cacheSearch, cacheRestore } from '../lib/cache.js';
import { contextSearch } from '../lib/tools.js';
import { refOf } from '../lib/refs.js';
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
  const dataRoot = join(env.home, 'context-pack', `mixed-qa-${stamp}`);
  mkdirSync(dataRoot, { recursive: true });
  const checks = [];
  const check = (name, ok, detail) => { checks.push({ name, pass: !!ok, detail: detail ?? null }); };
  const results = { env, dataRoot, startedAt: new Date().toISOString(), checks, readings: {}, pass: false };
  const ledger = openLedger(dataRoot);
  const cfg = loadConfig({
    enabled: true,
    windowTokens: 2000,
    outputReserveTokens: 200,
    hardBudgetTokens: 1800,
    softThresholdTokens: 300,
    maxBlockTokens: 80,
    summaryBudgetRatio: 0.2,
    maxSummaryTokens: 200,
    summaryTimeoutMs: 2000,
    nontask: { budgetTokens: 2000, maxActiveBlocks: 20, keepDays: 30, keepRecentBlocks: 2, tickMs: 999999999000, tickTurns: 999999 },
    cacheRetentionDays: 7,
    dataRoot,
  });
  const summed = [];
  const summarizer = async ({ texts, budgetTokens }) => {
    summed.push({ count: texts.length, budgetTokens });
    const s = `MIXED-SUM(${texts.length}): ` + texts.map((t) => String(t.text).slice(0, 10)).join(' | ');
    return s.slice(0, 160);
  };
  const upstream = [];
  const fakeUpstream = async (input, init) => {
    let body = init?.body;
    try { body = JSON.parse(body); } catch { /* keep raw */ }
    upstream.push({ url: typeof input === 'string' ? input : input?.url, body });
    return new Response(JSON.stringify({ ok: true, choices: [{ message: { role: 'assistant', content: 'ok' } }] }), {
      status: 200, headers: { 'content-type': 'application/json' },
    });
  };
  const g = { fetch: fakeUpstream };
  const chain = installFetchChain({ ledger, cfg, dataRoot, globalObj: g, pristineFetch: fakeUpstream, summarizer, log: () => {} });
  const send = (sessionId, model, messages) => g.fetch('http://mock.test/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-dsh-session-id': sessionId },
    body: JSON.stringify({ model, messages }),
  });
  try {
    const S1 = 'mixed-qa-s1';
    const S2 = 'mixed-qa-s2';
    const hist = [msg('system', '你是 QA 助手，测试混合压缩场景。')];
    const pad = (tag) => `${tag}:` + 'x'.repeat(70);
    // R1：纯非任务闲聊 8 条（触发软阈值 → 非任务块）
    for (let i = 0; i < 8; i++) hist.push(msg(i % 2 === 0 ? 'user' : 'assistant', pad(`n${i}`)));
    let r = await send(S1, 'mock-model', hist);
    let sent1 = textOfBody(upstream.at(-1).body);
    const nontaskAfterR1 = ledger.blocksOf(S1, ['active']).filter((b) => b.kind === 'nontask');
    results.readings.R1 = { status: r.status, activeNontask: nontaskAfterR1.length, injectedSummary: sent1.includes('[context-pack · block '), latestUser: sent1.includes(hist.at(-1).content) };
    check('R1 200 且非任务压缩产生 active nontask 块', r.status === 200 && nontaskAfterR1.length >= 1, { status: r.status, blocks: nontaskAfterR1.length });
    check('R1 出站含非任务块摘要、无 422 拒绝', sent1.includes('[context-pack · block ') && upstream.length >= 1, { upstreamCalls: upstream.length });
    const lastNontaskRef = refOf(hist.at(-1));

    // R2：任务 T701 派活→干活→验收（触发 task_closed 清理 + 指针），最新 user=验收正文须原文出站
    const tMsg1 = msg('user', '派活：T701（混合场景 QA 任务）');
    const tMsg2 = msg('assistant', 'T701 第一步：检查混合隔离与任务块清理。');
    const tMsg3 = msg('user', '验收：T701 通过（任务完成）');
    hist.push(tMsg1, tMsg2, tMsg3);
    r = await send(S1, 'mock-model', hist);
    const sent2 = textOfBody(upstream.at(-1).body);
    const s1Blocks2 = ledger.blocksOf(S1, ['active', 'cleaned', 'archived', 'stale']);
    const taskBlock = s1Blocks2.find((b) => b.kind === 'task' && b.taskId === 'T701');
    const link = ledger.getTaskLink(S1, 'T701');
    results.readings.R2 = {
      status: r.status,
      taskBlock: taskBlock ? { blockId: taskBlock.blockId, status: taskBlock.status, refs: taskBlock.refs.length, coldPath: !!taskBlock.coldPath } : null,
      link: link?.state ?? null,
      pointerInjected: !!taskBlock && sent2.includes(`· task T701 已结束并清理`),
      taskSummaryInjected: !!taskBlock && sent2.includes(`· block ${taskBlock.blockId} `),
      latestUserVerbatim: sent2.includes(tMsg3.content),
      nontaskSummaryStillInjected: sent2.includes('[context-pack · block '),
    };
    check('R2 200 且 T701 任务块生成并 cleaned/closed', r.status === 200 && taskBlock?.status === 'cleaned' && link?.state === 'closed', { status: r.status, blockStatus: taskBlock?.status, link: link?.state });
    check('R2 出站只注入 T701 指针，不注入已清理任务块摘要', !!taskBlock && sent2.includes('· task T701 已结束并清理') && !sent2.includes(`· block ${taskBlock.blockId} `), null);
    check('R2 最新 user（验收正文）原文逐字出站', sent2.includes(tMsg3.content), null);
    check('R2 非任务 active 块摘要仍正常注入', sent2.includes('[context-pack · block '), null);
    check('R2 任务块 refs 原文不丢（账本消息行仍在）', !!taskBlock && taskBlock.refs.every((ref) => !!ledger.messageByRef(S1, ref)), { refs: taskBlock?.refs?.length ?? 0 });

    // R3：任务关闭后追加非任务消息（指针仍在、任务块仍不注入）
    hist.push(msg('user', 'T701 结束后的闲聊：继续测试混合场景。'), msg('assistant', '好的，继续。'));
    r = await send(S1, 'mock-model', hist);
    const sent3 = textOfBody(upstream.at(-1).body);
    results.readings.R3 = { status: r.status, pointerStill: sent3.includes('· task T701 已结束并清理'), taskBlockNotInjected: !!taskBlock && !sent3.includes(`· block ${taskBlock.blockId} `), latestUser: sent3.includes(hist.at(-1).content) };
    check('R3 200，任务指针仍在，任务块不注入，最新 user 原文在', r.status === 200 && results.readings.R3.pointerStill && results.readings.R3.taskBlockNotInjected && results.readings.R3.latestUser, null);

    // sweepNontask：只动 nontask，不动 task 块（含 cleaned）；当前 nontask 块数少，不归档
    const beforeSweep = ledger.blocksOf(S1, ['active', 'cleaned', 'archived']).map((b) => ({ id: b.blockId, kind: b.kind, status: b.status }));
    const sweep = sweepNontask({ ledger, cfg, dataRoot, now: Date.now(), summarizer });
    const taskAfterSweep = ledger.blockById(S1, taskBlock.blockId);
    const nontaskAfterSweep = ledger.blocksOf(S1, ['active']).filter((b) => b.kind === 'nontask');
    results.readings.sweep = { archived: sweep.archived.length, expired: sweep.expired.length, recovered: sweep.recovered.length, cachePurged: sweep.cachePurged.length, taskAfterSweep: taskAfterSweep?.status ?? null, activeNontaskAfter: nontaskAfterSweep.length };
    check('R4 sweepNontask 不动 T701 task 块（仍 cleaned）', taskAfterSweep?.status === 'cleaned', results.readings.sweep);

    // 缓存区：T701 任务块在缓存可搜；restore 一次性（R5 注入、R6 不再注入）
    const cacheHits = cacheSearch(dataRoot, ledger, 'T701', { now: Date.now() });
    const restore = cacheRestore({ dataRoot, ledger, sessionId: S1, blockId: taskBlock.blockId, now: Date.now(), cfg });
    results.readings.cache = { hits: cacheHits.length, restoreOk: restore.ok !== false, reason: restore.reason ?? null };
    check('R5 缓存区可搜到 T701 任务块且重载登记成功', cacheHits.length >= 1 && restore.ok !== false, results.readings.cache);

    r = await send(S1, 'mock-model', hist);
    const sent5 = textOfBody(upstream.at(-1).body);
    r = await send(S1, 'mock-model', hist);
    const sent6 = textOfBody(upstream.at(-1).body);
    results.readings.restore = { status1: r.status, injectedFirst: sent5.includes(`· restored ${taskBlock.blockId} `), injectedSecond: sent6.includes(`· restored ${taskBlock.blockId} `) };
    check('R5/R6 重载摘要注入一次后不重复', results.readings.restore.injectedFirst && !results.readings.restore.injectedSecond, results.readings.restore);

    // 跨会话隔离：S2 出站不出现 S1 的任务指针/摘要/内容
    const s2msgs = [msg('system', '你是另一个会话的助手。'), msg('user', 'S2-UNIQUE-CONTENT 只属于会话二'), msg('assistant', '收到 S2。')];
    r = await send(S2, 'mock-model', s2msgs);
    const sentS2 = textOfBody(upstream.at(-1).body);
    const s2Blocks = ledger.blocksOf(S2, ['active', 'cleaned', 'archived']);
    results.readings.crossSession = { status: r.status, blocks: s2Blocks.length, hasT701: sentS2.includes('T701'), hasMixedSum: sentS2.includes('MIXED-SUM'), hasS1: sentS2.includes('n0:') };
    check('R7 跨会话隔离：S2 出站不含 S1 指针/摘要/内容且无块', r.status === 200 && !results.readings.crossSession.hasT701 && !results.readings.crossSession.hasMixedSum && !results.readings.crossSession.hasS1 && s2Blocks.length === 0, results.readings.crossSession);

    // context_search 能检索到已清理任务块（元数据/摘要），且 S1 原消息行数保持
    const hits = contextSearch({ sessionId: S1, ledger, query: 'T701' });
    const s1Msgs = ledger.messagesOf(S1);
    results.readings.ledger = { messages: s1Msgs.length, blocks: beforeSweep.length, contextSearchHits: hits.length, lastNontaskCovered: ledger.coveredRefs(S1).has(lastNontaskRef) };
    const s2MsgsLedger = ledger.messagesOf(S2);
    results.readings.ledger.s2Messages = s2MsgsLedger.length;
    check('R8 context_search 命中 T701 任务块且消息账本不丢', hits.length >= 1 && s1Msgs.length === hist.length && s2MsgsLedger.length === s2msgs.length, results.readings.ledger);

    results.pass = checks.every((c) => c.pass);
    results.failed = checks.filter((c) => !c.pass).map((c) => c.name);
    results.summarizeCalls = summed.length;
    results.upstreamCalls = upstream.length;
  } catch (e) {
    results.pass = false;
    results.error = String(e?.stack || e);
  } finally {
    try { chain.uninstall(); } catch { /* ignore */ }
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
