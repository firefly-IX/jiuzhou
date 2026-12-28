// qa-p1.mjs — G2 隔离环境 QA（T2 任务归属 / T3 任务完成清理 / T4 非任务定时清理）
// 用法（powershell）：
//   $env:DSH_HOME='<隔离目录>/dsh-home'; $env:DSH_PROFILE_DIR='<隔离目录>/dsh-home/profiles/qa-merge'; node test/qa-p1.mjs [out.json]
// 只写 DSH_HOME 下的 context-pack/p1-qa-*，不碰真实 ~/.dsh 与桌面 profile。
import { join, resolve } from 'node:path';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { runT2, runT3, runT4 } from './p1-scenarios.mjs';

function norm(p) { return String(p || '').replace(/\\/g, '/').toLowerCase(); }

function checkEnv() {
  const home = process.env.DSH_HOME;
  const prof = process.env.DSH_PROFILE_DIR;
  const errs = [];
  const realHome = resolve(homedir(), '.dsh');
  if (!home) errs.push('DSH_HOME 必须指向隔离目录（当前未设置）');
  else if (norm(resolve(home)) === norm(realHome)) errs.push('DSH_HOME 不能指向真实 ~/.dsh（当前: ' + home + '）');
  if (!prof || !existsSync(prof)) errs.push('DSH_PROFILE_DIR 必须指向存在的隔离 profile 目录（当前: ' + prof + '）');
  return { home, profileDir: prof, isolated: errs.length === 0, errors: errs };
}

async function main() {
  const env = checkEnv();
  if (!env.isolated) {
    console.error(JSON.stringify({ pass: false, env, error: 'not isolated' }, null, 2));
    process.exit(2);
  }
  const stamp = Date.now();
  const base = join(env.home, 'context-pack', `p1-qa-${stamp}`);
  const results = { env, startedAt: new Date().toISOString(), checks: {}, pass: true };
  for (const [name, fn] of [['T2', runT2], ['T3', runT3], ['T4', runT4]]) {
    const root = join(base, name);
    mkdirSync(root, { recursive: true });
    try {
      const r = await fn({ root });
      results.checks[name] = { pass: r.pass === true, detail: r.detail, root };
      if (r.pass !== true) results.pass = false;
    } catch (e) {
      results.pass = false;
      results.checks[name] = { pass: false, error: String(e?.stack || e), root };
    }
  }
  results.finishedAt = new Date().toISOString();
  const outPath = process.argv[2];
  if (outPath) {
    mkdirSync(join(outPath, '..'), { recursive: true });
    writeFileSync(outPath, JSON.stringify(results, null, 2) + '\n', 'utf8');
  }
  console.log(JSON.stringify(results, null, 2));
  process.exit(results.pass ? 0 : 1);
}

main().catch((e) => {
  console.error(String(e?.stack || e));
  process.exit(1);
});
