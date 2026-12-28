// test/helpers.mjs — 测试公用小工具（无外部依赖）
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../lib/config.js';

export function makeTmpRoot(prefix = 'ctxpack-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

export function removeTmpRoot(dir) {
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
}

export function msg(role, text) {
  return { role, content: text };
}

// 生成 n 条消息，每条 chars 长度（内容不同以保证 ref 不同）
export function makeMessages(n, chars = 97, tag = 'm') {
  const out = [];
  for (let i = 0; i < n; i++) {
    const role = i % 2 === 0 ? 'user' : 'assistant';
    const prefix = `${tag}-${i}-`;
    out.push(msg(role, prefix + 'x'.repeat(Math.max(0, chars - prefix.length))));
  }
  return out;
}

export function smallConfig(overrides = {}) {
  return loadConfig({
    enabled: true,
    maxBlockTokens: 200,
    summaryBudgetRatio: 0.1,
    maxSummaryTokens: 30,
    summaryTimeoutMs: 2000,
    ...overrides,
  });
}

export function installFakeUpstream(globalObj, calls) {
  const original = globalObj.fetch;
  globalObj.fetch = async function (input, init) {
    let body = init?.body;
    let url = typeof input === 'string' ? input : input?.url;
    calls.push({ url, method: init?.method || (input?.method ?? 'GET'), body: typeof body === 'string' ? JSON.parse(body) : body });
    return new Response(JSON.stringify({ ok: true, choices: [{ message: { role: 'assistant', content: 'hi' } }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  return original;
}

export function postChat(url, body, sessionId) {
  return globalThis.fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(sessionId ? { 'x-dsh-session-id': sessionId } : {}) },
    body: JSON.stringify(body),
  });
}
