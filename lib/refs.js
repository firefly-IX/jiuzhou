// refs.js — 消息引用（内容哈希）与块 id
// v2 §2：账本不存原文正文；ref 是每条消息的内容哈希（同容去重、重发同 ref）。
import { createHash, randomBytes } from 'node:crypto';

function imagePartText(p) {
  // 图片不把 base64 原文纳入正文/估算；给稳定短指纹或 URL，确保不同图片可区分。
  const urlText = (u) => (typeof u === 'string' && u.startsWith('data:') ? `data:${hashText(u).slice(0, 16)}` : u);
  if (p.image_url) {
    const u = p.image_url;
    if (typeof u === 'string') return `[image ${urlText(u)}]`;
    if (u && typeof u.url === 'string') return `[image ${urlText(u.url)}]`;
  }
  if (p.type === 'image') {
    const s = p.source;
    if (s && typeof s === 'object') {
      if (typeof s.url === 'string') return `[image ${urlText(s.url)}]`;
      if (typeof s.data === 'string') return `[image data:${s.media_type || ''}:${hashText(s.data).slice(0, 16)}]`;
    }
  }
  return '[image]';
}

export function textOfContent(content) {
  // 兼容：openai chat string/parts、anthropic text/tool_use/tool_result/image、responses input_text/output_text/input_image
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts = [];
    for (const p of content) {
      if (typeof p === 'string') { parts.push(p); continue; }
      if (!p || typeof p !== 'object') continue;
      const t = p.type;
      if ((t === 'text' || t === 'input_text' || t === 'output_text') && typeof p.text === 'string') {
        parts.push(p.text);
      } else if (t === 'tool_use') {
        parts.push(`[tool_use ${p.name || ''}] ${safeJson(p.input)}`);
      } else if (t === 'tool_result') {
        parts.push(textOfContent(p.content));
      } else if (t === 'image' || t === 'input_image' || t === 'image_url' || p.image_url) {
        parts.push(imagePartText(p));
      } else if (t === 'file' || t === 'input_file') {
        const name = p.filename || p.name || p.file_id || (p.file && p.file.name) || '';
        parts.push(`[file ${name}]`);
      }
    }
    // 纯文本 parts 沿用原来的 join('') 以保持历史 ref 兼容
    return parts.join('');
  }
  return '';
}

function safeJson(v) {
  try { return JSON.stringify(v ?? null); } catch { return String(v ?? ''); }
}

function stableStringify(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return '[' + v.map(stableStringify).join(',') + ']';
  const keys = Object.keys(v).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + stableStringify(v[k])).join(',') + '}';
}

function normalizeToolCalls(toolCalls) {
  if (!Array.isArray(toolCalls)) return toolCalls;
  return toolCalls.map((tc) => {
    if (!tc || typeof tc !== 'object') return tc;
    const o = {};
    if (tc.id !== undefined) o.id = tc.id;
    if (tc.type !== undefined) o.type = tc.type;
    if (tc.function && typeof tc.function === 'object') {
      o.function = { name: tc.function.name ?? null, arguments: tc.function.arguments ?? null };
    } else if (tc.name !== undefined || tc.arguments !== undefined) {
      o.name = tc.name ?? null;
      o.arguments = tc.arguments ?? null;
    } else if (tc.input !== undefined) {
      o.name = tc.name ?? null;
      o.input = tc.input;
    }
    return o;
  });
}

export function canonicalMessage(msg) {
  // 稳定规范化：role + 文本投影 + 工具调用/工具结果标识（T012：修复只有 tool_calls 的消息撞 ref）。
  // 纯文本消息仍输出 {role, text}，历史 ref 不变。
  const m = msg || {};
  const role = typeof m.role === 'string' ? m.role : 'unknown';
  const text = textOfContent(m.content);
  const extra = {};
  if (m.__rawItem !== undefined) extra.raw = m.__rawItem;
  if (Array.isArray(m.tool_calls) && m.tool_calls.length > 0) extra.toolCalls = normalizeToolCalls(m.tool_calls);
  if (m.function_call && typeof m.function_call === 'object') {
    extra.functionCall = { name: m.function_call.name ?? null, arguments: m.function_call.arguments ?? null };
  }
  if (m.tool_call_id != null) extra.toolCallId = m.tool_call_id;
  if (m.name != null) extra.name = m.name;
  if (Object.keys(extra).length === 0) return JSON.stringify({ role, text });
  // raw item 用稳定排序序列化，避免键序不同导致同项不同 ref
  const raw = extra.raw !== undefined ? stableStringify(extra.raw) : undefined;
  const merged = { role, text };
  if (raw !== undefined) merged.raw = '__RAW__' + raw;
  if (extra.toolCalls !== undefined) merged.toolCalls = extra.toolCalls;
  if (extra.functionCall !== undefined) merged.functionCall = extra.functionCall;
  if (extra.toolCallId !== undefined) merged.toolCallId = extra.toolCallId;
  if (extra.name !== undefined) merged.name = extra.name;
  return JSON.stringify(merged);
}

// T028：occurrence 身份（本地会话日志 event.seq）与内容哈希分离。
// - contentRefOf(msg)：纯内容哈希（历史 ref 兼容，哈希仅作佐证/旧账本回落）。
// - refOf(msg)：若消息已由 occurrence.js 关联到本地日志事件，则返回 `occ:<seq>:<contentRef>`；
//   同一内容消息在不同事件出现时拥有独立身份；未关联（合成消息/无日志）时保持原内容哈希。
const OCCURRENCES = new WeakMap();

export function attachOccurrence(msg, seq) {
  if (!msg || typeof msg !== 'object') return false;
  const n = Number(seq);
  if (!Number.isFinite(n) || n < 0) return false;
  OCCURRENCES.set(msg, { seq: Math.trunc(n) });
  return true;
}

export function occurrenceOf(msg) {
  return msg && typeof msg === 'object' ? (OCCURRENCES.get(msg) ?? null) : null;
}

export function contentRefOf(msg) {
  return createHash('sha256').update(canonicalMessage(msg)).digest('hex');
}

export function isOccurrenceRef(ref) {
  return typeof ref === 'string' && ref.startsWith('occ:');
}

export function refOf(msg) {
  const base = contentRefOf(msg);
  const occ = occurrenceOf(msg);
  return occ ? `occ:${occ.seq}:${base}` : base;
}

export function refOfCanonical(canonical) {
  return createHash('sha256').update(canonical).digest('hex');
}

export function blockId() {
  return 'blk-' + randomBytes(6).toString('hex');
}

export function hashText(text) {
  return createHash('sha256').update(text).digest('hex');
}
