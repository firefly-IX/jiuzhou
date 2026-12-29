// protocol.js — 协议适配（T012）：chat/completions messages、responses input（数组/字符串）、anthropic messages。
// 内部一律用 messages 形态；非 message 条目（function_call/function_call_output/reasoning 等）用 __rawItem 保留原项。
import { textOfContent } from './refs.js';

export function extractBodyMessages(body) {
  if (!body || typeof body !== 'object') return null;
  if (Array.isArray(body.messages)) return { protocol: 'messages', messages: body.messages };
  if (Array.isArray(body.input)) {
    const messages = body.input.map((item) => {
      if (item && typeof item === 'object' && typeof item.role === 'string') return { ...item, __origItem: item };
      return { role: 'raw', content: '', __rawItem: item === undefined ? null : item };
    });
    return { protocol: 'responses-input', messages };
  }
  if (typeof body.input === 'string') {
    return {
      protocol: 'responses-input',
      messages: [{ role: 'user', content: body.input, __inputString: true }],
    };
  }
  return null;
}

function stripTransientMessages(body) {
  // T023-D1：intercept 为 preflight 临时注入顶层 messages；出站写回时绝不把它带给上游。
  if (!body || typeof body !== 'object' || !Object.hasOwn(body, 'messages')) return body;
  const { messages: _transient, ...rest } = body;
  return rest;
}

export function writeBackMessages(body, messages, adapter) {
  if (!adapter || adapter.protocol !== 'responses-input') return { ...body, messages };
  // 未改变：原样返回 body（避免把字符串 input 改写为数组、避免无谓改动）；
  // 但若 body 带临时 messages 必须剥离（没有 messages 时返回同一引用，保持既有 identity 契约）。
  if (typeof body.input === 'string' && messages.length === 1 && messages[0]?.__inputString && messages[0].content === body.input) {
    return stripTransientMessages(body);
  }
  if (Array.isArray(body.input) && messages.length === body.input.length
    && messages.every((m, i) => m && (m.__origItem === body.input[i] || m.__rawItem === body.input[i]))) {
    return stripTransientMessages(body);
  }
  const input = [];
  for (const m of messages) {
    if (!m || typeof m !== 'object') { input.push({ type: 'message', role: 'user', content: [{ type: 'input_text', text: String(m ?? '') }] }); continue; }
    if (m.__rawItem !== undefined) { input.push(m.__rawItem); continue; }
    if (m.__origItem !== undefined) { input.push(m.__origItem); continue; }
    if (m.__inputString && typeof m.content === 'string') {
      input.push({ type: 'message', role: 'user', content: [{ type: 'input_text', text: m.content }] });
      continue;
    }
    // 插件注入消息（块摘要/指针/重载/原文回注）→ responses message item
    input.push({
      type: 'message',
      role: typeof m.role === 'string' ? m.role : 'user',
      content: [{ type: 'input_text', text: textOfContent(m.content) }],
    });
  }
  return { ...stripTransientMessages(body), input };
}
