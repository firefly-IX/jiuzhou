// t027-overlap-ref.test.mjs — 共享 ref 跨工具原子组时不得重复进入多个块（防 coverage-conflict）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { openLedger } from '../lib/ledger.js';
import { refOf } from '../lib/refs.js';
import { splitChunks, compressRange } from '../lib/compress.js';
import { makeTmpRoot, removeTmpRoot, msg, smallConfig } from './helpers.mjs';

test('T027 共享 ref 跨工具原子组：splitChunks 不重复、compressRange 多块落账不冲突', async () => {
  const mk = (tag, n) => msg('user', `${tag}:` + 'x'.repeat(n));
  const messages = [mk('A', 620), mk('R', 620), mk('B', 620), mk('C', 620), mk('D', 620)];
  const refs = messages.map(refOf);
  const [refA, refR, refB, refC, refD] = refs;
  assert.equal(new Set(refs).size, 5);
  const groups = [new Set([refA, refR]), new Set([refR, refB])];

  const split = splitChunks(messages, refs, 100000, groups);
  assert.equal(split.length, 1);
  assert.deepEqual(split[0].refs, [refA, refR, refB, refC, refD]);
  assert.equal(new Set(split[0].refs).size, split[0].refs.length);

  const root = makeTmpRoot('ctxpack-t027-');
  const ledger = openLedger(join(root, 'data'));
  try {
    const cfg = smallConfig({ maxBlockTokens: 10, maxSummaryTokens: 250, summaryBudgetRatio: 0.2, summaryTimeoutMs: 2000 });
    const originals = new Map(messages.map((m) => [refOf(m), m]));
    const blocks = await compressRange({
      sessionId: 's1', refs, originals, summarizer: async () => 'ok', ledger, cfg, trigger: 'test', atomicGroups: groups,
    });
    assert.equal(blocks.length, 4);
    const covered = [...ledger.coveredRefs('s1').keys()];
    assert.equal(covered.length, 5);
    assert.deepEqual(new Set(covered), new Set(refs));
  } finally {
    try { ledger.close(); } catch { /* ignore */ }
    removeTmpRoot(root);
  }
});