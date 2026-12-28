// summarizer.js — 真模型摘要器：同会话模型（同 url/model/headers）+ 现有 bili 压缩提示词 + 长度预算。
// 不发往别处：复用拦截前捕获的 pristineFetch，避免递归进本插件；不落盘任何 header/凭据。
import { COMPRESS_PHILOSOPHY, HOW_TO_COMPRESS_RULES, WHEN_NOT_TO_COMPRESS } from './prompts.js';

const MIN_SUMMARY_CHARS = 50;

export function summaryLengthBudgetClause(budgetChars) {
  if (!(budgetChars > 0) || budgetChars < MIN_SUMMARY_CHARS) return '';
  return `\n\nLENGTH BUDGET: Your ENTIRE response must be AT MOST ${budgetChars} characters total — longer output is rejected by the pipeline. Be dense: compact bullets, no filler or repetition.`;
}

export function buildSummarySystemPrompt({ budgetTokens, startRef = '?', endRef = '?', charsPerToken = 1.6 } = {}) {
  const charBudget = budgetTokens > 0 ? Math.floor(budgetTokens * charsPerToken) : 0;
  return [
    COMPRESS_PHILOSOPHY,
    WHEN_NOT_TO_COMPRESS,
    HOW_TO_COMPRESS_RULES,
    `TASK: The conversation segment below (messages ${startRef}–${endRef}) must be compressed because the session context exceeds the current model's window. Write a tier-1 compression summary of the segment following every rule above. Output ONLY the summary text — no preamble, no closing remarks, no tool calls.${summaryLengthBudgetClause(charBudget)}`,
  ].join('\n\n');
}

export function formatSegment(texts) {
  return texts.map((t, i) => `--- message #${i + 1} (${t.role || 'unknown'}) ---\n${t.text ?? ''}`).join('\n');
}

function protocolOf(url) {
  let pathname = '';
  try { pathname = new URL(url).pathname; } catch { pathname = String(url); }
  if (/\/chat\/completions$/.test(pathname) || /\/completions$/.test(pathname)) return 'chat';
  if (/\/responses$/.test(pathname)) return 'responses';
  if (/\/messages$/.test(pathname)) return 'anthropic';
  return 'chat';
}

const DROP_HEADERS = new Set(['content-length', 'host', 'connection', 'transfer-encoding', 'accept-encoding', 'content-type']);

export function sanitizeHeaders(headers) {
  const out = { 'content-type': 'application/json' };
  const h = headers instanceof Headers ? Object.fromEntries(headers.entries())
    : (Array.isArray(headers) ? Object.fromEntries(headers) : (headers || {}));
  for (const [k, v] of Object.entries(h)) {
    const lk = String(k).toLowerCase();
    if (DROP_HEADERS.has(lk)) continue;
    out[k] = v;
  }
  return out;
}

export function buildSummaryPayload({ protocol, model, system, user, maxTokens }) {
  const max = Math.max(64, Math.min(32768, Number(maxTokens) || 512));
  if (protocol === 'responses') {
    return { model, input: [{ role: 'system', content: system }, { role: 'user', content: user }], max_output_tokens: max, stream: false };
  }
  if (protocol === 'anthropic') {
    return { model, system, messages: [{ role: 'user', content: user }], max_tokens: max, stream: false };
  }
  return { model, messages: [{ role: 'system', content: system }, { role: 'user', content: user }], max_tokens: max, stream: false };
}

function contentToText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((p) => (typeof p === 'string' ? p : (p && typeof p.text === 'string' ? p.text : ''))).join('');
  }
  return '';
}

export function extractSummaryText(protocol, body) {
  if (!body || typeof body !== 'object') return '';
  if (protocol === 'anthropic') {
    if (Array.isArray(body.content)) {
      return body.content.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('');
    }
    return '';
  }
  if (protocol === 'responses') {
    if (typeof body.output_text === 'string' && body.output_text) return body.output_text;
    if (Array.isArray(body.output)) {
      const parts = [];
      for (const item of body.output) {
        if (!item) continue;
        if (typeof item.text === 'string') parts.push(item.text);
        if (Array.isArray(item.content)) {
          for (const c of item.content) {
            if (c && typeof c.text === 'string') parts.push(c.text);
          }
        }
      }
      return parts.join('');
    }
    return '';
  }
  const msg = body.choices?.[0]?.message;
  if (msg) {
    if (typeof msg.content === 'string' && msg.content) return msg.content;
    if (Array.isArray(msg.content)) return contentToText(msg.content);
  }
  if (typeof body.choices?.[0]?.text === 'string') return body.choices[0].text;
  return '';
}

// T012：流式/SSE 响应解析（summarizer 请求带 stream:false，但部分端点仍可能回 SSE）。
export function parseSseSummary(protocol, rawText) {
  const parts = [];
  let sawDone = false;
  for (const line of String(rawText).split(/\r?\n/)) {
    const m = /^data:\s?(.*)$/.exec(line);
    if (!m) continue;
    const data = m[1].trim();
    if (!data) continue;
    if (data === '[DONE]') { sawDone = true; continue; }
    let obj;
    try { obj = JSON.parse(data); } catch { continue; }
    if (!obj || typeof obj !== 'object') continue;
    if (protocol === 'anthropic') {
      if (typeof obj.delta === 'string') parts.push(obj.delta);
      else if (obj.delta && typeof obj.delta.text === 'string') parts.push(obj.delta.text);
      else if (obj.content_block && typeof obj.content_block.text === 'string') parts.push(obj.content_block.text);
      else if (obj.type === 'message' && Array.isArray(obj.content)) parts.push(extractSummaryText('anthropic', obj));
    } else if (protocol === 'responses') {
      if (obj.type === 'response.output_text.delta' && typeof obj.delta === 'string') parts.push(obj.delta);
      else if (typeof obj.delta === 'string' && /output_text/.test(String(obj.type || ''))) parts.push(obj.delta);
      else if (obj.response && typeof obj.response.output_text === 'string') parts.push(obj.response.output_text);
      else if (obj.response && Array.isArray(obj.response.output)) parts.push(extractSummaryText('responses', obj.response));
      else if (typeof obj.output_text === 'string') parts.push(obj.output_text);
    } else {
      const choice = Array.isArray(obj.choices) ? obj.choices[0] : null;
      if (choice) {
        if (choice.delta && typeof choice.delta.content === 'string') parts.push(choice.delta.content);
        else if (choice.message && typeof choice.message.content === 'string') parts.push(choice.message.content);
        else if (typeof choice.text === 'string') parts.push(choice.text);
      }
    }
  }
  return { text: parts.join(''), sawDone };
}

export const MAX_SUMMARY_RESPONSE_CHARS = 2_000_000;

// 同会话摘要器：url/model/headers 取自本次被拦截请求（仅内存使用）；pristineFetch 为拦截前的原生 fetch。
export function createSameSessionSummarizer({ url, model, headers = {}, pristineFetch, cfg = {}, fetchImpl } = {}) {
  const f = fetchImpl || pristineFetch;
  const protocol = protocolOf(url);
  return async function sameSessionSummarizer({ texts, budgetTokens }) {
    if (typeof f !== 'function' || !url || !model) throw new Error('same-session summarizer: missing url/model/fetch');
    const system = buildSummarySystemPrompt({ budgetTokens });
    const user = formatSegment(texts || []);
    const payload = buildSummaryPayload({ protocol, model, system, user, maxTokens: Math.max(256, Math.ceil((Number(budgetTokens) || 0) * 1.5)) });
    const timeoutMs = Number(cfg.summaryTimeoutMs) || 60000;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    let res;
    try {
      res = await f(url, { method: 'POST', headers: sanitizeHeaders(headers), body: JSON.stringify(payload), signal: ctrl.signal });
    } finally {
      clearTimeout(timer);
    }
    if (!res || !res.ok) {
      const status = res?.status ?? 'no-response';
      throw new Error(`summary request failed: HTTP ${status}`);
    }
    const contentType = String(res.headers?.get?.('content-type') || '').toLowerCase();
    let raw;
    try {
      raw = await res.text();
    } catch {
      throw new Error('summary response body could not be read');
    }
    if (typeof raw !== 'string') throw new Error('summary response body was not text');
    if (raw.length > MAX_SUMMARY_RESPONSE_CHARS) throw new Error('summary response too large');
    let text = '';
    const trimmedRaw = raw.trim();
    if (contentType.includes('text/event-stream') || trimmedRaw.startsWith('data:')) {
      text = parseSseSummary(protocol, raw).text;
    } else {
      let body;
      try {
        body = JSON.parse(raw);
      } catch {
        // 错误信息不回显响应体/header/凭据，避免泄露
        throw new Error('summary response is not valid JSON');
      }
      text = extractSummaryText(protocol, body);
    }
    text = String(text || '').trim();
    if (!text) throw new Error('summary response contained no text');
    return text;
  };
}

// 选择摘要器：显式 cfg.summarizer（测试/自定）优先；否则按本次请求的会话模型动态构造。
export function resolveSummarizer({ cfg, requestCtx, pristineFetch } = {}) {
  if (typeof cfg?.summarizer === 'function') return cfg.summarizer;
  if (requestCtx?.url && requestCtx?.model) {
    return createSameSessionSummarizer({ url: requestCtx.url, model: requestCtx.model, headers: requestCtx.headers, pristineFetch, cfg });
  }
  return undefined;
}
