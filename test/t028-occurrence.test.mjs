// t028-occurrence.test.mjs — 本地会话日志 event.seq occurrence 身份：同内容不同位置不碰撞
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import zlib from 'node:zlib';
import { attachOccurrence, contentRefOf, occurrenceOf, refOf } from '../lib/refs.js';
import { annotateOccurrences, resetOccurrenceCache } from '../lib/occurrence.js';
import { openLedger } from '../lib/ledger.js';
import { compressRange } from '../lib/compress.js';
import { buildOutbound } from '../lib/outbound.js';
import { makeTmpRoot, removeTmpRoot, msg, smallConfig } from './helpers.mjs';

function writeLog(root, sessionId, events) {
  const dir = join(root, 'sessions', 'ws-test', sessionId);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'session.v4.jsonl.zstd');
  const lines = ['{"type":"session","version":4,"id":"' + sessionId + '"}', ...events.map((e) => JSON.stringify(e))];
  writeFileSync(file, zlib.zstdCompressSync(Buffer.from(lines.join('\n') + '\n', 'utf8')));
  return file;
}

const evUser = (seq, text) => ({ type: 'user/message', seq, surfaceOp: 'append', data: { role: 'user', content: [{ type: 'text', text }] } });
const evAssistant = (seq, text, calls = []) => ({
  type: 'assistant/message', seq, surfaceOp: 'append',
  data: { message: { role: 'assistant', content: [{ type: 'reasoning', text: 'secret-thought' }, { type: 'text', text }, ...calls.map((c) => ({ type: 'tool-call', id: c.id, name: c.name, arguments: c.arguments }))] } },
});
const evTool = (seq, callId, text) => ({ type: 'tool/result', seq, surfaceOp: 'append', data: { message: { role: 'tool', toolCallId: callId, content: [{ type: 'text', text }] } } });

test('T028 基础：无 occurrence 保持内容哈希；附 occurrence 后同内容不同 seq 身份不同、内容哈希不变', () => {
  const a = msg('user', 'same');
  const b = msg('user', 'same');
  assert.equal(refOf(a), refOf(b));
  assert.equal(contentRefOf(a), refOf(a));
  assert.match(refOf(a), /^[0-9a-f]{64}$/);

  assert.equal(attachOccurrence(a, 11), true);
  assert.equal(attachOccurrence(b, 13), true);
  assert.equal(occurrenceOf(a).seq, 11);
  assert.notEqual(refOf(a), refOf(b));
  assert.equal(refOf(a), `occ:11:${contentRefOf(a)}`);
  assert.equal(refOf(b), `occ:13:${contentRefOf(b)}`);
  assert.equal(contentRefOf(a), contentRefOf(b));
});

test('T028 日志映射：按请求尾部对齐日志事件 seq；重复内容各得独立 ref；合成消息回落', () => {
  const root = makeTmpRoot('ctxpack-t028-map-');
  try {
    const sid = 'sess-map-1';
    resetOccurrenceCache();
    writeLog(root, sid, [
      evUser(8, 'hello'),
      evAssistant(9, 'calling', [{ id: 'c1', name: 'f', arguments: '{"a":1}' }]),
      evTool(10, 'c1', 'ok'),
      evUser(11, 'same'),
      evAssistant(12, 'reply'),
      evUser(13, 'same'),
    ]);
    const req = [
      { role: 'system', content: 'synthetic-system' },
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'calling', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'f', arguments: '{"a":1}' } }] },
      { role: 'tool', tool_call_id: 'c1', content: 'ok' },
      { role: 'user', content: 'same' },
      { role: 'assistant', content: 'reply' },
      { role: 'user', content: 'same' },
    ];
    const res = annotateOccurrences(sid, req, { sessionsRoot: join(root, 'sessions') });
    assert.equal(res.total, 7);
    assert.equal(res.mapped, 6);
    assert.equal(occurrenceOf(req[0]), null, '合成 system 消息不硬配');
    assert.deepEqual(req.slice(1).map((m) => occurrenceOf(m)?.seq), [8, 9, 10, 11, 12, 13]);
    assert.notEqual(refOf(req[4]), refOf(req[6]), '两条 same 内容相同但 occurrence ref 不同');
    assert.equal(contentRefOf(req[4]), contentRefOf(req[6]));
    assert.equal(refOf(req[0]), contentRefOf(req[0]), '未映射回落内容哈希');

    // 只有尾部（截断前缀）也应按顺序映射到最新出现位置
    resetOccurrenceCache();
    const tail = [{ role: 'user', content: 'same' }, { role: 'assistant', content: 'reply' }, { role: 'user', content: 'same' }];
    annotateOccurrences(sid, tail, { sessionsRoot: join(root, 'sessions') });
    assert.deepEqual(tail.map((m) => occurrenceOf(m)?.seq), [11, 12, 13]);
  } finally {
    removeTmpRoot(root);
  }
});

test('T028 账本/压缩：两条同内容消息按 occurrence 各自落 coverage，可一起压进同一块', async () => {
  const root = makeTmpRoot('ctxpack-t028-cover-');
  const ledger = openLedger(join(root, 'data'));
  try {
    const sid = 'sess-cover-1';
    resetOccurrenceCache();
    writeLog(root, sid, [evUser(21, 'dup'), evUser(22, 'dup')]);
    const messages = [{ role: 'user', content: 'dup' }, { role: 'user', content: 'dup' }];
    const res = annotateOccurrences(sid, messages, { sessionsRoot: join(root, 'sessions') });
    assert.equal(res.mapped, 2);
    const refs = messages.map(refOf);
    assert.equal(new Set(refs).size, 2);
    const originals = new Map(messages.map((m) => [refOf(m), m]));
    ledger.ingestMessages(sid, messages);
    ledger.ingestMessages(sid, messages);
    assert.equal(ledger.messagesOf(sid).length, 2, '第二次 ingest 同一 occurrence 幂等');
    const cfg = smallConfig({ maxBlockTokens: 100000, maxSummaryTokens: 250, summaryBudgetRatio: 0.2, summaryTimeoutMs: 2000 });
    const blocks = await compressRange({ sessionId: sid, refs, originals, summarizer: async () => 'ok', ledger, cfg, trigger: 'test' });
    assert.equal(blocks.length, 1);
    const covered = [...ledger.coveredRefs(sid).keys()];
    assert.deepEqual(new Set(covered), new Set(refs));
  } finally {
    try { ledger.close(); } catch { /* ignore */ }
    removeTmpRoot(root);
  }
});

test('T028 日志缺失/损坏：安全回落，不改 ref、不抛错', () => {
  const root = makeTmpRoot('ctxpack-t028-miss-');
  try {
    resetOccurrenceCache();
    const m = { role: 'user', content: 'x' };
    const res = annotateOccurrences('no-such-session', [m], { sessionsRoot: join(root, 'sessions') });
    assert.equal(res.mapped, 0);
    assert.equal(occurrenceOf(m), null);
    assert.match(refOf(m), /^[0-9a-f]{64}$/);
    // 损坏日志
    const sid = 'sess-bad-1';
    const dir = join(root, 'sessions', 'ws-test', sid);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'session.v4.jsonl.zstd'), Buffer.from('not-zstd'));
    const res2 = annotateOccurrences(sid, [m], { sessionsRoot: join(root, 'sessions') });
    assert.equal(res2.mapped, 0);
    assert.ok(res2.error);
    assert.equal(occurrenceOf(m), null);
  } finally {
    resetOccurrenceCache();
    removeTmpRoot(root);
  }
});
test('T028 迁移兼容：旧版本按内容哈希创建的块仍能覆盖附 occurrence 的同内容消息', () => {
  const root = makeTmpRoot('ctxpack-t028-legacy-');
  const ledger = openLedger(join(root, 'data'));
  try {
    const sid = 'sess-legacy-1';
    const oldMsg = { role: 'user', content: 'old-content' };
    const baseRef = refOf(oldMsg);
    ledger.createBlock(sid, { refs: [baseRef], summary: 'old-summary', trigger: 'legacy-test', kind: 'nontask' });
    const m = { role: 'user', content: 'old-content' };
    attachOccurrence(m, 77);
    assert.notEqual(refOf(m), baseRef);
    ledger.ingestMessages(sid, [m]);
    const latest = { role: 'user', content: 'latest-user-message' };
    const out = buildOutbound(sid, [m, latest], ledger);
    assert.equal(out.injectedBlocks.length, 1, '旧块应被识别并注入');
    assert.equal(out.messages[0].content.includes('old-summary'), true);
    assert.equal(out.uncoveredRefs.includes(refOf(m)), false, '旧块覆盖的消息不应重新成为未覆盖目标');
    assert.deepEqual(out.uncoveredRefs, [refOf(latest)], '只应留下未覆盖的最新 user');
  } finally {
    try { ledger.close(); } catch { /* ignore */ }
    removeTmpRoot(root);
  }
});