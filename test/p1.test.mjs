// p1.test.mjs — G2 单元与场景测试（T2 任务归属 / T3 任务完成清理 / T4 非任务定时清理 / 摘要器 / 拦截 / API）
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { makeTmpRoot, removeTmpRoot, msg } from './helpers.mjs';
import { runT2, runT3, runT4, p1Config } from './p1-scenarios.mjs';
import { openLedger } from '../lib/ledger.js';
import { loadConfig } from '../lib/config.js';
import { refOf, textOfContent } from '../lib/refs.js';
import { extractTaskId, classifyMessage, attributeMessages } from '../lib/classifier.js';
import { buildSummarySystemPrompt, buildSummaryPayload, extractSummaryText, createSameSessionSummarizer, sanitizeHeaders } from '../lib/summarizer.js';
import { installFetchChain } from '../lib/intercept.js';
import { preflight } from '../lib/gate.js';
import { cacheSearch, cacheRestore } from '../lib/cache.js';
import { computeStatus, notifySessionChanged, handleCommand } from '../lib/api.js';

function withTmp(fn, prefix = 'ctxpack-p1-') {
  const root = makeTmpRoot(prefix);
  return Promise.resolve().then(() => fn(root)).finally(() => removeTmpRoot(root));
}

test('T2 任务归属：派活/工具/验收/打回/无信号/跨会话', () => withTmp((root) => runT2({ root })));
test('T3 任务完成清理：任务块 cleaned+缓存 JSON+指针+事件文件+检索', () => withTmp((root) => runT3({ root })));
test('T4 非任务定时清理：上限20/30天/最近2+尾部保留/clean_runs/缓存7天/一次性重载/过期清理/节拍', () => withTmp((root) => runT4({ root })));

test('摘要器提示词与 payload（chat/responses/anthropic）', () => {
  const sys = buildSummarySystemPrompt({ budgetTokens: 120, startRef: 'r1', endRef: 'r2' });
  assert.ok(sys.includes('TASK: The conversation segment'), '含 TASK 段');
  assert.ok(sys.includes('LENGTH BUDGET'), '含长度预算');
  assert.ok(sys.includes('messages r1–r2'), '含 ref 区间');
  assert.ok(sys.length > 5000, '沿用现提示词主体');
  const chat = buildSummaryPayload({ protocol: 'chat', model: 'm', system: 'S', user: 'U', maxTokens: 300 });
  assert.equal(chat.model, 'm'); assert.equal(chat.messages[0].role, 'system'); assert.equal(chat.messages[0].content, 'S'); assert.ok(chat.max_tokens >= 300);
  const resp = buildSummaryPayload({ protocol: 'responses', model: 'm', system: 'S', user: 'U', maxTokens: 300 });
  assert.equal(resp.input[0].role, 'system'); assert.equal(resp.max_output_tokens, 300);
  const ant = buildSummaryPayload({ protocol: 'anthropic', model: 'm', system: 'S', user: 'U', maxTokens: 300 });
  assert.equal(ant.system, 'S'); assert.equal(ant.messages[0].role, 'user'); assert.equal(ant.max_tokens, 300);
  assert.equal(extractSummaryText('chat', { choices: [{ message: { content: 'hi' } }] }), 'hi');
  assert.equal(extractSummaryText('anthropic', { content: [{ type: 'text', text: 'yo' }] }), 'yo');
  assert.equal(extractSummaryText('responses', { output_text: 'ok' }), 'ok');
  const h = sanitizeHeaders({ authorization: 'Bearer k', 'content-type': 'text/plain', 'content-length': '10' });
  assert.equal(h.authorization, 'Bearer k'); assert.equal(h['content-type'], 'application/json'); assert.equal(h['content-length'], undefined);
});

test('同会话摘要器：同 url/model/headers，无 content-length，返回摘要文本', async () => {
  const calls = [];
  const fake = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body), headers: init.headers });
    return new Response(JSON.stringify({ choices: [{ message: { content: ' 摘要文本 ' } }] }), { status: 200 });
  };
  const s = createSameSessionSummarizer({ url: 'http://example.test/v1/chat/completions', model: 'model-x', headers: { authorization: 'Bearer abc', 'content-type': 'application/json', 'content-length': '99' }, pristineFetch: fake, cfg: { summaryTimeoutMs: 2000 } });
  const out = await s({ texts: [{ role: 'user', text: '原消息内容' }], budgetTokens: 100 });
  assert.equal(out, '摘要文本');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'http://example.test/v1/chat/completions');
  assert.equal(calls[0].body.model, 'model-x');
  assert.equal(calls[0].headers.authorization, 'Bearer abc');
  assert.equal(calls[0].headers['content-length'], undefined);
  assert.ok(calls[0].body.messages[0].content.includes('TASK: The conversation segment'));
  // 失败（非 2xx）
  const bad = createSameSessionSummarizer({ url: 'http://example.test/v1/chat/completions', model: 'model-x', pristineFetch: async () => new Response('x', { status: 500 }), cfg: { summaryTimeoutMs: 2000 } });
  await assert.rejects(() => bad({ texts: [{ role: 'user', text: 'x' }], budgetTokens: 50 }), /HTTP 500/);
});

test('分类器：任务号提取与消息分类', () => {
  assert.equal(extractTaskId('派活：L1228-11（示例）'), 'L1228-11');
  assert.equal(extractTaskId('T004 任务书 out/T004/PROGRESS.md'), 'T004');
  assert.equal(extractTaskId('今天天气不错'), null);
  const st = { currentTask: null };
  const c1 = classifyMessage(msg('user', '[dsh-master 消息] 派活：T020（示例）'), st);
  assert.equal(c1.event, 'task_started'); assert.equal(c1.taskId, 'T020');
  assert.equal(c1.statePatch.currentTask, 'T020');
  Object.assign(st, c1.statePatch);
  const c2 = classifyMessage(msg('assistant', '中间输出'), st);
  assert.equal(c2.event, null); assert.equal(c2.taskId, 'T020'); assert.equal(c2.attribution, 'inherited');
  const c3 = classifyMessage(msg('user', '验收：T020 通过（任务完成）'), st);
  assert.equal(c3.event, 'task_closed');
  assert.equal(classifyMessage(msg('user', '随便聊聊'), { currentTask: null }).taskId, null);
});

test('拦截链 + 同会话真摘要器：超软阈值先摘要后转发，正文改写为块摘要，账本不落 header', async () => {
  await withTmp(async (root) => {
    const cfg = loadConfig({
      enabled: true, dataRoot: join(root, 'data'), windowTokens: 1000, outputReserveTokens: 250,
      hardBudgetTokens: 750, softThresholdTokens: 550, maxBlockTokens: 200, summaryBudgetRatio: 0.1,
      maxSummaryTokens: 400, summaryTimeoutMs: 2000,
      nontask: { budgetTokens: 100000, maxActiveBlocks: 20, keepDays: 30, keepRecentBlocks: 2, tickMs: 86400000, tickTurns: 200 },
    });
    const ledger = openLedger(cfg.dataRoot);
    try {
      const calls = [];
      const pristineFetch = async (input, init) => {
        const url = typeof input === 'string' ? input : input.url;
        const body = init.body ? JSON.parse(init.body) : null;
        calls.push({ url, body, headers: init.headers });
        const isSummary = body?.messages?.[0]?.content?.includes('TASK: The conversation segment');
        const content = isSummary ? '摘要：完成了前面的多项工作。' : '最终回答ok';
        return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content } }] }), { status: 200, headers: { 'content-type': 'application/json' } });
      };
      const globalObj = {};
      globalObj.fetch = async () => { throw new Error('global fetch should not be called directly (unmarked)'); };
      const installed = installFetchChain({ ledger, cfg, dataRoot: cfg.dataRoot, globalObj, pristineFetch });
      assert.equal(installed.installed, true);
      const msgs = [];
      for (let i = 0; i < 14; i++) msgs.push(msg(i % 2 === 0 ? 'user' : 'assistant', `消息-${i}-` + 'x'.repeat(89)));
      const res = await globalObj.fetch('http://mock.test/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer secret-token', 'x-dsh-session-id': 'sess-int' },
        body: JSON.stringify({ model: 'mock-model', messages: msgs }),
      });
      assert.equal(res.status, 200);
      const summaryCalls = calls.filter((c) => c.body?.messages?.[0]?.content?.includes('TASK: The conversation segment'));
      assert.ok(summaryCalls.length >= 2, '摘要请求发生: ' + summaryCalls.length);
      const realCall = calls[calls.length - 1];
      assert.ok(realCall.body.messages.some((m) => textOfContent(m.content).includes('[context-pack · block ')), '真实请求带块摘要');
      assert.ok(!realCall.body.messages.some((m) => textOfContent(m.content).includes('消息-0-')), '最老未覆盖原文已被摘要替换');
      assert.ok(realCall.body.messages.some((m) => textOfContent(m.content).includes('消息-13-')), '尾部 4 条保留');
      assert.equal(summaryCalls[0].body.model, 'mock-model');
      assert.equal(summaryCalls[0].headers.authorization, 'Bearer secret-token');
      // 账本 DB 不落 header/密钥
      const dbRaw = readFileSync(join(cfg.dataRoot, 'context-pack.db'), 'utf8');
      assert.ok(!dbRaw.includes('secret-token'), '账本不含 Authorization 值');
      assert.ok(!dbRaw.includes('authorization'), '账本不含 header 键名');
      installed.uninstall();
    } finally {
      ledger.close();
    }
  });
});

test('重发幂等：同消息再次发送不新建块（T1 语义保持）', async () => {
  await withTmp(async (root) => {
    const cfg = p1Config({ dataRoot: join(root, 'data'), windowTokens: 1000, outputReserveTokens: 250, hardBudgetTokens: 750, softThresholdTokens: 550 });
    const ledger = openLedger(cfg.dataRoot);
    try {
      const msgs = [];
      for (let i = 0; i < 12; i++) msgs.push(msg(i % 2 === 0 ? 'user' : 'assistant', `幂等-${i}-` + 'x'.repeat(89)));
      const originals = new Map(msgs.map((m) => [refOf(m), m]));
      let summ = 0;
      const summarizer = async ({ texts }) => { summ += 1; return '短摘要-' + texts.length; };
      const r1 = await preflight({ sessionId: 'sess-idem', body: { messages: msgs }, originals, ledger, cfg, summarizer });
      assert.equal(r1.action, 'send');
      const blocksAfter1 = ledger.blocksOf('sess-idem', ['active']).length;
      const summAfter1 = summ;
      assert.ok(summAfter1 >= 1, '首轮发生摘要');
      const r2 = await preflight({ sessionId: 'sess-idem', body: { messages: msgs }, originals, ledger, cfg, summarizer });
      assert.equal(r2.action, 'send');
      assert.equal(ledger.blocksOf('sess-idem', ['active']).length, blocksAfter1, '不新建块');
      assert.equal(summ, summAfter1, '重发不再摘要');
      assert.ok(r2.detail.estTokens <= r1.detail.estTokens + 50);
    } finally {
      ledger.close();
    }
  });
});

test('API：notifySessionChanged 标 stale、status、命令', async () => {
  await withTmp(async (root) => {
    const cfg = p1Config({ dataRoot: join(root, 'data') });
    const ledger = openLedger(cfg.dataRoot);
    try {
      const sid = 'sess-api';
      const m = msg('user', 'api 测试消息');
      ledger.ingestMessages(sid, [m]);
      ledger.createBlock(sid, { kind: 'nontask', refs: [refOf(m)], summary: '摘要api', trigger: 'manual' });
      ledger.updateSessionFileHash(sid, 'h1');
      const n1 = notifySessionChanged({ sessionId: sid, fileHash: 'h2', ledger });
      assert.equal(n1.changed, true);
      assert.equal(n1.staleBlocks.length, 1);
      const n2 = notifySessionChanged({ sessionId: sid, fileHash: 'h2', ledger });
      assert.equal(n2.changed, false);
      const st = computeStatus({ ledger, cfg, dataRoot: cfg.dataRoot, sessionId: sid });
      assert.equal(st.plugin, 'dsh-context-jz');
      assert.equal(st.sessions.length, 1);
      assert.equal(st.sessions[0].sessionId, sid);
      assert.ok(st.sessions[0].stats);
      const txt = handleCommand('/context status', { ledger, cfg, dataRoot: cfg.dataRoot, sessionId: sid });
      assert.equal(typeof txt, 'string');
      assert.ok(txt.length > 0);
      const unknown = handleCommand('/context nonsense', { ledger, cfg, dataRoot: cfg.dataRoot, sessionId: sid });
      assert.ok(unknown.length > 0);
    } finally {
      ledger.close();
    }
  });
});
