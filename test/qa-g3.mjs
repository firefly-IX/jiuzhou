// qa-g3.mjs — T6 QA：selective-trim 对账（新文件 hash 变化 → stale 块不注入、匹配块保留、原文不丢），隔离环境 + mock 上游 + 不动任何会话文件。
// 用法：node test/qa-g3.mjs [outJson] [dshHome]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../lib/config.js';
import { openLedger } from '../lib/ledger.js';
import { installFetchChain } from '../lib/intercept.js';
import { refOf } from '../lib/refs.js';
import { notifySessionChanged, computeStatus } from '../lib/api.js';
import { writeCacheEntry, cacheSearch } from '../lib/cache.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const ws = path.resolve(here, '..', '..', '..', '..');
const outJson = process.argv[2] && process.argv[2] !== '-' ? process.argv[2] : null;
const qaHome = process.argv[3] || process.env.DSH_HOME || path.join(os.tmpdir(), 'context-jz-qa-home');
const stamp = Date.now();
const dataRoot = path.join(qaHome, 'context-pack', `qa-g3-${stamp}`);
const checks = [];
function check(name, ok, detail = null) { checks.push({ name, ok: Boolean(ok), detail }); }

function sha256(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }
function msg(role, text) { return { role, content: text }; }
function longText(i) { return `消息${i}：` + '甲'.repeat(12); }

const cfg = loadConfig({
  dataRoot,
  windowTokens: 200,
  outputReserveTokens: 50,
  hardBudgetTokens: 150,
  softThresholdTokens: 90,
  maxBlockTokens: 60,
  summaryBudgetRatio: 0.2,
  maxSummaryTokens: 40,
  cacheRetentionDays: 7,
});
const ledger = openLedger(dataRoot);

// 样例会话文件（模拟宿主会话文件）：全程只读哈希，插件不得写它
const sampleDir = path.join(dataRoot, 'sample');
fs.mkdirSync(sampleDir, { recursive: true });
const sampleFile = path.join(sampleDir, 'session.sample.jsonl');
const sampleContent = JSON.stringify({ sessionId: 's1', messages: [msg('user', longText(1)), msg('assistant', longText(2))] }) + '\n';
fs.writeFileSync(sampleFile, sampleContent, 'utf8');
const sampleShaBefore = sha256(fs.readFileSync(sampleFile));

const upstream = [];
const mockFetch = async (url, init) => {
  const body = JSON.parse(String(init?.body ?? '{}'));
  upstream.push({ url: String(url), body });
  return new Response(JSON.stringify({ id: 'mock', choices: [{ message: { role: 'assistant', content: 'ok' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }), { status: 200, headers: { 'content-type': 'application/json' } });
};
let summarizeCalls = 0;
const mockSummarizer = async ({ texts }) => {
  summarizeCalls += 1;
  return `摘要(${texts.length}条)：${texts.map((t) => t.text.slice(0, 6)).join('|')}`;
};
const g = { fetch: null };
const chain = installFetchChain({ ledger, cfg, summarizer: mockSummarizer, pristineFetch: mockFetch, globalObj: g, log: () => {} });

const messages = [];
for (let i = 1; i <= 8; i += 1) messages.push(msg(i % 2 === 0 ? 'assistant' : 'user', longText(i)));
const url = 'https://mock.local/v1/chat/completions';
const hdr = { 'content-type': 'application/json', 'x-session-id': 's1' };

function summaryBlockCount(msgs) { return msgs.filter((m) => typeof m.content === 'string' && m.content.startsWith('[context-pack · block ')).length; }

// --- Part A：压缩 → 重发稳定 → 新 hash（lazy）→ 下一请求按内容对账 ---
const r1 = await g.fetch(url, { method: 'POST', headers: hdr, body: JSON.stringify({ model: 'mock-model', messages }) });
const r1Json = await r1.json();
const b1 = upstream[0]?.body?.messages ?? [];
const active1 = ledger.activeBlocks('s1');
check('A1.first-request-ok', r1.status === 200 && Boolean(r1Json.choices), { status: r1.status });
check('A2.compressed-one-block', active1.length === 1 && summarizeCalls === 1, { blocks: active1.length, summarizeCalls });
check('A3.outbound-has-summary-tail4', summaryBlockCount(b1) === 1 && b1.length === 5, { summaryBlocks: summaryBlockCount(b1), len: b1.length });
const block1 = active1[0];
const block1Refs = block1?.refs ?? [];
check('A4.block-covers-head4', block1Refs.length === 4 && block1Refs.every((r) => messages.slice(0, 4).map(refOf).includes(r)), { blockRefs: block1Refs.length });

const r2 = await g.fetch(url, { method: 'POST', headers: hdr, body: JSON.stringify({ model: 'mock-model', messages }) });
await r2.json();
const b2 = upstream[1]?.body?.messages ?? [];
check('A5.resend-stable-no-new-block', ledger.activeBlocks('s1').length === 1 && summarizeCalls === 1 && JSON.stringify(b1) === JSON.stringify(b2), { blocks: ledger.activeBlocks('s1').length, summarizeCalls, sameOutbound: JSON.stringify(b1) === JSON.stringify(b2) });

// 新文件 hash（selective-trim 只调 notifySessionChanged(id, hash)，lazy 对账在下一请求发生）
const notify1 = notifySessionChanged({ sessionId: 's1', fileHash: 'hash-v2', lazy: true, ledger });
check('A6.notify-lazy-sets-pending', notify1.changed === true && notify1.lazy === true && Boolean(ledger.getAccount('s1', 'reconcile_pending')), notify1);
// 新文件改写了两条消息：m3/m4 内容变了（ref 变），m1/m2 仍在 → 块 stale，原文回填，不丢内容
const messages2 = [messages[0], messages[1], msg('user', '消息3改写：乙'), msg('assistant', '消息4改写：乙')];
const r3 = await g.fetch(url, { method: 'POST', headers: hdr, body: JSON.stringify({ model: 'mock-model', messages: messages2 }) });
await r3.json();
const b3 = upstream[2]?.body?.messages ?? [];
const staleNow = ledger.blocksOf('s1', ['stale']).map((b) => b.blockId);
check('A7.lazy-reconcile-marks-stale', staleNow.includes(block1.blockId) && ledger.activeBlocks('s1').length === 0 && ledger.getAccount('s1', 'reconcile_pending') == null, { stale: staleNow, active: ledger.activeBlocks('s1').length });
check('A8.stale-block-not-injected-originals-back', summaryBlockCount(b3) === 0 && b3.length >= 4 && JSON.stringify(b3).includes('消息3改写'), { summaryBlocks: summaryBlockCount(b3), len: b3.length });

// --- Part B：匹配块保留、失配块 stale ---
const n = [msg('user', '块A消息1'), msg('assistant', '块A消息2'), msg('user', '块B消息3'), msg('assistant', '块B消息4')];
ledger.ensureSession('s2');
ledger.ingestMessages('s2', n);
const blockA = ledger.createBlock('s2', { kind: 'nontask', taskId: null, generation: 0, refs: [refOf(n[0]), refOf(n[1])], summary: '摘要A：保留块', trigger: 'manual' });
const blockB = ledger.createBlock('s2', { kind: 'nontask', taskId: null, generation: 0, refs: [refOf(n[2]), refOf(n[3])], summary: '摘要B：失配块', trigger: 'manual' });
const n3p = msg('user', '块B消息3改');
const n4p = msg('assistant', '块B消息4改');
const notify2 = notifySessionChanged({ sessionId: 's2', fileHash: 'h2', refs: [refOf(n[0]), refOf(n[1]), refOf(n3p), refOf(n4p)], ledger });
const s2Active = ledger.activeBlocks('s2').map((b) => b.blockId);
const s2Stale = ledger.blocksOf('s2', ['stale']).map((b) => b.blockId);
check('B1.matching-block-kept', s2Active.includes(blockA.blockId) && !s2Active.includes(blockB.blockId), { active: s2Active, notify2 });
check('B2.mismatch-block-stale', s2Stale.includes(blockB.blockId), { stale: s2Stale });

const messages3 = [n[0], n[1], n3p, n4p];
const hdr2 = { 'content-type': 'application/json', 'x-session-id': 's2' };
const r4 = await g.fetch(url, { method: 'POST', headers: hdr2, body: JSON.stringify({ model: 'mock-model', messages: messages3 }) });
await r4.json();
const b4 = upstream[3]?.body?.messages ?? [];
const b4Str = JSON.stringify(b4);
check('B3.outbound-keeps-match-drops-stale', b4Str.includes('摘要A：保留块') && !b4Str.includes('摘要B：失配块') && b4Str.includes('块B消息3改'), { len: b4.length });

// --- Part C：旁证（不改会话文件 / 状态 API 可见 / 事件记录） ---
const sampleShaAfter = sha256(fs.readFileSync(sampleFile));
check('C1.session-file-untouched', sampleShaAfter === sampleShaBefore, { before: sampleShaBefore, after: sampleShaAfter });
const st = computeStatus({ ledger, cfg, dataRoot });
const s1 = st.sessions.find((x) => x.sessionId === 's1');
const s2 = st.sessions.find((x) => x.sessionId === 's2');
check('C2.status-api-shows-blocks', Boolean(s1) && Boolean(s2) && st.totals.blocks >= 3 && st.totals.activeBlocks === 1, { totals: st.totals });
const ev = ledger.db.prepare("SELECT COUNT(*) AS c FROM block_events WHERE type = 'session_changed'").get().c;
const evRec = ledger.db.prepare("SELECT COUNT(*) AS c FROM block_events WHERE type = 'reconciled'").get().c;
check('C3.events-recorded', ev >= 2 && evRec >= 1, { session_changed: ev, reconciled: evRec });
const cs = cacheSearch(dataRoot, ledger, '摘要', { now: Date.now() });
check('C4.cache-empty-when-no-cleaned', Array.isArray(cs) && cs.length === 0, { hits: cs.length });

chain.uninstall();
ledger.close();

const failed = checks.filter((c) => !c.ok);
const result = {
  test: 'T6-selective-trim-reconcile', env: { qaHome, dataRoot, isolated: true, mockUpstream: true },
  when: new Date().toISOString(), pass: failed.length === 0, failed: failed.map((c) => c.name),
  summary: { checks: checks.length, passed: checks.length - failed.length, summarizeCalls, upstreamCalls: upstream.length, blocks: { s1: [block1.blockId], s2: [blockA.blockId, blockB.blockId] } },
  checks,
};
if (outJson) {
  fs.mkdirSync(path.dirname(outJson), { recursive: true });
  fs.writeFileSync(outJson, JSON.stringify(result, null, 2) + '\n');
}
console.log(JSON.stringify({ pass: result.pass, failed: result.failed, summary: result.summary }, null, 2));
process.exit(result.pass ? 0 : 1);
