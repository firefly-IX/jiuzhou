// estimator.js — chars/1.6 估算（v2 §5.2；预留 25% + 0.923 软阈值双缓冲吸收误差）
import { textOfContent } from './refs.js';

function safeJson(v) {
  try { return JSON.stringify(v ?? null); } catch { return ''; }
}

export function messageProjectionText(msg) {
  let text = textOfContent(msg?.content);
  if (Array.isArray(msg?.tool_calls) && msg.tool_calls.length > 0) text += safeJson(msg.tool_calls);
  if (msg?.function_call && typeof msg.function_call === 'object') text += safeJson(msg.function_call);
  return text;
}

export function estimateMessageTokens(msg) {
  const text = messageProjectionText(msg);
  return Math.ceil(text.length / 1.6) + 4; // 每条消息固定开销 4 token（角色/结构）
}

export function estimateMessagesTokens(messages) {
  let total = 0;
  for (const m of Array.isArray(messages) ? messages : []) {
    total += estimateMessageTokens(m);
  }
  return total;
}

export function estimateBodyTokens(body) {
  if (!body || typeof body !== 'object') return 0;
  if (Array.isArray(body.messages)) return estimateMessagesTokens(body.messages);
  if (Array.isArray(body.input)) return estimateMessagesTokens(body.input);
  return 0;
}

// 顶层非 messages 段也会占窗口：anthropic system、responses instructions、各协议 tools/tool_choice。
// 纯 chat 且无 tools 的请求保持 0，不改变既有阈值口径。
export function estimateBodyOverhead(body) {
  if (!body || typeof body !== 'object') return 0;
  let total = 0;
  if (typeof body.system === 'string' && body.system.length > 0) {
    total += estimateMessageTokens({ role: 'system', content: body.system });
  } else if (Array.isArray(body.system) && body.system.length > 0) {
    total += estimateMessageTokens({ role: 'system', content: body.system });
  }
  if (typeof body.instructions === 'string' && body.instructions.length > 0) {
    total += estimateMessageTokens({ role: 'system', content: body.instructions });
  }
  if (Array.isArray(body.tools) && body.tools.length > 0) {
    total += Math.ceil(safeJson(body.tools).length / 1.6);
  } else if (body.tools && typeof body.tools === 'object' && !Array.isArray(body.tools) && Object.keys(body.tools).length > 0) {
    total += Math.ceil(safeJson(body.tools).length / 1.6);
  }
  if (body.tool_choice && typeof body.tool_choice === 'object') {
    total += Math.ceil(safeJson(body.tool_choice).length / 1.6);
  }
  return total;
}

// ---- G3：与 dsh-selective-trim 共享的过闸估算口径（v2 §5.2）----
// 过闸只看会话正文体量：user/message、assistant/message、tool/result 的 text+thinking 字数 / 1.6 四舍五入。
// budget gate 仍用上面的逐条 ceil(c/1.6)+4（含每条固定开销，保守）。
export function estimateCharsTokens(totalChars) {
  return Math.round((Number(totalChars) || 0) / 1.6);
}

export function charsOfEvents(events) {
  let chars = 0;
  for (const e of Array.isArray(events) ? events : []) {
    if (!e || typeof e !== 'object') continue;
    if (e.type !== 'user/message' && e.type !== 'assistant/message' && e.type !== 'tool/result') continue;
    const msg = e.data && (e.data.message || e.data);
    const c = msg && msg.content;
    if (!Array.isArray(c)) continue;
    for (const b of c) {
      if (!b || typeof b !== 'object') continue;
      if (typeof b.text === 'string') chars += b.text.length;
      if (typeof b.thinking === 'string') chars += b.thinking.length;
    }
  }
  return chars;
}

export function estimateEventsTokens(events) {
  return estimateCharsTokens(charsOfEvents(events));
}
