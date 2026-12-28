// t012.test.mjs — T012 对抗审计回归：配置/路径/摘要器解析/协议/DB缓存/出站边界。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { makeTmpRoot, removeTmpRoot, msg, makeMessages, smallConfig } from './helpers.mjs';
import { loadConfig, loadDefaults } from '../lib/config.js';
import { openLedger } from '../lib/ledger.js';
import { refOf, textOfContent, canonicalMessage } from '../lib/refs.js';
import { estimateBodyOverhead, estimateBodyTokens } from '../lib/estimator.js';
import { createSameSessionSummarizer, sanitizeHeaders, parseSseSummary, extractSummaryText } from '../lib/summarizer.js';
import { extractBodyMessages, writeBackMessages } from '../lib/protocol.js';
import { installFetchChain } from '../lib/intercept.js';
import { preflight } from '../lib/gate.js';
import { cleanTaskClosed, cleanTaskReopened, sweepNontask } from '../lib/cleaner.js';
import { writeCacheEntry, cacheRestore, cacheSearch, cachePurge, cacheFilePath, safePart } from '../lib/cache.js';
import { buildOutbound } from '../lib/outbound.js';
import { apply } from '../lib/index.js';
import { contextCompress, contextSearch } from '../lib/tools.js';

const enc = (s) => new Response(JSON.stringify(s), { status: 200, headers: { 'content-type': 'application/json' } });
const okSummary = async ({ texts }) => `SUMMARY(${texts.length})`;
function postJson(url, body, headers = {}) {
  return globalThis.fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
}

test('T012 config：非法类型/阈值钳制/未知键/非对象兼容', () => {
  const c1 = loadConfig({ windowTokens: 'abc', maxBlockTokens: -5, summaryBudgetRatio: 9, summaryTimeoutMs: 'x', nontask: { maxActiveBlocks: -1, tickTurns: 0 } });
  assert.equal(c1.windowTokens, 1048576);
  assert.equal(c1.maxBlockTokens, 60000);
  assert.equal(c1.summaryBudgetRatio, 0.2);
  assert.equal(c1.summaryTimeoutMs, 60000);
  assert.equal(c1.nontask.maxActiveBlocks, 20);
  assert.equal(c1.nontask.tickTurns, 200);
  assert.ok(c1._warnings.length > 0);
  const c2 = loadConfig({ windowTokens: 1000, outputReserveTokens: 1200, hardBudgetTokens: 500, softThresholdTokens: 900, maxBlockTokens: 100, nontask: { budgetTokens: 99999 }, unknownKey: 'kept' });
  assert.equal(c2.outputReserveTokens, 250);
  assert.equal(c2.hardBudgetTokens, 500);
  assert.equal(c2.softThresholdTokens, 500);
  assert.equal(c2.nontask.budgetTokens, 500);
  assert.equal(c2.unknownKey, 'kept');
  // 非对象入参
  assert.equal(loadConfig(null).windowTokens, 1048576);
  const c3 = loadConfig({ nontask: 'bad' });
  assert.equal(typeof c3.nontask, 'object');
  assert.equal(c3.nontask.maxActiveBlocks, 20);
  // 派生默认值
  const d = loadDefaults();
  assert.equal(d.windowTokens, 1048576);
  assert.equal(d.softThresholdTokens, 726432);
  // warnings 不可枚举（不改变 config 序列化）
  assert.deepEqual(Object.keys(c1).includes('warnings'), false);
  const c4 = loadConfig();
  assert.equal(c4.hardBudgetTokens, d.hardBudgetTokens);
});

test('T012 路径与会话 id 安全：cache 目录不穿越、超长/保留名哈希、中文空格 dataRoot', () => {
  assert.equal(safePart('..'), 'h-' + safePart('..').slice(2));
  assert.ok(safePart('../../evil').startsWith('h-'));
  assert.ok(safePart('CON').startsWith('h-'));
  assert.ok(safePart('a'.repeat(300)).length <= 30);
  assert.equal(safePart('sess-1_ok.2'), 'sess-1_ok.2');
  const root = makeTmpRoot('ctxpack-t012-cn 中文-');
  try {
    const dataRoot = join(root, '数据 目录');
    const ledger = openLedger(dataRoot);
    const cfg = smallConfig();
    const msgs = [msg('user', 'x'.repeat(800)), msg('assistant', 'y')];
    const badSessions = ['..', '../../escape', 'CON', 'a'.repeat(300), 's/../t', '中文会话'];
    for (const sid of badSessions) {
      ledger.ensureSession(sid);
      ledger.ingestMessages(sid, msgs);
      const b = ledger.createBlock(sid, { refs: msgs.map(refOf), summary: 'S-' + sid.slice(0, 10) + ' 摘要', trigger: 'soft-threshold' });
      ledger.cleanBlock(sid, b.blockId, 'test');
      const row = ledger.blockById(sid, b.blockId);
      const cp = writeCacheEntry(dataRoot, row, cfg, Date.now());
      const abs = join(dataRoot, cp);
      assert.ok(abs && abs.startsWith(join(dataRoot, 'cache')), '缓存文件必须在 dataRoot/cache 内: ' + sid);
      assert.ok(existsSync(abs));
      ledger.setColdPath(sid, b.blockId, cp);
      const hits = cacheSearch(dataRoot, ledger, '摘要', { sessionId: sid });
      assert.ok(hits.length === 1, 'cacheSearch 可检索 ' + sid);
      const r = cacheRestore({ dataRoot, ledger, sessionId: sid, blockId: b.blockId, cfg });
      assert.equal(r.ok, true);
    }
    ledger.close();
  } finally {
    removeTmpRoot(root);
  }
});

test('T012 dataRoot 不可写（文件占位）时 apply 不崩且禁用，openLedger 损坏库抛错被 apply 捕获', () => {
  const root = makeTmpRoot('ctxpack-t012-ro-');
  try {
    const fileAsRoot = join(root, 'not-a-dir');
    writeFileSync(fileAsRoot, 'x');
    const logs = [];
    const ctx = { config: { dataRoot: fileAsRoot }, logger: { error: (m) => logs.push(String(m)), info: () => {}, debug: () => {} } };
    const r = apply(ctx);
    assert.equal(r?.ok, false);
    assert.equal(r?.disabled, true);
    assert.ok(logs.some((l) => l.includes('failed to open ledger')));
    // 损坏的数据库文件 → openLedger 抛错 → apply 捕获
    const badRoot = join(root, 'bad-db');
    mkdirSync(badRoot, { recursive: true });
    writeFileSync(join(badRoot, 'context-pack.db'), 'not a sqlite database at all');
    const r2 = apply({ config: { dataRoot: badRoot }, logger: { error: () => {}, info: () => {}, debug: () => {} } });
    assert.equal(r2?.disabled, true);
  } finally {
    removeTmpRoot(root);
  }
});

test('T012 摘要器响应解析：非200/429/空/畸形/超大/SSE三种协议，错误信息不泄露 key/body', async () => {
  const headers = { authorization: 'Bearer SECRET-TOKEN-123', 'x-api-key': 'KEY-XYZ' };
  const h = sanitizeHeaders(headers);
  assert.equal(h.authorization, 'Bearer SECRET-TOKEN-123');
  assert.equal(h['content-type'], 'application/json');
  const mk = (fetchImpl, url = 'https://api.example.com/v1/chat/completions') =>
    createSameSessionSummarizer({ url, model: 'm1', headers, fetchImpl, cfg: { summaryTimeoutMs: 500 } });
  const args = { texts: [{ role: 'user', text: 'hello' }], budgetTokens: 100 };
  // 401 不泄露 body
  await assert.rejects(() => mk(async () => new Response('{"error":"bad key SECRET-TOKEN-123"}', { status: 401 }))({ ...args, budgetTokens: 100 }), (e) => !e.message.includes('SECRET') && /HTTP 401/.test(e.message));
  await assert.rejects(() => mk(async () => new Response('x', { status: 429 }))({ ...args, budgetTokens: 100 }), /HTTP 429/);
  await assert.rejects(() => mk(async () => new Response('', { status: 200 }))({ ...args, budgetTokens: 100 }), /not valid JSON/);
  await assert.rejects(() => mk(async () => new Response('<html>SECRET</html>', { status: 200 }))({ ...args, budgetTokens: 100 }), (e) => /not valid JSON/.test(e.message) && !e.message.includes('SECRET'));
  // 空响应
  await assert.rejects(() => mk(async () => enc({ choices: [{ message: { content: '   ' } }] }))({ ...args, budgetTokens: 100 }), /no text/);
  // 超大响应
  await assert.rejects(() => mk(async () => new Response('{"choices":[{"message":{"content":"' + 'a'.repeat(2_100_000) + '"}}]}', { status: 200 }))({ ...args, budgetTokens: 100 }), /too large/);
  // 正常 chat
  const r1 = await mk(async () => enc({ choices: [{ message: { content: ' 摘要A ' } }] }))({ ...args, budgetTokens: 100 });
  assert.equal(r1, '摘要A');
  // SSE chat / anthropic / responses
  const sseChat = 'data: {"choices":[{"delta":{"content":"摘"}}]}\n\ndata: {"choices":[{"delta":{"content":"要B"}}]}\n\ndata: [DONE]\n';
  const r2 = await mk(async () => new Response(sseChat, { status: 200, headers: { 'content-type': 'text/event-stream' } }))({ ...args, budgetTokens: 100 });
  assert.equal(r2, '摘要B');
  const sseAnt = 'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"摘要C"}}\n';
  const r3 = await mk(async () => new Response(sseAnt, { status: 200, headers: { 'content-type': 'text/event-stream' } }), 'https://api.example.com/v1/messages')({ ...args, budgetTokens: 100 });
  assert.equal(r3, '摘要C');
  const sseResp = 'data: {"type":"response.output_text.delta","delta":"摘要D"}\n';
  const r4 = await mk(async () => new Response(sseResp, { status: 200, headers: { 'content-type': 'text/event-stream' } }), 'https://api.example.com/v1/responses')({ ...args, budgetTokens: 100 });
  assert.equal(r4, '摘要D');
  // 非流式 anthropic / responses
  assert.equal(await mk(async () => enc({ content: [{ type: 'text', text: '摘要E' }] }), 'https://api.example.com/v1/messages')({ ...args, budgetTokens: 100 }), '摘要E');
  assert.equal(await mk(async () => enc({ output_text: '摘要F' }), 'https://api.example.com/v1/responses')({ ...args, budgetTokens: 100 }), '摘要F');
  // 默认提示词：预算过小无长度条款
  const { buildSummarySystemPrompt } = await import('../lib/summarizer.js');
  assert.ok(!buildSummarySystemPrompt({ budgetTokens: 10 }).includes('LENGTH BUDGET'));
  assert.ok(buildSummarySystemPrompt({ budgetTokens: 100 }).includes('LENGTH BUDGET'));
});

test('T012 协议构造/解析：responses input 数组与字符串、raw 项保留、注入写回、工具消息 ref 不撞', async () => {
  // extract / writeBack
  const inputBody = { model: 'm', instructions: 'ins', input: [
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'u1' }] },
    { type: 'function_call', call_id: 'c1', name: 'f', arguments: '{}' },
    { type: 'function_call_output', call_id: 'c1', output: 'ok' },
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'a1' }] },
  ] };
  const a = extractBodyMessages(inputBody);
  assert.equal(a.protocol, 'responses-input');
  assert.equal(a.messages.length, 4);
  assert.equal(a.messages[1].role, 'raw');
  assert.equal(writeBackMessages(inputBody, a.messages, a), inputBody, '未改动原样返回');
  const injected = [...a.messages, { role: 'user', content: '[context-pack · block blk-x · 2 msgs · summary]\nS' }];
  const wb = writeBackMessages(inputBody, injected, a);
  assert.equal(wb.input.length, 5);
  assert.equal(wb.input[1].type, 'function_call');
  assert.equal(wb.input[4].content[0].text.includes('summary'), true);
  assert.equal(wb.instructions, 'ins');
  const strBody = { model: 'm', input: 'hello' };
  const sa = extractBodyMessages(strBody);
  assert.equal(sa.messages[0].content, 'hello');
  assert.equal(writeBackMessages(strBody, sa.messages, sa), strBody);
  assert.deepEqual(writeBackMessages({ model: 'm', input: 'hello' }, [...sa.messages, { role: 'user', content: 'S' }], sa).input.length, 2);
  // 无 messages 非模型调用
  assert.equal(extractBodyMessages({ model: 'm', prompt: 'x' }), null);
  // refOf 不撞：相同 role 的两个 tool_calls-only 消息（不同 arguments）ref 不同
  const t1 = { role: 'assistant', content: null, tool_calls: [{ id: '1', type: 'function', function: { name: 'read', arguments: '{"a":1}' } }] };
  const t2 = { role: 'assistant', content: null, tool_calls: [{ id: '2', type: 'function', function: { name: 'read', arguments: '{"a":2}' } }] };
  assert.notEqual(refOf(t1), refOf(t2));
  assert.equal(refOf({ role: 'user', content: 'hi' }), refOf({ role: 'user', content: 'hi' }), '纯文本 ref 兼容');
  // anthropic tool_result/content parts
  const au = { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'R1' }] }] };
  const au2 = { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'R2' }] }] };
  assert.equal(textOfContent(au.content), 'R1');
  assert.notEqual(refOf(au), refOf(au2));
  // image / input_text
  assert.ok(textOfContent([{ type: 'input_text', text: 'X' }, { type: 'input_image', image_url: 'data:image/png;base64,AAAA' }]).startsWith('X[image data:'));
  assert.notEqual(refOf({ role: 'user', content: [{ type: 'input_image', image_url: 'data:image/png;base64,AAAA' }] }), refOf({ role: 'user', content: [{ type: 'input_image', image_url: 'data:image/png;base64,BBBB' }] }));
  // overhead
  const ob = estimateBodyOverhead({ system: 's'.repeat(1600), tools: [{ name: 't', description: 'd'.repeat(160) }] });
  assert.ok(ob > 100);
  assert.equal(estimateBodyOverhead({}), 0);
  assert.ok(estimateBodyTokens({ input: [{ role: 'user', content: 'x'.repeat(160) }] }) > 0);
  // 无 user / 空 messages 的 chat 通过拦截仍 200
  const root = makeTmpRoot('ctxpack-t012-proto-');
  try {
    const ledger = openLedger(join(root, 'db'));
    const cfg = smallConfig();
    const calls = [];
    const pristine = async (url, init) => { calls.push(JSON.parse(init.body)); return enc({ ok: true }); };
    const chain = installFetchChain({ ledger, cfg, dataRoot: join(root, 'db'), summarizer: okSummary, pristineFetch: pristine, globalObj: globalThis });
    // 空 messages
    const r0 = await postJson('https://api.example.com/v1/chat/completions', { model: 'm', messages: [] }, { 'x-dsh-session-id': 'empty-s' });
    assert.equal(r0.status, 200);
    // 无 user
    const r1 = await postJson('https://api.example.com/v1/chat/completions', { model: 'm', messages: [{ role: 'system', content: 's' }] }, { 'x-dsh-session-id': 'nouser' });
    assert.equal(r1.status, 200);
    // 多 system + developer + 单条超长：小预算软压（最新 user 原文保留）
    const many = [{ role: 'system', content: 's1' }, { role: 'system', content: 's2' }, { role: 'developer', content: 'd1' }, { role: 'user', content: 'u1' + 'x'.repeat(300) }, { role: 'assistant', content: 'a1' }, { role: 'user', content: '最新 user 原文' }];
    const r2 = await postJson('https://api.example.com/v1/chat/completions', { model: 'm', messages: many }, { 'x-dsh-session-id': 'proc' });
    assert.equal(r2.status, 200);
    const lastCall = calls[calls.length - 1];
    assert.ok(lastCall.messages.some((m) => m.content === '最新 user 原文'), '最新 user 原文保底');
    // responses input 端到端：能拦截、能改写 input、raw 项保留
    calls.length = 0;
    const respBody = { model: 'm', instructions: 'ins', max_output_tokens: 100, input: [
      { type: 'message', role: 'system', content: [{ type: 'input_text', text: 's' }] },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'u0 '+ 'x'.repeat(300) }] },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'u1-tail' }] },
    ] };
    const r3 = await postJson('https://api.example.com/v1/responses', respBody, {});
    assert.equal(r3.status, 200);
    assert.equal(calls.length, 1);
    assert.ok(Array.isArray(calls[0].input), 'responses 请求被拦截并写回 input');
    assert.equal(calls[0].instructions, 'ins');
    assert.ok(calls[0].input.some((it) => it.type === 'message' && it.content?.[0]?.text === 'u1-tail' || it.content === 'u1-tail'), '最新 user 原文在 input');
    // anthropic top-level system 计入 overhead：超题预算 422
    chain.uninstall();
    const root2 = makeTmpRoot('ctxpack-t012-anth-');
    const ledger2 = openLedger(join(root2, 'db'));
    const cfg2 = smallConfig({ hardBudgetTokens: 100, softThresholdTokens: 60, outputReserveTokens: 0, maxBlockTokens: 60 });
    const chain2 = installFetchChain({ ledger: ledger2, cfg: cfg2, dataRoot: join(root2, 'db'), summarizer: okSummary, pristineFetch: async () => enc({ ok: true }), globalObj: globalThis });
    const r4 = await postJson('https://api.example.com/v1/messages', { model: 'm', system: 'S'.repeat(4000), max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] }, { 'x-dsh-session-id': 'anth-s' });
    assert.equal(r4.status, 422, 'anthropic system 开销计入硬门');
    chain2.uninstall();
    ledger2.close();
    removeTmpRoot(root2);
    ledger.close();
  } finally {
    removeTmpRoot(root);
  }
});

test('T012 DB/缓存健壮性：refs_json 损坏降级原文不崩、pending/pointer 坏 JSON 容错、过期边界、只读库 fail-closed', async () => {
  const root = makeTmpRoot('ctxpack-t012-db-');
  try {
    const dataRoot = join(root, 'db');
    const ledger = openLedger(dataRoot);
    const cfg = smallConfig({ cacheRetentionDays: 7, hardBudgetTokens: 1000000, softThresholdTokens: 900000 });
    const sid = 's-db';
    const msgs = [msg('user', 'm0 ' + 'x'.repeat(200)), msg('assistant', 'm1'), msg('user', 'm2')];
    const refs = msgs.map(refOf);
    ledger.ingestMessages(sid, msgs);
    const b = ledger.createBlock(sid, { refs, summary: 'S 摘要', trigger: 'soft' });
    // 损坏 refs_json：mapBlockRow 容错 + 出站不注入摘要、原文照发（不崩不串）
    ledger.db.exec('DROP TRIGGER blocks_write_once');
    ledger.db.prepare("UPDATE blocks SET refs_json = '{broken' WHERE block_id = ?").run(b.blockId);
    const out = buildOutbound(sid, msgs, ledger);
    assert.equal(out.messages.length, 3);
    assert.ok(!out.messages.some((m) => String(m.content).includes('S 摘要')));
    assert.equal(out.messages[0].content, msgs[0].content);
    assert.equal(ledger.blockById(sid, b.blockId).refsCorrupt, true);
    // 损坏 pending_restore / pointer JSON 不崩
    ledger.setAccount(sid, 'pending_restore', '{bad');
    assert.doesNotThrow(() => buildOutbound(sid, msgs, ledger));
    ledger.setTaskLink(sid, 'T999', { state: 'closed' });
    ledger.setAccount(sid, 'task_pointer:T999', '{bad');
    assert.doesNotThrow(() => buildOutbound(sid, msgs, ledger));
    // cache 过期边界：now === expiresAt 到期、expiresAt-1 未到期
    const sid2 = 's-exp';
    ledger.ensureSession(sid2);
    ledger.ingestMessages(sid2, [msg('user', 'e0' + 'x'.repeat(300))]);
    const b2 = ledger.createBlock(sid2, { refs: [refOf(msg('user', 'e0' + 'x'.repeat(300)))], summary: 'E 摘要', trigger: 'soft' });
    ledger.cleanBlock(sid2, b2.blockId, 'test');
    const now = 1_800_000_000_000;
    const row = ledger.blockById(sid2, b2.blockId);
    const cp = writeCacheEntry(dataRoot, row, { cacheRetentionDays: 7 }, now);
    ledger.setColdPath(sid2, b2.blockId, cp);
    const DAY = 86400000;
    const hitBefore = cacheSearch(dataRoot, ledger, 'E 摘要', { now: now + 7 * DAY - 1 });
    assert.equal(hitBefore.length, 1);
    assert.equal(hitBefore[0].expired, false);
    // 到期后摘要内容随内容一并隐藏（只按元数据可检索到，expired=true、snippet=null）
    const hitAtSummary = cacheSearch(dataRoot, ledger, 'E 摘要', { now: now + 7 * DAY });
    assert.equal(hitAtSummary.length, 0);
    const hitAt = cacheSearch(dataRoot, ledger, b2.blockId, { now: now + 7 * DAY });
    assert.equal(hitAt.length, 1);
    assert.equal(hitAt[0].expired, true);
    assert.equal(hitAt[0].snippet, null);
    assert.equal(cacheRestore({ dataRoot, ledger, sessionId: sid2, blockId: b2.blockId, now: now + 7 * DAY, cfg }).reason, 'expired');
    const purged = cachePurge({ dataRoot, ledger, cfg, now: now + 7 * DAY });
    assert.deepEqual(purged.removed, [b2.blockId]);
    assert.equal(existsSync(join(dataRoot, cp)), false, '到期删内容');
    assert.ok(ledger.blockById(sid2, b2.blockId), '元数据保留');
    assert.equal(ledger.blockById(sid2, b2.blockId).coldPath, null);
    // 损坏 cache 文件 → cache-file-corrupt
    ledger.ingestMessages(sid2, [msg('user', 'e2' + 'x'.repeat(300))]);
    const b3 = ledger.createBlock(sid2, { refs: [refOf(msg('user', 'e2' + 'x'.repeat(300)))], summary: 'F 摘要', trigger: 'soft' });
    ledger.cleanBlock(sid2, b3.blockId, 'test');
    const cp3 = writeCacheEntry(dataRoot, ledger.blockById(sid2, b3.blockId), { cacheRetentionDays: 7 }, now);
    ledger.setColdPath(sid2, b3.blockId, cp3);
    writeFileSync(join(dataRoot, cp3), '{corrupt');
    assert.equal(cacheRestore({ dataRoot, ledger, sessionId: sid2, blockId: b3.blockId, now, cfg }).reason, 'cache-file-corrupt');
    // 只读库：compress 路径 fail-closed 500（不吞原文、不崩）
    const chain = installFetchChain({ ledger, cfg, dataRoot, pristineFetch: async () => enc({ ok: true }), globalObj: globalThis, summarizer: okSummary });
    ledger.db.exec('PRAGMA query_only = ON');
    const rRo = await postJson('https://api.example.com/v1/chat/completions', { model: 'm', messages: [msg('user', 'u'.repeat(800)), msg('user', '最新')] }, { 'x-dsh-session-id': 's-ro' });
    assert.equal(rRo.status, 500);
    ledger.db.exec('PRAGMA query_only = OFF');
    chain.uninstall();
    ledger.close();
  } finally {
    removeTmpRoot(root);
  }
});

test('T012 缓存写失败不丢内容：cleanTaskClosed/archive 写缓存失败块保持 active，成功后才 cleaned/archived', async () => {
  const root = makeTmpRoot('ctxpack-t012-cachefail-');
  try {
    const dataRoot = join(root, 'db');
    const ledger = openLedger(dataRoot);
    const cfg = smallConfig({ cacheRetentionDays: 7 });
    const sid = 's-cf';
    const msgs = [msg('user', '派活：T500（测试）'), msg('user', '细节' + 'x'.repeat(400)), msg('assistant', '中间' + 'x'.repeat(400)), msg('user', '收尾')];
    ledger.ingestMessages(sid, msgs);
    for (const m of msgs) ledger.setMessageTask(sid, refOf(m), 'T500', 'message-parse');
    ledger.setTaskLink(sid, 'T500', { state: 'open', firstRef: refOf(msgs[0]), lastRef: refOf(msgs[3]) });
    // 让 cache 目录写入失败：在 cache 路径放一个同名文件占位
    mkdirSync(join(dataRoot, 'cache'), { recursive: true });
    writeFileSync(join(dataRoot, 'cache', safePart(sid)), 'blocker');
    const originalsMap = new Map(msgs.map((m) => [refOf(m), m]));
    const r1 = await cleanTaskClosed({ taskId: 'T500', ledger, cfg, dataRoot, originals: () => originalsMap, summarizer: okSummary });
    assert.ok(r1.errors.length > 0, '记录 cache 写失败');
    assert.equal(r1.pointers.length, 0, '失败块不进指针');
    const active = ledger.activeBlocks(sid);
    assert.ok(active.length > 0 && active.every((b) => b.status === 'active'), '写缓存失败块保持 active');
    const out = buildOutbound(sid, msgs, ledger);
    assert.ok(out.messages.some((m) => String(m.content).includes('SUMMARY(')), '失败块摘要仍注入（内容可达）');
    const evs = ledger.events(sid, 50).map((e) => e.type);
    assert.ok(evs.includes('cache_write_failed'));
    // 移除占位文件 → sweep 恢复：写缓存→clean→更新指针
    rmSync(join(dataRoot, 'cache', safePart(sid)), { force: true });
    const sw = sweepNontask({ ledger, cfg, dataRoot, now: Date.now() });
    assert.ok(sw.recovered.length > 0, '恢复 closed 任务的 active 块');
    assert.ok(ledger.blocksOf(sid, ['cleaned']).length > 0);
    const ptr = ledger.getAccount(sid, 'task_pointer:T500');
    assert.ok(ptr && JSON.parse(ptr).blockIds.length > 0, '指针更新');
    // sweep archive 写缓存失败 → 保持 active；成功后才 archived 且有缓存
    const sid2 = 's-cf2';
    ledger.ensureSession(sid2);
    const nmsgs = makeMessages(30, 200, 'cf');
    ledger.ingestMessages(sid2, nmsgs);
    const blocks = [];
    for (let i = 0; i < 25; i++) {
      const refs = [refOf(nmsgs[i]), refOf(nmsgs[(i + 1) % 30])].filter((v, idx, a) => a.indexOf(v) === idx && !ledger.coveredRefs(sid2).has(v));
      if (refs.length === 0) continue;
      const created = ledger.createBlock(sid2, { refs, summary: 'NT' + i + ' 摘要' + 'z'.repeat(80), trigger: 'soft' });
      blocks.push(created.blockId);
    }
    // 占位目录阻塞归档缓存写入（cache/s-cf2 为文件）
    writeFileSync(join(dataRoot, 'cache', safePart(sid2)), 'blocker');
    const sw2 = sweepNontask({ ledger, cfg, dataRoot, now: Date.now() + 40 * 86400000 });
    const still = ledger.blocksOf(sid2, ['active']).filter((b) => b.kind === 'nontask');
    assert.equal(ledger.blocksOf(sid2, ['archived']).length, 0, '写缓存失败不 archive');
    assert.ok(still.length > 0 && sw2.cacheWriteFailed.length > 0, '失败计入 cacheWriteFailed 且块保持 active');
    ledger.close();
  } finally {
    removeTmpRoot(root);
  }
});

test('T012 出站边界：422 后下一轮恢复、reopened 超阈值不再 500（coverage 释放后重压）、restore 并发', async () => {
  const root = makeTmpRoot('ctxpack-t012-edge-');
  try {
    const dataRoot = join(root, 'db');
    const ledger = openLedger(dataRoot);
    const cfg = smallConfig({ hardBudgetTokens: 120, softThresholdTokens: 90, maxBlockTokens: 60, outputReserveTokens: 0 });
    const sid = 's-edge';
    // 1) 超预算 422：最新 user 自身超预算 + 最小化配置
    const big = 'L'.repeat(1500);
    const body1 = { model: 'm', messages: [{ role: 'user', content: big }] };
    const preReject = await preflight({ sessionId: sid, body: body1, originals: new Map(), ledger, cfg, summarizer: okSummary });
    assert.equal(preReject.action, 'reject');
    assert.equal(preReject.status, 422);
    // 2) 下一轮恢复：短消息 200
    const body2 = { model: 'm', messages: [{ role: 'user', content: '短行' }] };
    const preOk = await preflight({ sessionId: sid, body: body2, originals: new Map(), ledger, cfg, summarizer: okSummary });
    assert.equal(preOk.action, 'send');
    // 3) reopened 任务：旧块 cleaned 后释放 coverage，超阈值预检能重新压缩（不再 input-overlap 500）
    const cfg2 = smallConfig({ outputReserveTokens: 0, hardBudgetTokens: 1500, softThresholdTokens: 800, maxBlockTokens: 60, maxSummaryTokens: 30, summaryBudgetRatio: 0.1 });
    const sid2 = 's-reopen';
    const msgs = [msg('user', '派活：T777（重开）'), msg('user', '细节1' + 'x'.repeat(500)), msg('assistant', '答1' + 'y'.repeat(500)), msg('user', '细节2' + 'z'.repeat(500)), msg('assistant', '答2' + 'w'.repeat(500)), msg('user', '最新短')];
    ledger.ingestMessages(sid2, msgs);
    for (const m of msgs) ledger.setMessageTask(sid2, refOf(m), 'T777', 'message-parse');
    ledger.setTaskLink(sid2, 'T777', { state: 'open', firstRef: refOf(msgs[0]), lastRef: refOf(msgs[5]) });
    const originalsMap = new Map(msgs.map((m) => [refOf(m), m]));
    await cleanTaskClosed({ taskId: 'T777', ledger, cfg: cfg2, dataRoot, originals: () => originalsMap, summarizer: okSummary });
    assert.ok(ledger.blocksOfTask('T777', ['cleaned']).length > 0);
    cleanTaskReopened({ taskId: 'T777', ledger });
    assert.equal(ledger.getTaskLink(sid2, 'T777').state, 'reopened');
    assert.equal(ledger.coveredRefs(sid2).size, 0, 'reopened 释放旧覆盖');
    const pre3 = await preflight({ sessionId: sid2, body: { model: 'm', messages: msgs }, originals: originalsMap, ledger, cfg: cfg2, summarizer: okSummary });
    assert.equal(pre3.action, 'send', 'reopened 重压不 500');
    // 4) 并发 restore + 出站稳定
    cleanTaskReopened({ taskId: 'T777', ledger });
    await cleanTaskClosed({ taskId: 'T777', ledger, cfg: cfg2, dataRoot, originals: () => originalsMap, summarizer: okSummary });
    const block = ledger.blocksOfTask('T777', ['cleaned'])[0];
    const [r1, r2] = await Promise.all([
      Promise.resolve(cacheRestore({ dataRoot, ledger, sessionId: sid2, blockId: block.blockId, cfg: cfg2 })),
      preflight({ sessionId: sid2, body: { model: 'm', messages: msgs.slice(-1) }, originals: originalsMap, ledger, cfg: cfg2, summarizer: okSummary }),
    ]);
    assert.equal(r1.ok, true);
    assert.equal(r2.action, 'send');
    // 5) tools 参数校验（无效 args 不抛）
    assert.equal((await contextCompress({ sessionId: undefined, ledger, cfg, summarizer: okSummary, originals: new Map() })).reason, 'invalid-session');
    assert.deepEqual(contextSearch({ sessionId: sid2, ledger, query: '摘要', limit: -5 }).length >= 0, true);
    ledger.close();
  } finally {
    removeTmpRoot(root);
  }
});
