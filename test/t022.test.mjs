// t022.test.mjs — T022 回归：重载/卸载生命周期（dispose 后透明直通、在途延迟 close、重装/并发）
// 与 DSH 0.4 工具 output 字段（注册校验、注册失败脱敏 warn）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { makeTmpRoot, removeTmpRoot, msg } from './helpers.mjs';
import { loadConfig } from '../lib/config.js';
import { openLedger } from '../lib/ledger.js';
import { installFetchChain, FETCH_MARKER } from '../lib/intercept.js';
import { apply } from '../lib/index.js';
import { registerTools } from '../lib/tools.js';

const softCfg = (over = {}) => loadConfig({
  windowTokens: 4096, outputReserveTokens: 1024, hardBudgetTokens: 3000, softThresholdTokens: 500,
  maxBlockTokens: 200, summaryBudgetRatio: 0.5, maxSummaryTokens: 200, summaryTimeoutMs: 5000, ...over,
});

function fakeFetch(body = { ok: true }) {
  const calls = [];
  const fn = async (input, init) => {
    let parsed = null;
    try { parsed = init?.body ? JSON.parse(init.body) : null; } catch { parsed = init?.body ?? null; }
    calls.push({ url: typeof input === 'string' ? input : input?.url, body: parsed });
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  fn.calls = calls;
  return fn;
}

function chatBody(messages, model = 'm1') {
  return { model, messages };
}

function makeLongMessages(n = 6, chars = 300) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const role = i % 2 === 0 ? 'user' : 'assistant';
    out.push(msg(role, `L${i}-` + 'x'.repeat(chars)));
  }
  return out;
}

test('T022 生命周期：外层 fetch 包装存在时 dispose 后旧 wrapper 透明直通 pristine，不碰已关闭账本', async () => {
  const dir = makeTmpRoot('jz-t022-life-');
  const ledger = openLedger(dir);
  try {
    const base = fakeFetch();
    const g = { fetch: base };
    let touches = 0;
    const origEnsure = ledger.ensureSession;
    ledger.ensureSession = (...a) => { touches += 1; return origEnsure(...a); };
    const inst = installFetchChain({ ledger, cfg: softCfg(), globalObj: g, pristineFetch: base, summarizer: async () => 'summary' });
    const wrapped = g.fetch;
    // DSH 0.4 llm provider 在构造/请求时捕获 globalThis.fetch（如 dsh-llm-deepseek: this.fetchImpl = options.fetch ?? globalThis.fetch），
    // 这里模拟宿主缓存了旧 wrapper 引用；dispose 后它仍可能被调用，必须透明直通。
    const capturedByProvider = g.fetch;
    // 外层包装（模拟 DSH/其他插件包住本插件），uninstall 无法摘下旧层
    g.fetch = async (input, init) => wrapped(input, init);
    inst.uninstall();
    assert.equal(inst.isDisposed(), true);
    ledger.close();
    const before = touches;
    const resp = await g.fetch('https://up.example/v1/chat/completions', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(chatBody([msg('user', 'hello')])),
    });
    const resp2 = await capturedByProvider('https://up.example/v1/chat/completions', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(chatBody([msg('user', 'captured')])),
    });
    assert.equal(resp.status, 200);
    assert.equal(resp2.status, 200);
    assert.equal(touches, before, '旧 wrapper dispose 后不得再触碰账本');
    assert.equal(base.calls.length, 2, '请求直通到 pristine');
  } finally {
    try { ledger.close(); } catch { /* ignore */ }
    removeTmpRoot(dir);
  }
});

test('T022 生命周期：在途请求引用计数保护，whenIdle 前账本保持可用，完成后才可安全 close', async () => {
  const dir = makeTmpRoot('jz-t022-inflight-');
  const ledger = openLedger(dir);
  try {
    const base = fakeFetch();
    const g = { fetch: base };
    let release;
    const gate = new Promise((r) => { release = r; });
    let started;
    const startedP = new Promise((r) => { started = r; });
    const summarizer = async () => { started(); await gate; return 'S 摘要内容'; };
    const inst = installFetchChain({ ledger, cfg: softCfg(), globalObj: g, pristineFetch: base, summarizer });
    const reqP = g.fetch('https://up.example/v1/chat/completions', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-dsh-session-id': 's-inf' },
      body: JSON.stringify(chatBody(makeLongMessages(6))),
    });
    await startedP;
    assert.equal(inst.inFlightCount(), 1);
    inst.uninstall();
    // 在途未完成：账本尚未关闭
    assert.doesNotThrow(() => ledger.stats('s-inf'), 'close 必须延迟到在途请求结束');
    release();
    const resp = await reqP;
    assert.equal(resp.status, 200);
    await inst.whenIdle();
    assert.equal(inst.inFlightCount(), 0);
    ledger.close();
    assert.throws(() => ledger.stats('s-inf'), /database is not open/);
  } finally {
    try { ledger.close(); } catch { /* ignore */ }
    removeTmpRoot(dir);
  }
});

test('T022 生命周期：并发多会话 in-flight 时 dispose，全部完成后再 close 不炸', async () => {
  const dir = makeTmpRoot('jz-t022-concurrent-');
  const ledger = openLedger(dir);
  try {
    const base = fakeFetch();
    const g = { fetch: base };
    let release;
    const gate = new Promise((r) => { release = r; });
    let startedCount = 0;
    let bothStarted;
    const bothP = new Promise((r) => { bothStarted = r; });
    const summarizer = async () => {
      startedCount += 1;
      if (startedCount === 2) bothStarted();
      await gate;
      return '并发摘要';
    };
    const inst = installFetchChain({ ledger, cfg: softCfg(), globalObj: g, pristineFetch: base, summarizer });
    const mkReq = (sid) => g.fetch('https://up.example/v1/chat/completions', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-dsh-session-id': sid },
      body: JSON.stringify(chatBody(makeLongMessages(6))),
    });
    const p1 = mkReq('s-con-1');
    const p2 = mkReq('s-con-2');
    await bothP;
    assert.equal(inst.inFlightCount(), 2);
    inst.uninstall();
    assert.doesNotThrow(() => ledger.stats('s-con-1'));
    release();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    await inst.whenIdle();
    ledger.close();
    assert.throws(() => ledger.stats('s-con-1'), /database is not open/);
  } finally {
    try { ledger.close(); } catch { /* ignore */ }
    removeTmpRoot(dir);
  }
});

test('T022 生命周期：重装（新实例 apply 顶掉旧实例）后旧账本关闭，新实例工作正常', async () => {
  const dir = makeTmpRoot('jz-t022-reload-');
  const d1 = join(dir, 'db1'); const d2 = join(dir, 'db2');
  const l1 = openLedger(d1);
  const l2 = openLedger(d2);
  try {
    const base = fakeFetch();
    const g = { fetch: base };
    const inst1 = installFetchChain({ ledger: l1, cfg: softCfg(), globalObj: g, pristineFetch: base, summarizer: async () => 's1' });
    // 新实例在旧实例之上 apply：它调用旧 __dshUninstall 摘掉旧层
    const inst2 = installFetchChain({ ledger: l2, cfg: softCfg(), globalObj: g, pristineFetch: base, summarizer: async () => 's2' });
    assert.equal(inst1.isDisposed(), true, '旧实例被新实例卸载');
    assert.equal(inst2.isDisposed(), false);
    l1.close(); // 模拟旧实例 dispose 关闭旧账本
    const resp = await g.fetch('https://up.example/v1/chat/completions', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-dsh-session-id': 's-reload' },
      body: JSON.stringify(chatBody([msg('user', 'hello')])),
    });
    assert.equal(resp.status, 200);
    assert.equal(l2.stats('s-reload').messages, 1);
    assert.equal(base.calls.length, 1);
    inst2.uninstall();
  } finally {
    try { l1.close(); } catch { /* ignore */ }
    try { l2.close(); } catch { /* ignore */ }
    removeTmpRoot(dir);
  }
});

test('T022 生命周期：apply/dispose 端到端（外层包装 + 在途延迟 close + 重装新实例）', async () => {
  const dir = makeTmpRoot('jz-t022-apply-');
  const root = join(dir, 'data');
  const prevFetch = globalThis.fetch;
  try {
    let release;
    const gate = new Promise((r) => { release = r; });
    let started;
    const startedP = new Promise((r) => { started = r; });
    const summarizer = async () => { started(); await gate; return 'APPLY 摘要'; };
    const base = fakeFetch();
    // 让 installFetchChain 认作「可接管的上游」：带本插件标记但与当前实例不同
    base[FETCH_MARKER] = true;
    base.__dshUninstall = () => {};
    globalThis.fetch = base;
    const disposers = [];
    const makeCtx = () => ({
      config: { ...softCfg(), dataRoot: root, summarizer },
      logger: { info: () => {}, debug: () => {}, error: () => {}, warn: () => {} },
      effect: (fn) => { disposers.push(fn()); },
    });
    apply(makeCtx());
    const w1 = globalThis.fetch;
    assert.equal(w1[FETCH_MARKER], true);
    // 外层包装存在 → dispose 无法摘掉旧层
    globalThis.fetch = async (input, init) => w1(input, init);
    const reqP = globalThis.fetch('https://up.example/v1/chat/completions', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-dsh-session-id': 's-apply' },
      body: JSON.stringify(chatBody(makeLongMessages(6))),
    });
    await startedP;
    // cordis 4（DSH 0.4 运行时）的 ctx.effect：disposer 可返回 Promise，fiber 处置时等待它完成。
    const disposeResult = disposers[0](); // dispose（在途请求未完成）
    assert.ok(disposeResult && typeof disposeResult.then === 'function', '在途时 dispose 必须返回等待 Promise，供 cordis 等待卸载完成');
    assert.equal(disposers[0](), undefined, 'dispose 幂等：二次调用不重复关闭');
    assert.equal(globalThis.__DSH_CONTEXT_PACK__, undefined);
    release();
    const resp = await reqP;
    assert.equal(resp.status, 200);
    await disposeResult; // cordis 会在继续卸载前 await 这个 Promise
    // 新实例 apply：先撤掉外层模拟宿主，再 apply（旧 wrapper 已 dispose 但仍是顶层）
    globalThis.fetch = w1;
    const disposers2 = [];
    const ctx2 = {
      config: { ...softCfg(), dataRoot: join(dir, 'data2'), summarizer: async () => 'NEW 摘要' },
      logger: { info: () => {}, debug: () => {}, error: () => {}, warn: () => {} },
      effect: (fn) => { disposers2.push(fn()); },
    };
    apply(ctx2);
    const resp2 = await globalThis.fetch('https://up.example/v1/chat/completions', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-dsh-session-id': 's-new' },
      body: JSON.stringify(chatBody([msg('user', 'new hello')])),
    });
    assert.equal(resp2.status, 200);
    disposers2[0]();
  } finally {
    globalThis.fetch = prevFetch;
    try { if (globalThis.__DSH_CONTEXT_PACK__) delete globalThis.__DSH_CONTEXT_PACK__; } catch { /* ignore */ }
    removeTmpRoot(dir);
  }
});

test('T022 工具注册：DSH 0.4 强制校验 output 字段时 4 个工具全部注册成功且 execute 可用', async () => {
  const dir = makeTmpRoot('jz-t022-tools-');
  const ledger = openLedger(dir);
  try {
    const cfg = softCfg();
    const registered = [];
    const warnings = [];
    // 与 DSH 0.4 宿主 dsh-tools/src/index.ts register() 和 src/json-schema.ts 的白名单一致。
    const ALLOWED = new Set(['type', 'oneOf', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'const', 'description', 'title', 'default', 'examples']);
    function checkSchema(s, path = 'schema') {
      assert.ok(s && typeof s === 'object' && !Array.isArray(s), `${path} must be object`);
      for (const k of Object.keys(s)) assert.ok(ALLOWED.has(k), `${path} has unsupported key ${k}`);
      if (s.oneOf !== undefined) {
        assert.ok(Array.isArray(s.oneOf) && s.oneOf.length >= 2, `${path}.oneOf must be array of at least two schemas`);
        for (const k of ['type', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'const']) {
          assert.ok(!(k in s), `${path}.${k} is not supported beside oneOf`);
        }
        s.oneOf.forEach((b, i) => checkSchema(b, `${path}.oneOf[${i}]`));
      }
      if (s.type === 'object') { if (s.additionalProperties !== undefined) assert.equal(typeof s.additionalProperties, 'boolean'); }
      if (s.type === 'array' && s.items !== undefined) checkSchema(s.items, `${path}.items`);
    }
    function matchesSchema(s, v) {
      if (s.oneOf) return s.oneOf.filter((b) => matchesSchema(b, v)).length === 1;
      if (s.type === 'object') return typeof v === 'object' && v !== null && !Array.isArray(v);
      if (s.type === 'array') return Array.isArray(v) && (!s.items || v.every((x) => matchesSchema(s.items, x)));
      return true;
    }
    const ctx = {
      logger: { warn: (m) => warnings.push(String(m)), error: () => {}, info: () => {}, debug: () => {} },
      tools: {
        register(def) {
          // 模拟 DSH 0.4 宿主强制契约（index.ts:130-136）：缺 output / schema / render 抛 TypeError
          const output = def?.output;
          if (output === undefined || typeof output !== 'object'
            || typeof output.render !== 'function'
            || (output.presentationMeta !== undefined && typeof output.presentationMeta !== 'function')) {
            throw new TypeError(`tool "${def.name}" must declare output { schema, render, presentationMeta? }`);
          }
          checkSchema(output.schema, `${def.name}.output.schema`);
          registered.push(def);
        },
      },
    };
    const names = registerTools({
      ctx,
      deps: {
        ledger, cfg, dataRoot: dir,
        getSummarizer: () => undefined,
        originalsOf: () => new Map(),
      },
    });
    assert.deepEqual(names.sort(), ['context_cache_restore', 'context_cache_search', 'context_compress', 'context_search'].sort());
    assert.equal(warnings.length, 0, '正常注册不应有警告');
    assert.equal(registered.length, 4);
    for (const def of registered) {
      assert.equal(typeof def.execute, 'function');
      assert.ok(def.parameters && def.parameters.type === 'object');
      const sample = def.name === 'context_compress'
        ? await def.execute({ sessionId: 's-none' })
        : def.name === 'context_cache_restore'
          ? await def.execute({ blockId: 'blk-none', sessionId: 's-none' })
          : await def.execute({ query: '', sessionId: 's-none' });
      assert.ok(matchesSchema(def.output.schema, sample), `${def.name} execute 返回值必须匹配 output.schema`);
      const rendered = def.output.render({}, sample);
      assert.ok(Array.isArray(rendered) && rendered.length === 1 && rendered[0].type === 'text' && typeof rendered[0].text === 'string');
      assert.deepEqual(JSON.parse(rendered[0].text), sample);
    }
  } finally {
    ledger.close();
    removeTmpRoot(dir);
  }
});

test('T022 工具注册：host schema 拒绝时不被静默吞掉，记录脱敏后的 warn', () => {
  const dir = makeTmpRoot('jz-t022-toolwarn-');
  const ledger = openLedger(dir);
  try {
    const warnings = [];
    const ctx = {
      logger: { warn: (m) => warnings.push(String(m)), error: () => {}, info: () => {}, debug: () => {} },
      tools: { register(def) { throw new Error(`bad schema Bearer sk-LEAK-SECRET-AAA ${def.name}`); } },
    };
    const names = registerTools({
      ctx,
      deps: { ledger, cfg: softCfg(), dataRoot: dir, getSummarizer: () => undefined, originalsOf: () => new Map() },
    });
    assert.deepEqual(names, []);
    assert.equal(warnings.length, 4, '每个失败都应告警');
    const joined = warnings.join('\n');
    assert.ok(joined.includes('tool registration failed'));
    assert.ok(!joined.includes('sk-LEAK-SECRET-AAA'), '警告必须脱敏');
    assert.ok(!/Bearer\s+sk-/i.test(joined));
  } finally {
    ledger.close();
    removeTmpRoot(dir);
  }
});

test('T022 工具注册：ctx.tools 缺失时安全返回空数组，不抛错', () => {
  const r = registerTools({ ctx: {}, deps: { ledger: {}, cfg: {}, dataRoot: '' } });
  assert.deepEqual(r, []);
  const r2 = registerTools({ ctx: { tools: { register: () => {} } }, deps: { ledger: { messagesOf: () => [], listAllBlocks: () => [] }, cfg: {}, dataRoot: '' } });
  assert.equal(r2.length, 4);
});
