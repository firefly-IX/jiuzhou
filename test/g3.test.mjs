// g3.test.mjs — G3 单测：T6 selective-trim 对接（停用折叠不删行 / 估算一致 / 对账保匹配块、stale 不回注）
// 运行：node test/g3.test.mjs   （需先对 qa 副本打过 integrations/selective-trim/patch.mjs apply）
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { estimateEventsTokens, estimateCharsTokens } from '../lib/estimator.js';
import { openLedger } from '../lib/ledger.js';
import { refOf, textOfContent } from '../lib/refs.js';
import { buildOutbound } from '../lib/outbound.js';
import { notifySessionChanged, reconcileBlocks } from '../lib/api.js';

function stDirPath() {
  if (process.env.SELECTIVE_TRIM_DIR) return process.env.SELECTIVE_TRIM_DIR;
  return fileURLToPath(new URL('../../../qa/dsh-home/profiles/qa-merge/node_modules/dsh-selective-trim', import.meta.url));
}

const BASE = mkdtempSync(join(tmpdir(), 'dsh-cp-g3-'));
process.env.BILLION_CONTEXT_DIR = join(BASE, 'bc', 'sessions');
process.env.SELECTIVE_TRIM_HOME = join(BASE, 'st');
process.env.USERPROFILE = join(BASE, 'home');
process.env.HOME = join(BASE, 'home');
mkdirSync(process.env.BILLION_CONTEXT_DIR, { recursive: true });
mkdirSync(process.env.USERPROFILE, { recursive: true });

const explicitStDir = Boolean(process.env.SELECTIVE_TRIM_DIR);
const stDir = stDirPath();
const ledgerPath = join(stDir, 'lib', 'ledger.mjs');
const patched = existsSync(ledgerPath) && readFileSync(ledgerPath, 'utf8').includes('dsh-context-pack:stop-fold');
if (!patched) {
  if (explicitStDir) {
    throw new Error(`selective-trim 副本未打补丁：${stDir}（先跑 node integrations/selective-trim/patch.mjs apply <目录>）`);
  }
  console.log(`SKIP g3.test.mjs: 未找到已打补丁的 dsh-selective-trim 副本（${stDir}）；设置 SELECTIVE_TRIM_DIR 后可运行 G3 集成测试`);
  process.exit(0);
}
const stLedger = await import(pathToFileURL(ledgerPath).href);

function mkMsg(role, text) {
  return { role, content: [{ type: 'text', text }] };
}

function sha256File(p) {
  return createHash('sha256').update(readFileSync(p)).digest('hex');
}

test('T6-1 估算口径一致：估体tokens 委托插件 estimateEventsTokens（0 差异）', () => {
  const samples = [
    [],
    [{ type: 'user/message', data: { content: [{ type: 'text', text: '你好'.repeat(80) }] } }],
    [
      { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'answer' }, { type: 'thinking', thinking: 'x'.repeat(33) }] } } },
      { type: 'tool/result', data: { content: [{ type: 'text', text: 'out'.repeat(50) }] } },
    ],
    [{ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'a'.repeat(159) }] } } }],
    [{ type: 'turn/start', data: { anything: 'ignored'.repeat(100) } }, { type: 'user/message', data: { content: 'not-array' } }],
  ];
  globalThis.__DSH_CONTEXT_PACK__ = { estimateEventsTokens };
  try {
    for (const s of samples) {
      assert.equal(stLedger.估体tokens(s), estimateEventsTokens(s));
    }
  } finally {
    delete globalThis.__DSH_CONTEXT_PACK__;
  }
  assert.equal(estimateCharsTokens(160), 100);
});

test('T6-2 停用折叠：bili 账本不删行（blocks 只 active=0、其余表/快照不变），不产生 .reset-* 快照', () => {
  const dbPath = join(process.env.BILLION_CONTEXT_DIR, 'index.db');
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE blocks (id INTEGER PRIMARY KEY, session_id TEXT, active INTEGER)');
  db.exec('CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id TEXT)');
  db.exec('CREATE TABLE refs (id INTEGER PRIMARY KEY, session_id TEXT)');
  db.exec('CREATE TABLE dead_refs (id INTEGER PRIMARY KEY, session_id TEXT)');
  db.exec('CREATE TABLE conversations (id INTEGER PRIMARY KEY, session_id TEXT)');
  db.exec("INSERT INTO blocks (session_id, active) VALUES ('sess-g3',1),('sess-g3',1),('sess-other',1)");
  db.exec("INSERT INTO messages (session_id) VALUES ('sess-g3')");
  db.exec("INSERT INTO refs (session_id) VALUES ('sess-g3')");
  db.exec("INSERT INTO dead_refs (session_id) VALUES ('sess-g3')");
  db.exec("INSERT INTO conversations (session_id) VALUES ('sess-g3')");
  db.close();
  writeFileSync(join(process.env.BILLION_CONTEXT_DIR, 'sess-g3.json'), '{"snap":1}');
  writeFileSync(join(process.env.BILLION_CONTEXT_DIR, 'session-sess-g3.json'), '{"snap":2}');

  const r = stLedger.停用折叠('sess-g3', 'dedupe', null);
  assert.equal(r.停用块, 2);
  assert.equal(r.错, null);
  assert.equal(r.有账, true);

  const db2 = new DatabaseSync(dbPath);
  const rows = db2.prepare('SELECT session_id, active FROM blocks ORDER BY id').all();
  assert.deepEqual(rows.map((x) => [x.session_id, x.active]), [['sess-g3', 0], ['sess-g3', 0], ['sess-other', 1]]);
  assert.equal(db2.prepare('SELECT COUNT(*) c FROM messages').get().c, 1);
  assert.equal(db2.prepare('SELECT COUNT(*) c FROM refs').get().c, 1);
  assert.equal(db2.prepare('SELECT COUNT(*) c FROM dead_refs').get().c, 1);
  assert.equal(db2.prepare('SELECT COUNT(*) c FROM conversations').get().c, 1);
  db2.close();
  assert.equal(readdirSync(process.env.BILLION_CONTEXT_DIR).filter((f) => f.includes('.reset-')).length, 0);
  assert.ok(existsSync(join(process.env.BILLION_CONTEXT_DIR, 'sess-g3.json')));
  assert.equal(stLedger.有折叠账('sess-g3'), false);
  // 兼容别名：重置折叠账 与 停用折叠 同语义（已停用 → 0，不删行）
  const alias = stLedger.重置折叠账('sess-g3', 'clean');
  assert.equal(alias.停用块, 0);
});

test('T6-3 对账：新文件 hash + lazy → pending；下一请求匹配块保留（注入摘要）、缺 ref 块 stale（原文回填不回注）', () => {
  const dataRoot = join(BASE, 'cp');
  const ledger = openLedger(dataRoot);
  try {
    const sid = 'sess-g3';
    ledger.ensureSession(sid);
    const a = [mkMsg('user', 'a0 原文'), mkMsg('assistant', 'a1 原文'), mkMsg('user', 'a2 原文')];
    ledger.ingestMessages(sid, a);
    const refsA = a.map(refOf);
    const blkA = ledger.createBlock(sid, { kind: 'nontask', taskId: null, generation: 0, refs: refsA, summary: 'S-A 摘要', trigger: 'manual' });

    // 模拟 selective-trim 停用折叠 + 通知：会话文件已改写，算新 hash
    const sessionFile = join(BASE, 'sess-g3.jsonl.zstd');
    writeFileSync(sessionFile, 'new-session-file-content-v2');
    const newHash = sha256File(sessionFile);
    globalThis.__DSH_CONTEXT_PACK__ = {
      estimateEventsTokens,
      notifySessionChanged: (id, hash, opts = {}) => notifySessionChanged({ sessionId: id, fileHash: hash, refs: opts.refs ?? null, lazy: opts.lazy === true, ledger }),
    };
    try {
      // 先确保停用折叠通知前文件 hash 与旧值不同
      ledger.updateSessionFileHash(sid, 'old-hash');
      const fold = stLedger.停用折叠(sid, 'dedupe', { 文件: sessionFile });
      assert.equal(fold.已通知, true);
      assert.equal(fold.文件哈希, newHash);
    } finally {
      delete globalThis.__DSH_CONTEXT_PACK__;
    }
    assert.ok(ledger.getAccount(sid, 'reconcile_pending'), 'lazy 通知应写 pending 标记');
    const hashBefore = sha256File(sessionFile);

    // 下一请求 messages：原 3 条都在 → 匹配块保留
    const reqMsgs = [...a, mkMsg('user', 'a3 新消息')];
    const rec = reconcileBlocks({ sessionId: sid, refs: reqMsgs.map(refOf), ledger });
    assert.deepEqual(rec.staleBlocks, []);
    assert.ok(rec.keptBlocks.includes(blkA.blockId));
    const out = buildOutbound(sid, reqMsgs, ledger);
    assert.ok(out.injectedBlocks.length === 1 && out.injectedBlocks[0] === blkA.blockId);
    assert.ok(out.messages.some((m) => textOfContent(m.content).includes('S-A 摘要')));
    assert.ok(!out.messages.some((m) => textOfContent(m.content) === 'a0 原文'));
    assert.ok(out.messages.some((m) => textOfContent(m.content) === 'a3 新消息'));

    // 第二场景：块 B 的 ref 有一条不在新 messages 里 → stale；原文回填，不回注摘要
    const sidB = 'sess-g3b';
    ledger.ensureSession(sidB);
    const c = [mkMsg('user', 'c0 原文'), mkMsg('assistant', 'c1 原文'), mkMsg('user', 'c2 原文')];
    ledger.ingestMessages(sidB, c);
    const blkB = ledger.createBlock(sidB, { kind: 'nontask', taskId: null, generation: 0, refs: c.map(refOf), summary: 'S-B 摘要', trigger: 'manual' });
    const msgsB = [c[0], c[2], mkMsg('user', 'd0 新消息')];
    ledger.ingestMessages(sidB, msgsB);
    const recB = reconcileBlocks({ sessionId: sidB, refs: msgsB.map(refOf), ledger });
    assert.deepEqual(recB.staleBlocks, [blkB.blockId]);
    assert.equal(ledger.blockById(sidB, blkB.blockId).status, 'stale');
    assert.equal(ledger.coveredRefs(sidB).has(refOf(c[0])), false, 'stale 块释放 coverage，原文重新进入未覆盖集合');
    const outB = buildOutbound(sidB, msgsB, ledger);
    assert.ok(!outB.messages.some((m) => textOfContent(m.content).includes('S-B 摘要')), 'stale 块不注入摘要');
    const textsB = outB.messages.map((m) => textOfContent(m.content));
    assert.ok(textsB.includes('c0 原文') && textsB.includes('c2 原文') && textsB.includes('d0 新消息'));
    assert.ok(outB.uncoveredRefs.length >= 2);

    // stale 块 refs 全部回来 → 重新激活（覆盖恢复）
    const msgsB2 = [c[0], c[1], c[2], mkMsg('user', 'e0 新消息')];
    const recB2 = reconcileBlocks({ sessionId: sidB, refs: msgsB2.map(refOf), ledger });
    assert.deepEqual(recB2.reactivatedBlocks, [blkB.blockId]);
    assert.equal(ledger.blockById(sidB, blkB.blockId).status, 'active');
  } finally {
    ledger.close();
  }
});

test('T6-4 notify 显式 refs 立即对账；插件不碰会话文件', () => {
  const dataRoot = join(BASE, 'cp2');
  const ledger = openLedger(dataRoot);
  try {
    const sid = 'sess-g3c';
    ledger.ensureSession(sid);
    const m = [mkMsg('user', 'x0 原文'), mkMsg('assistant', 'x1 原文')];
    ledger.ingestMessages(sid, m);
    const blk = ledger.createBlock(sid, { kind: 'nontask', taskId: null, generation: 0, refs: m.map(refOf), summary: 'S-X 摘要', trigger: 'manual' });
    const f = join(BASE, 'sess-g3c.jsonl.zstd');
    writeFileSync(f, 'v1');
    const h1 = sha256File(f);
    ledger.updateSessionFileHash(sid, h1);
    writeFileSync(f, 'v2 changed');
    const h2 = sha256File(f);
    const r = notifySessionChanged({ sessionId: sid, fileHash: h2, refs: m.map(refOf), ledger });
    assert.equal(r.changed, true);
    assert.deepEqual(r.staleBlocks, []);
    assert.equal(ledger.blockById(sid, blk.blockId).status, 'active');
    const r2 = notifySessionChanged({ sessionId: sid, fileHash: h2, refs: [refOf(m[0])], ledger });
    assert.deepEqual(r2.staleBlocks, [blk.blockId]);
    assert.equal(ledger.blockById(sid, blk.blockId).status, 'stale');
    assert.equal(sha256File(f), h2, '插件不改会话文件');
  } finally {
    ledger.close();
  }
});
