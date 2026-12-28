// cache.js — 缓存区（v2 §4）：永不注入；任务关闭/非任务归档时写入；留 7 天；可检索、可一次性重载；到期删内容留元数据。
import { mkdirSync, writeFileSync, readFileSync, existsSync, statSync, unlinkSync, readdirSync, renameSync } from 'node:fs';
import { join, dirname, resolve, sep } from 'node:path';
import { randomBytes } from 'node:crypto';
import { hashText } from './refs.js';

export const DAY_MS = 86400000;

const RESERVED_WIN = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

// T012：会话/块 id 来自请求头或账本，不能直接当目录名：
// - '..' / '.' / 以点开头、Windows 保留名、尾点空格、超长、含分隔符/控制字符 → 统一哈希成 h-<sha256前24>；
// - 普通短 id（s1 / blk-xxx / 字母数字._-）保持可读原样。
export function safePart(x) {
  const s = String(x ?? '');
  if (s.length > 0 && s.length <= 64 && /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(s)
      && !RESERVED_WIN.test(s) && !s.endsWith('.') && !s.endsWith(' ')) {
    return s;
  }
  return 'h-' + hashText(s).slice(0, 24);
}

export function cacheRoot(dataRoot) {
  return join(dataRoot, 'cache');
}

export function cacheFilePath(dataRoot, sessionId, blockId) {
  return join(cacheRoot(dataRoot), safePart(sessionId), safePart(blockId) + '.json');
}

export function retentionDaysOf(cfg = {}) {
  const n = Number(cfg.cacheRetentionDays ?? cfg.taskBlockColdRetentionDays ?? cfg.sweepArchiveDays ?? 7);
  return Number.isFinite(n) && n >= 0 ? n : 7;
}

// 只允许 dataRoot/cache/ 内的相对 cold_path；越界/绝对/含 .. 的（账本被篡改）返回 null。
export function resolveCachePath(dataRoot, coldPath) {
  if (!coldPath || typeof coldPath !== 'string') return null;
  const root = resolve(cacheRoot(dataRoot));
  const abs = resolve(dataRoot, coldPath);
  if (abs !== root && !abs.startsWith(root + sep)) return null;
  return abs;
}

// 写缓存文件（临时文件 + rename 原子落盘）；返回相对 dataRoot 的路径（存 blocks.cold_path）
export function writeCacheEntry(dataRoot, block, cfg = {}, now = Date.now()) {
  const retentionDays = retentionDaysOf(cfg);
  const rel = join('cache', safePart(block.sessionId), safePart(block.blockId) + '.json');
  const file = join(dataRoot, rel);
  mkdirSync(dirname(file), { recursive: true });
  const payload = {
    v: 1,
    blockId: block.blockId,
    sessionId: block.sessionId,
    kind: block.kind,
    taskId: block.taskId ?? null,
    generation: block.generation ?? 0,
    startRef: block.startRef,
    endRef: block.endRef,
    refs: block.refs,
    summary: block.summary,
    summaryHash: block.summaryHash,
    createdAt: block.createdAt,
    cleanedAt: block.cleanedAt ?? null,
    archivedAt: block.archivedAt ?? null,
    trigger: block.trigger ?? null,
    cacheWrittenAt: now,
    expiresAt: now + retentionDays * DAY_MS,
  };
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  try {
    writeFileSync(tmp, JSON.stringify(payload), 'utf8');
    renameSync(tmp, file);
  } catch (e) {
    try { if (existsSync(tmp)) unlinkSync(tmp); } catch { /* ignore */ }
    throw e;
  }
  return rel;
}

function readPayload(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

// 检索缓存区（元数据 + 摘要）。过期条目仅返回元数据（expired=true，无摘要）。
export function cacheSearch(dataRoot, ledger, query = '', { now = Date.now(), limit = 25, sessionId = null } = {}) {
  const q = String(query ?? '').trim().toLowerCase();
  const statuses = ['cleaned', 'archived', 'stale'];
  const rows = ledger.listAllBlocks(statuses).filter((b) => b.coldPath && (!sessionId || b.sessionId === sessionId));
  const out = [];
  for (const b of rows) {
    const file = resolveCachePath(dataRoot, b.coldPath);
    const exists = file ? existsSync(file) : false;
    const payload = exists ? readPayload(file) : null;
    const base = payload?.cacheWrittenAt ?? b.archivedAt ?? b.cleanedAt ?? b.createdAt;
    const expiresAt = payload?.expiresAt ?? (base + retentionDaysOf({}) * DAY_MS);
    const expired = now >= expiresAt || !exists;
    const summary = expired ? null : (payload?.summary ?? b.summary ?? null);
    const hay = `${b.blockId} ${b.taskId ?? ''} ${b.kind} ${summary ?? ''}`.toLowerCase();
    if (q && !hay.includes(q)) continue;
    out.push({
      blockId: b.blockId,
      sessionId: b.sessionId,
      kind: b.kind,
      taskId: b.taskId ?? null,
      createdAt: b.createdAt,
      cleanedAt: b.cleanedAt ?? null,
      archivedAt: b.archivedAt ?? null,
      expiresAt,
      expired,
      sizeBytes: !expired && payload ? Buffer.byteLength(JSON.stringify(payload), 'utf8') : null,
      snippet: summary ? summary.slice(0, 160) : null,
    });
  }
  out.sort((a, b) => b.createdAt - a.createdAt);
  return out.slice(0, limit);
}

// 一次性重载：把摘要挂到 accounts.pending_restore，下一次出站注入一条带标记消息后清除。
// 不改块状态、不写 coverage、不产生新块；仅限 7 天内。
export function cacheRestore({ dataRoot, ledger, sessionId = null, blockId, now = Date.now(), cfg = {} }) {
  if (typeof blockId !== 'string' || !blockId) return { ok: false, reason: 'block-not-found' };
  const row = ledger.blockById(sessionId, blockId);
  if (!row) return { ok: false, reason: 'block-not-found' };
  if (!row.coldPath) return { ok: false, reason: 'no-cache-entry' };
  const file = resolveCachePath(dataRoot, row.coldPath);
  if (!file || !existsSync(file)) return { ok: false, reason: 'cache-file-missing' };
  const payload = readPayload(file);
  if (!payload || typeof payload.summary !== 'string' || (payload.blockId && payload.blockId !== row.blockId)) {
    return { ok: false, reason: 'cache-file-corrupt' };
  }
  const base = payload.cacheWrittenAt ?? row.archivedAt ?? row.cleanedAt ?? row.createdAt;
  const expiresAt = payload.expiresAt ?? (base + retentionDaysOf(cfg) * DAY_MS);
  if (now >= expiresAt) return { ok: false, reason: 'expired', expiresAt };
  ledger.setAccount(row.sessionId, 'pending_restore', JSON.stringify({
    blockId: row.blockId,
    taskId: row.taskId ?? null,
    refs: Array.isArray(payload.refs) ? payload.refs : (Array.isArray(row.refs) ? row.refs : null),
    summary: payload.summary,
    expiresAt,
    restoredAt: now,
  }));
  ledger.db.prepare("INSERT INTO block_events (session_id, block_id, type, payload_json, ts) VALUES (?, ?, 'restore_requested', ?, ?)")
    .run(row.sessionId, row.blockId, JSON.stringify({ expiresAt }), now);
  return { ok: true, blockId: row.blockId, sessionId: row.sessionId, taskId: row.taskId ?? null, expiresAt };
}

// 一次性重载消费（出站确认发送时调用）：清 pending_restore + 记 restored 事件。
export function commitPendingRestore(sessionId, ledger, now = Date.now()) {
  const raw = ledger.getAccount(sessionId, 'pending_restore');
  if (!raw) return null;
  let p = null;
  try { p = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch { p = null; }
  ledger.setAccount(sessionId, 'pending_restore', null);
  if (p && p.blockId) {
    ledger.db.prepare("INSERT INTO block_events (session_id, block_id, type, payload_json, ts) VALUES (?, ?, 'restored', ?, ?)")
      .run(sessionId, p.blockId, JSON.stringify({ once: true, restoredAt: p.restoredAt ?? now }), now);
  }
  return p;
}

// 到期清理：删缓存内容文件、清 cold_path，blocks 元数据行保留（只留摘要哈希/时间/大小）。
export function cachePurge({ dataRoot, ledger, cfg = {}, now = Date.now() }) {
  const retentionDays = retentionDaysOf(cfg);
  const removed = [];
  const kept = [];
  const cached = ledger.allCachedRows();
  for (const row of cached) {
    const base = row.archivedAt ?? row.cleanedAt ?? row.createdAt;
    const file = resolveCachePath(dataRoot, row.coldPath);
    let expiresAt = base + retentionDays * DAY_MS;
    if (file && existsSync(file)) {
      const payload = readPayload(file);
      if (payload?.expiresAt) expiresAt = payload.expiresAt;
    }
    if (now >= expiresAt) {
      try { if (file && existsSync(file)) unlinkSync(file); } catch { /* ignore */ }
      ledger.clearColdPath(row.sessionId, row.blockId);
      ledger.db.prepare("INSERT INTO block_events (session_id, block_id, type, payload_json, ts) VALUES (?, ?, 'cache_expired', ?, ?)")
        .run(row.sessionId, row.blockId, JSON.stringify({ expiresAt }), now);
      removed.push(row.blockId);
    } else {
      kept.push(row.blockId);
    }
  }
  // 孤儿文件：不在账本 cold_path 里的缓存文件，超过保留期（按 mtime）删除
  const root = cacheRoot(dataRoot);
  const liveRel = new Set(cached.map((r) => String(r.coldPath).replace(/\\/g, '/')).filter(Boolean));
  let rootNames = [];
  try { rootNames = existsSync(root) ? readdirSync(root) : []; } catch { rootNames = []; }
  for (const sid of rootNames) {
    const dir = join(root, sid);
    let names = [];
    try { names = readdirSync(dir); } catch { continue; }
    for (const name of names) {
      const rel = `cache/${sid}/${name}`;
      if (liveRel.has(rel)) continue;
      const file = join(dir, name);
      try {
        const st = statSync(file);
        if (!st.isFile()) continue;
        if (now - st.mtimeMs >= retentionDays * DAY_MS) unlinkSync(file);
      } catch { /* ignore */ }
    }
  }
  return { removed, kept };
}
