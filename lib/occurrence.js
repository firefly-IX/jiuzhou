// occurrence.js — T028：从本地 DSH 会话日志（session.v4.jsonl.zstd）读取事件 seq，
// 把当前请求中的消息映射到日志里的 occurrence（同一内容出现多次时也能区分）。
// 设计：只读日志，不写插件账本；映射失败/日志缺失时静默回落内容哈希（refOf 行为不变）。
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import zlib from 'node:zlib';
import { attachOccurrence, textOfContent } from './refs.js';

const MESSAGE_EVENTS = new Set(['user/message', 'system/message', 'developer/message', 'assistant/message', 'tool/result']);
const CACHE_LIMIT = 8;
const logCache = new Map(); // sessionId -> { path, mtimeMs, size, entries }

function stableStringify(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return '[' + v.map(stableStringify).join(',') + ']';
  const keys = Object.keys(v).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + stableStringify(v[k])).join(',') + '}';
}

function sessionsRootOf(cfg) {
  if (cfg && typeof cfg.sessionsRoot === 'string' && cfg.sessionsRoot.trim() !== '') return cfg.sessionsRoot;
  const home = process.env.DSH_HOME || join(process.env.USERPROFILE || process.env.HOME || homedir(), '.dsh');
  return join(home, 'sessions');
}

function findSessionLog(sessionId, cfg) {
  if (!sessionId || typeof sessionId !== 'string') return null;
  const root = sessionsRootOf(cfg);
  if (!existsSync(root)) return null;
  const candidates = [];
  const direct = join(root, sessionId);
  candidates.push(direct);
  try {
    for (const ent of readdirSync(root, { withFileTypes: true })) {
      if (ent.isDirectory() && ent.name !== sessionId) candidates.push(join(root, ent.name, sessionId));
    }
  } catch { /* ignore */ }
  for (const dir of candidates) {
    for (const name of ['session.v4.jsonl.zstd', 'session.v4.jsonl']) {
      const p = join(dir, name);
      if (existsSync(p)) return p;
    }
  }
  return null;
}

function extractEventMessage(ev) {
  if (!ev || !MESSAGE_EVENTS.has(ev.type)) return null;
  if (ev.surfaceOp && ev.surfaceOp !== 'append') return null;
  const data = ev.data;
  if (!data || typeof data !== 'object') return null;
  if (ev.type === 'user/message') return data.role ? data : (data.message ?? null);
  const msg = data.message;
  return msg && typeof msg === 'object' ? msg : null;
}

function normArgs(a) {
  if (a === undefined) return null;
  if (typeof a === 'string') return a;
  try { return stableStringify(a); } catch { return String(a); }
}

function collectCalls(msg) {
  const out = [];
  if (Array.isArray(msg.tool_calls)) {
    for (const tc of msg.tool_calls) {
      if (!tc || typeof tc !== 'object') continue;
      if (tc.function && typeof tc.function === 'object') {
        out.push({ id: tc.id ?? null, name: tc.function.name ?? null, arguments: normArgs(tc.function.arguments) });
      } else {
        out.push({ id: tc.id ?? null, name: tc.name ?? null, arguments: normArgs(tc.arguments ?? tc.input) });
      }
    }
  }
  if (Array.isArray(msg.content)) {
    for (const p of msg.content) {
      if (!p || typeof p !== 'object') continue;
      if (p.type === 'tool-call' || p.type === 'tool_use' || p.type === 'function_call') {
        out.push({
          id: p.id ?? p.callId ?? null,
          name: p.name ?? p.function?.name ?? null,
          arguments: normArgs(p.arguments ?? p.input ?? p.function?.arguments),
        });
      }
    }
  }
  if (msg.function_call && typeof msg.function_call === 'object') {
    out.push({ id: msg.function_call.id ?? null, name: msg.function_call.name ?? null, arguments: normArgs(msg.function_call.arguments) });
  }
  return out;
}

function collectToolCallIds(msg) {
  const ids = [];
  const add = (x) => { if (x != null && !ids.includes(String(x))) ids.push(String(x)); };
  add(msg.tool_call_id);
  add(msg.toolCallId);
  if (Array.isArray(msg.content)) {
    for (const p of msg.content) {
      if (p && typeof p === 'object' && p.type === 'tool_result') add(p.tool_use_id ?? p.toolUseId);
    }
  }
  return ids;
}

function textForSignature(msg) {
  const c = msg?.content;
  if (msg?.role !== 'assistant') return textOfContent(c);
  if (typeof c === 'string') return c;
  if (!Array.isArray(c)) return '';
  let text = '';
  for (const p of c) {
    if (typeof p === 'string') { text += p; continue; }
    if (!p || typeof p !== 'object') continue;
    const t = p.type;
    if ((t === 'text' || t === 'input_text' || t === 'output_text') && typeof p.text === 'string') text += p.text;
    else if (t === 'image' || t === 'input_image' || t === 'image_url' || p.image_url) text += textOfContent([p]);
  }
  return text;
}

export function signatureOfMessage(msg) {
  if (!msg || typeof msg !== 'object') return null;
  const role = typeof msg.role === 'string' ? msg.role : 'unknown';
  const payload = {
    role,
    text: textForSignature(msg),
    name: msg.name ?? null,
    toolCallIds: collectToolCallIds(msg),
    calls: collectCalls(msg),
  };
  return createHash('sha256').update(stableStringify(payload)).digest('hex');
}

function readEntries(path) {
  const st = statSync(path);
  const cached = logCache.get(path);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) return cached.entries;
  let text;
  if (path.endsWith('.zstd')) {
    const raw = readFileSync(path);
    text = zlib.zstdDecompressSync(raw).toString('utf8');
  } else {
    text = readFileSync(path, 'utf8');
  }
  const entries = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let ev;
    try { ev = JSON.parse(line); } catch { continue; }
    if (!ev || typeof ev.seq !== 'number') continue;
    const msg = extractEventMessage(ev);
    if (!msg) continue;
    const sig = signatureOfMessage(msg);
    if (!sig) continue;
    entries.push({ seq: ev.seq, sig, role: msg.role });
  }
  logCache.set(path, { path, mtimeMs: st.mtimeMs, size: st.size, entries });
  while (logCache.size > CACHE_LIMIT) logCache.delete(logCache.keys().next().value);
  return entries;
}

export function resetOccurrenceCache() {
  logCache.clear();
}

// 返回 { mapped, total, logPath, error }；不抛错（插件主流程 fail-safe 回落内容哈希）。
export function annotateOccurrences(sessionId, messages, cfg = null) {
  const result = { mapped: 0, total: Array.isArray(messages) ? messages.length : 0, logPath: null, error: null };
  if (!sessionId || !Array.isArray(messages) || messages.length === 0) return result;
  try {
    const path = findSessionLog(sessionId, cfg);
    if (!path) return result;
    result.logPath = path;
    const entries = readEntries(path);
    if (entries.length === 0) return result;

    const positions = new Map();
    for (let i = 0; i < entries.length; i++) {
      const s = entries[i].sig;
      let arr = positions.get(s);
      if (!arr) { arr = []; positions.set(s, arr); }
      arr.push(i);
    }

    // 从请求尾部向前对齐（上下文一般保留尾部；尾部相同内容映射到日志中最新出现的位置）。
    let j = entries.length - 1;
    for (let i = messages.length - 1; i >= 0; i--) {
      const msg = messages[i];
      const sig = signatureOfMessage(msg);
      if (!sig) continue;
      const arr = positions.get(sig);
      if (!arr || arr.length === 0) continue;
      let lo = 0, hi = arr.length - 1, pos = -1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (arr[mid] <= j) { pos = arr[mid]; lo = mid + 1; } else hi = mid - 1;
      }
      if (pos < 0) continue;
      attachOccurrence(msg, entries[pos].seq);
      result.mapped += 1;
      j = pos - 1;
    }
  } catch (e) {
    result.error = e && e.message ? e.message : String(e);
  }
  return result;
}