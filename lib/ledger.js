// ledger.js — 账本（SQLite）：存 ref/块/覆盖/事件/任务归属，不存原文正文。
// P1 增量：task_links 表、消息归属列、冷区路径、块状态与查询辅助。
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, existsSync, copyFileSync } from 'node:fs';
import { join } from 'node:path';
import { blockId as makeBlockId, contentRefOf, hashText, refOf, textOfContent } from './refs.js';
import { estimateMessageTokens } from './estimator.js';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS sessions (
  session_id TEXT PRIMARY KEY,
  file_hash TEXT,
  msg_seq INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS messages (
  session_id TEXT NOT NULL,
  ref TEXT NOT NULL,
  seq INTEGER NOT NULL,
  role TEXT NOT NULL,
  kind TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  first_seen_at INTEGER NOT NULL,
  task_id TEXT,
  attribution TEXT,
  PRIMARY KEY (session_id, ref)
);
CREATE TABLE IF NOT EXISTS blocks (
  block_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('task','nontask')),
  task_id TEXT,
  generation INTEGER NOT NULL DEFAULT 0,
  start_ref TEXT,
  end_ref TEXT,
  refs_json TEXT NOT NULL,
  summary TEXT NOT NULL,
  summary_tokens INTEGER NOT NULL,
  summary_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','cleaned','archived','stale','superseded')),
  trigger TEXT,
  created_at INTEGER NOT NULL,
  cleaned_at INTEGER,
  archived_at INTEGER,
  cold_path TEXT,
  class_key TEXT
);
CREATE TRIGGER IF NOT EXISTS blocks_write_once
BEFORE UPDATE OF summary, refs_json, summary_hash, kind, task_id, generation, start_ref, end_ref ON blocks
BEGIN
  SELECT RAISE(ABORT, 'blocks are write-once');
END;
CREATE TABLE IF NOT EXISTS coverage (
  session_id TEXT NOT NULL,
  ref TEXT NOT NULL,
  block_id TEXT NOT NULL,
  covered_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, ref)
);
CREATE TABLE IF NOT EXISTS block_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT,
  block_id TEXT,
  type TEXT NOT NULL,
  payload_json TEXT,
  ts INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS clean_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT,
  kind TEXT NOT NULL,
  detail_json TEXT,
  ts INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS accounts (
  session_id TEXT NOT NULL,
  key TEXT NOT NULL,
  value TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, key)
);
CREATE TABLE IF NOT EXISTS task_links (
  session_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  first_ref TEXT,
  last_ref TEXT,
  state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open','closed','reopened','cancelled')),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, task_id)
);
CREATE INDEX IF NOT EXISTS idx_blocks_session ON blocks(session_id, status);
CREATE INDEX IF NOT EXISTS idx_task_links_task ON task_links(task_id);
`;

function mapBlockRow(r) {
  // T012：refs_json 损坏/非数组时不让整个请求/状态查询崩；标 refsCorrupt，出站层据此降级原文（不注入摘要）。
  let refs = [];
  let refsCorrupt = false;
  try {
    const parsed = JSON.parse(r.refs_json);
    if (Array.isArray(parsed)) refs = parsed;
    else refsCorrupt = true;
  } catch {
    refsCorrupt = true;
  }
  return {
    blockId: r.block_id,
    sessionId: r.session_id,
    kind: r.kind,
    taskId: r.task_id,
    generation: r.generation,
    startRef: r.start_ref,
    endRef: r.end_ref,
    refs,
    refsCorrupt,
    summary: r.summary,
    summaryTokens: r.summary_tokens,
    summaryHash: r.summary_hash,
    status: r.status,
    trigger: r.trigger,
    createdAt: r.created_at,
    cleanedAt: r.cleaned_at,
    archivedAt: r.archived_at,
    coldPath: r.cold_path ?? null,
    classKey: r.class_key ?? null,
  };
}

function mapTaskLink(r) {
  return {
    sessionId: r.session_id,
    taskId: r.task_id,
    firstRef: r.first_ref,
    lastRef: r.last_ref,
    state: r.state,
    updatedAt: r.updated_at,
  };
}

export function openLedger(dataRoot) {
  mkdirSync(dataRoot, { recursive: true });
  const dbPath = join(dataRoot, 'context-pack.db');
  const db = new DatabaseSync(dbPath);
  db.exec(SCHEMA);
  // 迁移：旧库 messages 缺 task_id/attribution 列（幂等）
  const cols = db.prepare('PRAGMA table_info(messages)').all().map((c) => c.name);
  if (!cols.includes('task_id')) db.exec('ALTER TABLE messages ADD COLUMN task_id TEXT');
  if (!cols.includes('attribution')) db.exec('ALTER TABLE messages ADD COLUMN attribution TEXT');
  // T017：blocks.class_key（压缩切块类别键 task:<id>/nontask/unassigned），旧库幂等加列。
  const blockCols = db.prepare('PRAGMA table_info(blocks)').all().map((c) => c.name);
  if (!blockCols.includes('class_key')) db.exec('ALTER TABLE blocks ADD COLUMN class_key TEXT');
  // T017：task_links 增加 cancelled 状态。旧库 CHECK 约束需重建表；迁移前备份 DB 文件（幂等，仅一次）。
  const linkSqlRow = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='task_links'").get();
  if (linkSqlRow && typeof linkSqlRow.sql === 'string' && !linkSqlRow.sql.includes("'cancelled'")) {
    try {
      if (existsSync(dbPath)) copyFileSync(dbPath, `${dbPath}.bak-t017-${Date.now()}`);
    } catch { /* 备份失败不阻断（内存库/只读测试） */ }
    db.exec('BEGIN');
    try {
      db.exec(`CREATE TABLE task_links__new (
        session_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        first_ref TEXT,
        last_ref TEXT,
        state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open','closed','reopened','cancelled')),
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (session_id, task_id)
      )`);
      db.exec('INSERT INTO task_links__new (session_id, task_id, first_ref, last_ref, state, updated_at) SELECT session_id, task_id, first_ref, last_ref, state, updated_at FROM task_links');
      db.exec('DROP TABLE task_links');
      db.exec('ALTER TABLE task_links__new RENAME TO task_links');
      db.exec('CREATE INDEX IF NOT EXISTS idx_task_links_task ON task_links(task_id)');
      db.exec('COMMIT');
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw e;
    }
  }
  const now = () => Date.now();

  function ensureSession(sessionId, fileHash = null) {
    db.prepare(
      `INSERT INTO sessions (session_id, file_hash, msg_seq, created_at, updated_at)
       VALUES (?, ?, 0, ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET updated_at = excluded.updated_at,
         file_hash = COALESCE(excluded.file_hash, sessions.file_hash)`,
    ).run(sessionId, fileHash, now(), now());
  }

  function updateSessionFileHash(sessionId, fileHash) {
    ensureSession(sessionId);
    db.prepare('UPDATE sessions SET file_hash = ?, updated_at = ? WHERE session_id = ?')
      .run(fileHash ?? null, now(), sessionId);
  }

  function ingestMessages(sessionId, msgs) {
    ensureSession(sessionId);
    const seen = db.prepare('SELECT ref FROM messages WHERE session_id = ?');
    const known = new Set(seen.all(sessionId).map((r) => r.ref));
    let seq = db.prepare('SELECT msg_seq FROM sessions WHERE session_id = ?').get(sessionId)?.msg_seq ?? 0;
    let newCount = 0;
    const refs = [];
    const ins = db.prepare(
      `INSERT OR IGNORE INTO messages (session_id, ref, seq, role, kind, content_hash, first_seen_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const msg of msgs) {
      const ref = refOf(msg);
      refs.push(ref);
      if (known.has(ref)) continue;
      known.add(ref);
      seq += 1;
      ins.run(sessionId, ref, seq, String(msg?.role ?? 'unknown'), String(msg?.kind ?? msg?.role ?? 'message'), contentRefOf(msg), now());
      newCount += 1;
    }
    db.prepare('UPDATE sessions SET msg_seq = ?, updated_at = ? WHERE session_id = ?').run(seq, now(), sessionId);
    return { newCount, seen: refs.length - newCount, refs };
  }

  function coveredRefs(sessionId) {
    const map = new Map();
    for (const r of db.prepare('SELECT ref, block_id FROM coverage WHERE session_id = ?').all(sessionId)) {
      map.set(r.ref, r.block_id);
    }
    return map;
  }

  function activeBlocks(sessionId) {
    return db.prepare("SELECT * FROM blocks WHERE session_id = ? AND status = 'active' ORDER BY created_at ASC, block_id ASC")
      .all(sessionId).map(mapBlockRow);
  }

  function blocksOf(sessionId, statuses = ['active']) {
    const allowed = new Set(['active', 'cleaned', 'archived', 'stale', 'superseded']);
    const list = Array.from(statuses).filter((s) => allowed.has(s));
    if (list.length === 0) return [];
    const marks = list.map(() => '?').join(',');
    return db.prepare(`SELECT * FROM blocks WHERE session_id = ? AND status IN (${marks}) ORDER BY created_at ASC, block_id ASC`)
      .all(sessionId, ...list).map(mapBlockRow);
  }

  function blockById(sessionId, blockId) {
    const r = sessionId
      ? db.prepare('SELECT * FROM blocks WHERE block_id = ? AND session_id = ?').get(blockId, sessionId)
      : db.prepare('SELECT * FROM blocks WHERE block_id = ?').get(blockId);
    return r ? mapBlockRow(r) : null;
  }

  // 事务辅助（G1/T007）：多块落账或幂等重试需要把若干写操作放进同一事务。
  // 嵌套调用复用外层事务（不重复 BEGIN）；fn 必须同步（DatabaseSync 同步 API）。
  let txDepth = 0;
  function transaction(fn) {
    if (txDepth > 0) return fn();
    db.exec('BEGIN IMMEDIATE');
    txDepth += 1;
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw e;
    } finally {
      txDepth -= 1;
    }
  }

  function insertBlock(sessionId, { kind = 'nontask', taskId = null, generation = 0, refs, summary, trigger, classKey = null }) {
    if (!Array.isArray(refs) || refs.length === 0) throw new Error('createBlock: refs required');
    // D1：块内重复 ref（同内容消息）只记录一次、只覆盖一次；跨块/已覆盖冲突仍显式报错（W4 禁套娃不变）。
    refs = Array.from(new Set(refs));
    if (typeof summary !== 'string' || summary.length === 0) throw new Error('createBlock: summary required');
    ensureSession(sessionId);
    // 覆盖冲突显式报错（不静默改 coverage、不产生重复块）：并发/重复压缩由上层锁与幂等兜底。
    const marks = refs.map(() => '?').join(',');
    const clash = db.prepare(`SELECT ref, block_id FROM coverage WHERE session_id = ? AND ref IN (${marks})`).all(sessionId, ...refs);
    if (clash.length > 0) {
      const err = new Error(`coverage UNIQUE constraint: ref ${clash[0].ref} already covered by ${clash[0].block_id}`);
      err.code = 'coverage-conflict';
      err.conflicts = clash;
      throw err;
    }
    const blockId = makeBlockId();
    const createdAt = now();
    const summaryTokens = estimateMessageTokens({ role: 'user', content: summary });
    const summaryHash = hashText(summary);
    const startRef = refs[0];
    const endRef = refs[refs.length - 1];
    const resolvedClassKey = classKey || (kind === 'task' && taskId ? `task:${taskId}` : 'nontask');
    db.prepare(
      `INSERT INTO blocks (block_id, session_id, kind, task_id, generation, start_ref, end_ref, refs_json, summary, summary_tokens, summary_hash, status, trigger, created_at, class_key)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
    ).run(blockId, sessionId, kind, taskId, generation, startRef, endRef, JSON.stringify(refs), summary, summaryTokens, summaryHash, trigger ?? null, createdAt, resolvedClassKey);
    const cov = db.prepare('INSERT INTO coverage (session_id, ref, block_id, covered_at) VALUES (?, ?, ?, ?)');
    for (const r of refs) cov.run(sessionId, r, blockId, createdAt);
    db.prepare('INSERT INTO block_events (session_id, block_id, type, payload_json, ts) VALUES (?, ?, ?, ?, ?)')
      .run(sessionId, blockId, 'created', JSON.stringify({ kind, taskId, generation, refs, trigger, classKey: resolvedClassKey }), createdAt);
    return { blockId, refs, summaryTokens, createdAt };
  }

  function createBlock(sessionId, spec) {
    // 已在事务内（compressRange 的原子落账）：直接插入，由外层事务统一提交/回滚。
    if (txDepth > 0) return insertBlock(sessionId, spec);
    return transaction(() => insertBlock(sessionId, spec));
  }

  function createBlockInTx(sessionId, spec) {
    return insertBlock(sessionId, spec);
  }

  function cleanBlock(sessionId, blockId, trigger = null) {
    const r = db.prepare("UPDATE blocks SET status = 'cleaned', cleaned_at = ? WHERE block_id = ? AND session_id = ? AND status = 'active'")
      .run(now(), blockId, sessionId);
    if (Number(r.changes ?? 0) > 0) {
      db.prepare('INSERT INTO block_events (session_id, block_id, type, payload_json, ts) VALUES (?, ?, ?, ?, ?)')
        .run(sessionId, blockId, 'cleaned', JSON.stringify({ trigger }), now());
      return true;
    }
    return false;
  }

  function archiveBlock(sessionId, blockId, trigger = null) {
    const r = db.prepare("UPDATE blocks SET status = 'archived', archived_at = ? WHERE block_id = ? AND session_id = ? AND status = 'active'")
      .run(now(), blockId, sessionId);
    if (Number(r.changes ?? 0) > 0) {
      db.prepare('INSERT INTO block_events (session_id, block_id, type, payload_json, ts) VALUES (?, ?, ?, ?, ?)')
        .run(sessionId, blockId, 'archived', JSON.stringify({ trigger }), now());
      return true;
    }
    return false;
  }

  function markBlockStale(sessionId, blockId, trigger = null) {
    const r = db.prepare("UPDATE blocks SET status = 'stale' WHERE block_id = ? AND session_id = ? AND status = 'active'")
      .run(blockId, sessionId);
    if (Number(r.changes ?? 0) > 0) {
      db.prepare('INSERT INTO block_events (session_id, block_id, type, payload_json, ts) VALUES (?, ?, ?, ?, ?)')
        .run(sessionId, blockId, 'stale', JSON.stringify({ trigger }), now());
      return true;
    }
    return false;
  }

  // G3 对账：块标 stale 时释放它的 coverage（原文重新进上下文，不丢内容）；恢复时重新登记。
  function releaseCoverage(sessionId, blockId) {
    const r = db.prepare('DELETE FROM coverage WHERE session_id = ? AND block_id = ?').run(sessionId, blockId);
    return Number(r.changes ?? 0);
  }

  function reactivateBlock(sessionId, blockId, refs = [], trigger = null) {
    db.exec('BEGIN');
    try {
      for (const ref of refs) {
        db.prepare('INSERT OR IGNORE INTO coverage (session_id, ref, block_id, covered_at) VALUES (?, ?, ?, ?)')
          .run(sessionId, ref, blockId, now());
      }
      const r = db.prepare("UPDATE blocks SET status = 'active' WHERE block_id = ? AND session_id = ? AND status = 'stale'")
        .run(blockId, sessionId);
      if (Number(r.changes ?? 0) > 0) {
        db.prepare('INSERT INTO block_events (session_id, block_id, type, payload_json, ts) VALUES (?, ?, ?, ?, ?)')
          .run(sessionId, blockId, 'reactivated', JSON.stringify({ trigger }), now());
      }
      db.exec('COMMIT');
      return Number(r.changes ?? 0) > 0;
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }

  function setColdPath(sessionId, blockId, coldPath) {
    db.prepare('UPDATE blocks SET cold_path = ? WHERE block_id = ? AND session_id = ?').run(coldPath, blockId, sessionId);
  }

  function clearColdPath(sessionId, blockId) {
    db.prepare('UPDATE blocks SET cold_path = NULL WHERE block_id = ? AND session_id = ?').run(blockId, sessionId);
  }

  function updateSummary(blockId, summary) {
    throw new Error('blocks are write-once: summary cannot be updated');
  }

  function recordRejected(sessionId, detail) {
    db.prepare('INSERT INTO block_events (session_id, block_id, type, payload_json, ts) VALUES (?, NULL, ?, ?, ?)')
      .run(sessionId, 'rejected', JSON.stringify(detail), now());
  }

  function recordCompressionRejected(sessionId, detail) {
    db.prepare('INSERT INTO block_events (session_id, block_id, type, payload_json, ts) VALUES (?, NULL, ?, ?, ?)')
      .run(sessionId, 'compression_rejected', JSON.stringify(detail), now());
  }

  function recordCleanRun(sessionId, kind, detail = null) {
    db.prepare('INSERT INTO clean_runs (session_id, kind, detail_json, ts) VALUES (?, ?, ?, ?)')
      .run(sessionId, kind, detail == null ? null : JSON.stringify(detail), now());
  }

  function setAccount(sessionId, key, value) {
    if (value === null || value === undefined) {
      db.prepare('DELETE FROM accounts WHERE session_id = ? AND key = ?').run(sessionId, key);
      return;
    }
    db.prepare(
      `INSERT INTO accounts (session_id, key, value, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(session_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    ).run(sessionId, key, typeof value === 'string' ? value : JSON.stringify(value), now());
  }

  function getAccount(sessionId, key) {
    const r = db.prepare('SELECT value FROM accounts WHERE session_id = ? AND key = ?').get(sessionId, key);
    return r ? r.value : null;
  }

  function events(sessionId, limit = 100) {
    const rows = sessionId
      ? db.prepare('SELECT * FROM block_events WHERE session_id = ? ORDER BY id DESC LIMIT ?').all(sessionId, limit)
      : db.prepare('SELECT * FROM block_events ORDER BY id DESC LIMIT ?').all(limit);
    return rows.map((r) => {
      let payload = null;
      try { payload = r.payload_json ? JSON.parse(r.payload_json) : null; } catch { payload = null; }
      return { id: r.id, sessionId: r.session_id, blockId: r.block_id, type: r.type, payload, ts: r.ts };
    });
  }

  function stats(sessionId) {
    const one = (sql) => db.prepare(sql).get(sessionId)?.n ?? 0;
    return {
      messages: one('SELECT COUNT(*) AS n FROM messages WHERE session_id = ?'),
      coverage: one('SELECT COUNT(*) AS n FROM coverage WHERE session_id = ?'),
      blocks: one('SELECT COUNT(*) AS n FROM blocks WHERE session_id = ?'),
      activeBlocks: one("SELECT COUNT(*) AS n FROM blocks WHERE session_id = ? AND status = 'active'"),
      cleanRuns: one('SELECT COUNT(*) AS n FROM clean_runs WHERE session_id = ?'),
    };
  }

  // ---- P1: task links / attribution ----
  function getTaskLink(sessionId, taskId) {
    const r = db.prepare('SELECT * FROM task_links WHERE session_id = ? AND task_id = ?').get(sessionId, taskId);
    return r ? mapTaskLink(r) : null;
  }

  function setTaskLink(sessionId, taskId, patch = {}) {
    const cur = getTaskLink(sessionId, taskId);
    const next = {
      firstRef: patch.firstRef ?? cur?.firstRef ?? null,
      lastRef: patch.lastRef ?? cur?.lastRef ?? null,
      state: patch.state ?? cur?.state ?? 'open',
    };
    db.prepare(
      `INSERT INTO task_links (session_id, task_id, first_ref, last_ref, state, updated_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(session_id, task_id) DO UPDATE SET
         first_ref = excluded.first_ref, last_ref = excluded.last_ref,
         state = excluded.state, updated_at = excluded.updated_at`,
    ).run(sessionId, taskId, next.firstRef, next.lastRef, next.state, now());
    return getTaskLink(sessionId, taskId);
  }

  function listTaskLinksByTask(taskId) {
    return db.prepare('SELECT * FROM task_links WHERE task_id = ? ORDER BY updated_at ASC').all(taskId).map(mapTaskLink);
  }

  function listTaskLinksBySession(sessionId) {
    return db.prepare('SELECT * FROM task_links WHERE session_id = ? ORDER BY updated_at ASC').all(sessionId).map(mapTaskLink);
  }

  function listAllSessions() {
    return db.prepare('SELECT session_id FROM sessions ORDER BY updated_at ASC').all().map((r) => r.session_id);
  }

  function setMessageTask(sessionId, ref, taskId, attribution = null) {
    db.prepare('UPDATE messages SET task_id = ?, attribution = ? WHERE session_id = ? AND ref = ?')
      .run(taskId, attribution, sessionId, ref);
  }

  function messagesOf(sessionId) {
    return db.prepare('SELECT ref, seq, role, task_id, attribution FROM messages WHERE session_id = ? ORDER BY seq ASC')
      .all(sessionId)
      .map((r) => ({ ref: r.ref, seq: r.seq, role: r.role, taskId: r.task_id, attribution: r.attribution }));
  }

  function messageByRef(sessionId, ref) {
    const r = db.prepare('SELECT ref, seq, role, task_id, attribution FROM messages WHERE session_id = ? AND ref = ?').get(sessionId, ref);
    return r ? { ref: r.ref, seq: r.seq, role: r.role, taskId: r.task_id, attribution: r.attribution } : null;
  }

  function listAllBlocks(statuses = null) {
    if (!statuses || statuses.length === 0) {
      return db.prepare('SELECT * FROM blocks ORDER BY created_at ASC, block_id ASC').all().map(mapBlockRow);
    }
    const marks = statuses.map(() => '?').join(',');
    return db.prepare(`SELECT * FROM blocks WHERE status IN (${marks}) ORDER BY created_at ASC, block_id ASC`)
      .all(...statuses).map(mapBlockRow);
  }

  function blocksOfTask(taskId, statuses = null) {
    if (!statuses || statuses.length === 0) {
      return db.prepare("SELECT * FROM blocks WHERE kind = 'task' AND task_id = ? ORDER BY created_at ASC, block_id ASC")
        .all(taskId).map(mapBlockRow);
    }
    const marks = statuses.map(() => '?').join(',');
    return db.prepare(`SELECT * FROM blocks WHERE kind = 'task' AND task_id = ? AND status IN (${marks}) ORDER BY created_at ASC, block_id ASC`)
      .all(taskId, ...statuses).map(mapBlockRow);
  }

  function uncapturedCacheRows() {
    // 已清理/归档但还没有冷区文件的块
    return db.prepare("SELECT * FROM blocks WHERE status IN ('cleaned','archived') AND (cold_path IS NULL OR cold_path = '') ORDER BY created_at ASC")
      .all().map(mapBlockRow);
  }

  function allCachedRows() {
    return db.prepare("SELECT * FROM blocks WHERE cold_path IS NOT NULL AND cold_path != '' ORDER BY created_at ASC")
      .all().map(mapBlockRow);
  }

  function countPendingMessagesByTask(sessionId, taskId) {
    // 该会话里已归属该任务但尚未被任何块覆盖的原始消息 ref
    const rows = db.prepare(
      `SELECT m.ref FROM messages m
       LEFT JOIN coverage c ON c.session_id = m.session_id AND c.ref = m.ref
       WHERE m.session_id = ? AND m.task_id = ? AND c.ref IS NULL
       ORDER BY m.seq ASC`,
    ).all(sessionId, taskId);
    return rows.map((r) => r.ref);
  }

  return {
    db, close: () => db.close(), ensureSession, updateSessionFileHash, ingestMessages, coveredRefs,
    activeBlocks, blocksOf, blockById, createBlock, createBlockInTx, transaction, cleanBlock, archiveBlock, markBlockStale,
    releaseCoverage, reactivateBlock,
    setColdPath, clearColdPath, updateSummary, recordRejected, recordCompressionRejected, recordCleanRun,
    setAccount, getAccount, events, stats,
    getTaskLink, setTaskLink, listTaskLinksByTask, listTaskLinksBySession, listAllSessions,
    setMessageTask, messagesOf, messageByRef, listAllBlocks, blocksOfTask, uncapturedCacheRows,
    allCachedRows, countPendingMessagesByTask,
  };
}
