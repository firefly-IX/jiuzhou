// gate-plugin.js — context-jz-gate 行（常开，disabled:false）
// 职责（G1）：标记常开守卫已加载，并做宿主压缩禁用状态的最佳努力校验（仅告警，不改宿主配置）。
// 宿主压缩（compaction-basic/command-compact）由 cordis.patch.yml 的宿主深改行禁用。
import { sanitizeErrorMessage } from './sanitize.js';

export const name = 'context-jz-gate';
export const inject = [];

export const GATE_MARKER = Symbol.for('dsh-context-pack.gate');

export function apply(ctx, config) {
  const state = {
    active: true,
    installedAt: Date.now(),
    hostCompactionCheck: 'unknown',
    warnings: [],
  };
  // 最佳努力：经由 loader 配置检查宿主压缩是否禁用（读不到不阻塞，仅告警）
  // T025：Cordis 中 ctx.loader 未在 inject 声明时会抛错；此处是常开 gate 的可选检查，
  // 用 ctx.get('loader') 无注入读法（Cordis ReflectService.get），缺失时返回 undefined 不阻塞。
  try {
    let loader;
    try { loader = typeof ctx?.get === 'function' ? ctx.get('loader') : undefined; } catch { loader = undefined; }
    if (!loader) { try { loader = ctx?.loader; } catch { loader = undefined; } }
    const entries = typeof loader?.entries === 'function' ? loader.entries() : null;
    if (Array.isArray(entries)) {
      const basic = entries.find((e) => e?.id === 'compaction-basic' || e?.name === 'compaction-basic');
      const cmd = entries.find((e) => e?.id === 'command-compact' || e?.name === 'command-compact');
      const basicOff = !basic || basic.disabled === true || basic.config?.auto === false;
      const cmdOff = !cmd || cmd.disabled === true;
      state.hostCompactionCheck = basicOff && cmdOff ? 'disabled' : 'enabled';
      if (!basicOff) state.warnings.push('compaction-basic is not disabled (auto !== false)');
      if (!cmdOff) state.warnings.push('command-compact is not disabled');
    } else {
      state.warnings.push('loader entries unavailable; cannot verify host compaction disabled');
    }
  } catch (e) {
    state.warnings.push(`host compaction check failed: ${sanitizeErrorMessage(e)}`);
  }
  globalThis[GATE_MARKER] = state;
  ctx?.logger?.warn?.('[context-jz-gate] active', state.warnings.length ? state.warnings.join('; ') : 'host compaction disabled');
}
