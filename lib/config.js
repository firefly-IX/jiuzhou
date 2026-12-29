// config.js — 默认值（v2 §5.2 定稿）+ 覆盖合并 + 非法值校验回退（T012 审计）
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const pkgRoot = dirname(dirname(fileURLToPath(import.meta.url)));

export function loadDefaults() {
  return JSON.parse(readFileSync(join(pkgRoot, 'config.json'), 'utf8'));
}

// 数值字段的合法范围（min/max 闭区间）；越界或非有限数回退到 config.json 默认值并记警告。
const NUM_RULES = {
  windowTokens: { min: 1 },
  outputReserveTokens: { min: 0 },
  hardBudgetTokens: { min: 1 },
  softThresholdTokens: { min: 0 },
  maxBlockTokens: { min: 1 },
  summaryBudgetRatio: { min: 0, max: 1 },
  maxSummaryTokens: { min: 1 },
  summaryTimeoutMs: { min: 1 },
  taskBlockColdRetentionDays: { min: 0 },
  cacheRetentionDays: { min: 0 },
  maxRetainedOriginalChars: { min: 0 },
  maxRetainedOriginalSessions: { min: 1 },
  maxRetainedSummarizers: { min: 1 },
};

// T023-D3：已移除、不再有任何运行时消费者的配置键（保留警告提示，避免旧配置误以为是开关）。
const REMOVED_KEYS = new Set(['taskCloseDelayMs', 'archiveRetentionDays', 'estimatorDivisor']);

const NONTASK_RULES = {
  budgetTokens: { min: 1 },
  maxActiveBlocks: { min: 0 },
  keepDays: { min: 0 },
  keepRecentBlocks: { min: 0 },
  tickMs: { min: 1 },
  tickTurns: { min: 1 },
};

function validNumber(value, rule) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return false;
  if (rule.min != null && value < rule.min) return false;
  if (rule.max != null && value > rule.max) return false;
  return true;
}

export function loadConfig(overrides = {}) {
  const defaults = loadDefaults();
  const warnings = [];
  const src = overrides && typeof overrides === 'object' && !Array.isArray(overrides) ? overrides : {};
  if (overrides != null && (typeof overrides !== 'object' || Array.isArray(overrides))) {
    warnings.push('config: overrides must be an object; using defaults');
  }
  const cfg = { ...defaults };

  for (const [key, value] of Object.entries(src)) {
    if (key === 'nontask') continue;
    if (REMOVED_KEYS.has(key)) {
      warnings.push(`config: ${key} has been removed and is ignored`);
      continue;
    }
    if (key === 'enabled') {
      if (typeof value === 'boolean') cfg.enabled = value;
      else { cfg.enabled = defaults.enabled !== false; warnings.push('config: enabled must be boolean; using default'); }
      continue;
    }
    if (key === 'dataRoot') {
      if (typeof value === 'string' && value.trim() !== '') cfg.dataRoot = value;
      else if (value == null || value === '') cfg.dataRoot = null;
      else { cfg.dataRoot = defaults.dataRoot ?? null; warnings.push('config: dataRoot must be a non-empty string; using default'); }
      continue;
    }
    if (key === 'taskSource') {
      if (value === 'auto' || value === 'master' || value === 'builtin') cfg.taskSource = value;
      else { cfg.taskSource = defaults.taskSource ?? 'auto'; warnings.push('config: invalid taskSource; using default auto'); }
      continue;
    }
    if (key === 'taskEventsFile') {
      if (value == null || (typeof value === 'string' && value.trim() !== '')) cfg.taskEventsFile = value || null;
      else { cfg.taskEventsFile = defaults.taskEventsFile ?? null; warnings.push('config: taskEventsFile must be a string or null; using default'); }
      continue;
    }
    const rule = NUM_RULES[key];
    if (rule) {
      if (value == null) { cfg[key] = defaults[key]; continue; }
      if (validNumber(value, rule)) cfg[key] = value;
      else { cfg[key] = defaults[key]; warnings.push(`config: invalid ${key}; using default ${defaults[key]}`); }
      continue;
    }
    // 未知键：保留但不参与逻辑（不抛错，方便向前兼容）
    cfg[key] = value;
  }

  // nontask：非对象回退默认；数值键逐个校验
  const ntSrc = src.nontask;
  if (ntSrc != null && (typeof ntSrc !== 'object' || Array.isArray(ntSrc))) {
    warnings.push('config: nontask must be an object; using defaults');
  }
  const ntDefaults = defaults.nontask || {};
  const nt = { ...ntDefaults };
  if (ntSrc && typeof ntSrc === 'object' && !Array.isArray(ntSrc)) {
    for (const [key, value] of Object.entries(ntSrc)) {
      const rule = NONTASK_RULES[key];
      if (!rule) { nt[key] = value; continue; }
      if (value == null) { nt[key] = ntDefaults[key]; continue; }
      if (validNumber(value, rule)) nt[key] = value;
      else { nt[key] = ntDefaults[key]; warnings.push(`config: invalid nontask.${key}; using default ${ntDefaults[key]}`); }
    }
  }
  cfg.nontask = nt;

  // 派生关系：R=0.25W、B=W−R、T_soft=B−maxBlockTokens（v2 §5.2；显式给出则尊重显式值，但必须落在 [0,B]）
  let W = cfg.windowTokens;
  let R = cfg.outputReserveTokens;
  if (R >= W) {
    R = Math.round(W * 0.25);
    cfg.outputReserveTokens = R;
    warnings.push('config: outputReserveTokens >= windowTokens; reset to 25% of window');
  }
  let B = cfg.hardBudgetTokens;
  const maxB = W - R;
  if (B > maxB) {
    B = maxB;
    cfg.hardBudgetTokens = B;
    warnings.push('config: hardBudgetTokens exceeds window-outputReserve; clamped');
  }
  let T = cfg.softThresholdTokens;
  if (T > B) {
    T = B;
    cfg.softThresholdTokens = T;
    warnings.push('config: softThresholdTokens exceeds hardBudgetTokens; clamped');
  }
  if (cfg.nontask.budgetTokens > B) {
    cfg.nontask.budgetTokens = B;
    warnings.push('config: nontask.budgetTokens exceeds hardBudgetTokens; clamped');
  }
  Object.defineProperty(cfg, '_warnings', { value: warnings, enumerable: false });
  return cfg;
}

export function dataRootOf(cfg) {
  if (cfg && typeof cfg.dataRoot === 'string' && cfg.dataRoot.trim() !== '') return cfg.dataRoot;
  const home = process.env.DSH_HOME || join(process.env.HOME || process.env.USERPROFILE || '.', '.dsh');
  return join(home, 'context-pack');
}
