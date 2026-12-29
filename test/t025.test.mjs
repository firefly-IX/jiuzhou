// t025.test.mjs — T025 回归：Cordis 宿主服务注入（tools 必选；commands/webServer 可选注入；loader 无注入读法）
import test from 'node:test';
import assert from 'node:assert/strict';
import { apply as applyPlugin, inject as indexInject } from '../lib/index.js';
import { registerApi } from '../lib/api.js';
import { apply as applyGate, inject as gateInject, GATE_MARKER } from '../lib/gate-plugin.js';
import { loadConfig } from '../lib/config.js';
import { makeTmpRoot, removeTmpRoot } from './helpers.mjs';

const softCfg = (over = {}) => loadConfig({
  windowTokens: 4096, outputReserveTokens: 1024, hardBudgetTokens: 3000, softThresholdTokens: 500,
  maxBlockTokens: 200, summaryBudgetRatio: 0.5, maxSummaryTokens: 200, summaryTimeoutMs: 5000, ...over,
});

// 模拟 Cordis 4（DSH 0.4）Context 代理行为：
// - 未在 inject 中声明的 service 直接读 ctx.<name> 抛 "cannot get property ... without inject"
// - ctx.get(name) 无注入读法：有则返回 service，否则 undefined
// - ctx.inject([name], cb)：服务可用时用注入该服务的子上下文回调 cb
function makeStrictCtx({ services = {}, injected = ['tools'] } = {}) {
  const disposers = [];
  const injectCalls = [];
  const allowed = new Set(injected);
  const make = (allowedSet) => {
    const target = {
      logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
      effect(fn) { const d = fn(); if (typeof d === 'function') disposers.push(d); return d; },
      get(name) { return services[name]; },
      inject(deps, cb) {
        injectCalls.push(deps.slice());
        for (const d of deps) {
          if (services[d]) cb(make(new Set([...allowedSet, d])));
        }
        return { dispose() {} };
      },
    };
    return new Proxy(target, {
      get(t, prop) {
        if (prop in t) return Reflect.get(t, prop);
        if (typeof prop === 'string' && allowedSet.has(prop)) return services[prop];
        if (prop === 'then') return undefined;
        throw new Error(`cannot get property "${prop}" without inject`);
      },
    });
  };
  return { ctx: make(allowed), disposers, injectCalls };
}

test('T025 主入口声明 tools 注入（DSH 0.4 Cordis 语法）', () => {
  assert.ok(Array.isArray(indexInject), 'inject 应为数组');
  assert.ok(indexInject.includes('tools'), '必须注入 tools，否则 ctx.tools 不可用');
});

test('T025 严格 ctx：apply 经注入取得 tools，4 个 context_* 工具全部注册', () => {
  const dir = makeTmpRoot('jz-t025-apply-');
  const prevFetch = globalThis.fetch;
  const registered = [];
  const tools = { register(def) { registered.push(def); return () => {}; } };
  const { ctx, disposers } = makeStrictCtx({ services: { tools } });
  try {
    applyPlugin(ctx, { ...softCfg(), dataRoot: dir });
    const names = registered.map((d) => d.name).sort();
    assert.deepEqual(names, ['context_cache_restore', 'context_cache_search', 'context_compress', 'context_search']);
    for (const d of registered) {
      assert.equal(typeof d.execute, 'function');
      assert.equal(typeof d.output?.render, 'function');
    }
  } finally {
    for (const d of disposers.reverse()) { try { d(); } catch { /* ignore */ } }
    globalThis.fetch = prevFetch;
    try { if (globalThis.__DSH_CONTEXT_PACK__) delete globalThis.__DSH_CONTEXT_PACK__; } catch { /* ignore */ }
    removeTmpRoot(dir);
  }
});

test('T025 严格 ctx：commands/webServer 走 ctx.inject 可选注入，缺失时不阻塞主插件', () => {
  const dir = makeTmpRoot('jz-t025-api-');
  const prevFetch = globalThis.fetch;
  const registered = [];
  const commands = { register(def) { registered.push({ kind: 'command', name: def.name }); return () => {}; } };
  const webServer = { register(handler) { registered.push({ kind: 'http', handler }); return () => {}; } };
  const tools = { register() { return () => {}; } };
  const { ctx, disposers, injectCalls } = makeStrictCtx({ services: { tools, commands, webServer } });
  try {
    applyPlugin(ctx, { ...softCfg(), dataRoot: dir });
    assert.deepEqual(injectCalls, [['commands'], ['webServer']]);
    assert.deepEqual(registered.map((x) => x.kind).sort(), ['command', 'http']);
    assert.equal(registered.find((x) => x.kind === 'command').name, 'context');
    assert.equal(typeof registered.find((x) => x.kind === 'http').handler, 'function');
  } finally {
    for (const d of disposers.reverse()) { try { d(); } catch { /* ignore */ } }
    globalThis.fetch = prevFetch;
    try { if (globalThis.__DSH_CONTEXT_PACK__) delete globalThis.__DSH_CONTEXT_PACK__; } catch { /* ignore */ }
    removeTmpRoot(dir);
  }
  // 无 commands/webServer 服务：严格 ctx 直接读会抛错，主插件仍须正常加载
  const dir2 = makeTmpRoot('jz-t025-api-missing-');
  const { ctx: ctx2, disposers: d2 } = makeStrictCtx({ services: { tools } });
  const prev2 = globalThis.fetch;
  try {
    applyPlugin(ctx2, { ...softCfg(), dataRoot: dir2 });
    assert.equal(typeof globalThis.__DSH_CONTEXT_PACK__, 'object');
  } finally {
    for (const d of d2.reverse()) { try { d(); } catch { /* ignore */ } }
    globalThis.fetch = prev2;
    try { if (globalThis.__DSH_CONTEXT_PACK__) delete globalThis.__DSH_CONTEXT_PACK__; } catch { /* ignore */ }
    removeTmpRoot(dir2);
  }
});

test('T025 registerApi：兼容无 ctx.inject 的简化 mock（直接 ctx.commands/webServer）', () => {
  const calls = [];
  const ctx = {
    commands: { register(d) { calls.push(['command', d.name]); return () => {}; } },
    webServer: { register() { calls.push(['http']); return () => {}; } },
  };
  const out = registerApi({ ctx, deps: { ledger: {}, cfg: {}, dataRoot: '' } });
  assert.equal(out.commands, 1);
  assert.equal(out.http, true);
  assert.deepEqual(calls, [['command', 'context'], ['http']]);
});

test('T025 gate-plugin 常开（inject 仍为空），用 ctx.get(loader) 检查宿主压缩状态不抛错', () => {
  assert.deepEqual(gateInject, []);
  const warns = [];
  const states = [];
  const entries = [
    { id: 'compaction-basic', config: { auto: false } },
    { id: 'command-compact', disabled: true },
  ];
  const ctx = new Proxy({
    logger: { warn: (...a) => warns.push(a.join(' ')), info: () => {}, error: () => {}, debug: () => {} },
    get(name) { return name === 'loader' ? { entries: () => entries } : undefined; },
  }, {
    get(t, prop) {
      if (prop in t) return Reflect.get(t, prop);
      if (prop === 'loader') throw new Error('cannot get property "loader" without inject');
      if (prop === 'then') return undefined;
      return undefined;
    },
  });
  try {
    applyGate(ctx, {});
    const state = globalThis[GATE_MARKER];
    assert.ok(state);
    states.push(state);
    assert.equal(state.hostCompactionCheck, 'disabled');
    assert.deepEqual(state.warnings, []);
    assert.ok(warns.some((w) => w.includes('active')));
  } finally {
    delete globalThis[GATE_MARKER];
  }
  // loader 服务缺失：仅记录告警，gate 仍标记 active
  const warns2 = [];
  const ctx2 = {
    logger: { warn: (...a) => warns2.push(a.join(' ')), info: () => {}, error: () => {}, debug: () => {} },
    get() { return undefined; },
  };
  try {
    applyGate(ctx2, {});
    const state = globalThis[GATE_MARKER];
    assert.equal(state.active, true);
    assert.equal(state.hostCompactionCheck, 'unknown');
    assert.ok(state.warnings.some((w) => w.includes('loader entries unavailable')));
  } finally {
    delete globalThis[GATE_MARKER];
  }
});
