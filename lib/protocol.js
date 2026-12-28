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

export function writeBackMessages(body, messages, adapter) {
  if (!adapter || adapter.protocol !== 'responses-input') return { ...body, messages };
  // 未改变：原样返回 body（避免把字符串 input 改写为数组、避免无谓改动）
  if (typeof body.input === 'string' && messages.length === 1 && messages[0]?.__inputString && messages[0].content === body.input) {
    return body;
  }
  if (Array.isArray(body.input) && messages.length === body.input.length
    && messages.every((m, i) => m && (m.__origItem === body.input[i] || m.__rawItem === body.input[i]))) {
    return body;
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
  return { ...body, input };
}
