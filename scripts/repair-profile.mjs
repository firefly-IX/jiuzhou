#!/usr/bin/env node
// scripts/repair-profile.mjs — 扫描并修复 profile 根 package.json 的 UTF-8 BOM（坏 JSON 只报告不改）
// 用法：
//   node scripts/repair-profile.mjs [--dsh-home <dir>] [--profile-dir <dir> ...] [--dry-run] [--json]
// 默认扫描 ~/.dsh/profiles/*/package.json；只处理 profile 根 package.json，排除 node_modules。
import { existsSync, statSync } from 'node:fs';
import { join, resolve, basename, dirname } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  readProfileJson,
  discoverProfiles,
  createBackup,
  writeAtomicText,
  displayPath,
} from './lib/profile-json.mjs';

function usage() {
  return [
    '用法：node scripts/repair-profile.mjs [--dsh-home <dir>] [--profile-dir <dir> ...] [--dry-run] [--json]',
    '  --dsh-home <dir>     扫描 <dir>/profiles/<name>/package.json（默认 ~/.dsh）',
    '  --profile-dir <dir>  直接指定一个或多个 profile 目录（可重复；与 --dsh-home 合并）',
    '  --dry-run            只报告，不备份不修改',
    '  --json               输出机器可读 JSON',
    '  -h, --help           显示帮助',
    '修复规则：仅去掉文件开头的 UTF-8 BOM；发现 BOM 先备份为 package.json.bak-<时间戳> 再写回；',
    '          坏 JSON 只报告、零写入；无 BOM 的文件不动。',
  ].join('\n');
}

function parseArgs(argv) {
  const out = { dshHome: null, profileDirs: [], dryRun: false, json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const take = () => {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith('-')) throw new Error(`参数 ${a} 缺少值`);
      i += 1;
      return v;
    };
    switch (a) {
      case '--dsh-home': out.dshHome = take(); break;
      case '--profile-dir': out.profileDirs.push(take()); break;
      case '--dry-run': out.dryRun = true; break;
      case '--json': out.json = true; break;
      case '-h': case '--help': out.help = true; break;
      default: throw new Error(`未知参数：${a}`);
    }
  }
  return out;
}

/** 执行扫描/修复；返回退出码（0 完成 / 1 参数或 IO 错误）。io 可注入（测试用）。 */
export function run(argv, io = {}) {
  const out = io.stdout ?? ((s) => process.stdout.write(s));
  const err = io.stderr ?? ((s) => process.stderr.write(s));
  try {
    const args = parseArgs(argv);
    if (args.help) {
      out(`${usage()}\n`);
      return 0;
    }
    const targets = [];
    const seen = new Set();
    const addTarget = (p) => {
      const r = resolve(p);
      if (!seen.has(r)) {
        seen.add(r);
        targets.push(r);
      }
    };
    if (args.dshHome) {
      for (const m of discoverProfiles(resolve(args.dshHome))) addTarget(m);
    }
    for (const dir of args.profileDirs) {
      // 允许传 profile 目录或直接传 package.json 路径
      addTarget(dir.endsWith('package.json') ? dir : join(resolve(dir), 'package.json'));
    }
    if (!args.dshHome && args.profileDirs.length === 0) {
      for (const m of discoverProfiles(join(homedir(), '.dsh'))) addTarget(m);
    }

    const results = [];
    for (const manifestPath of targets) {
      const res = { path: manifestPath, profile: basename(dirname(manifestPath)), status: 'ok', hadBom: false, backupPath: null, fixed: false, error: null };
      if (!existsSync(manifestPath)) {
        res.status = 'missing';
        results.push(res);
        continue;
      }
      try {
        if (!statSync(manifestPath).isFile()) {
          res.status = 'missing';
          results.push(res);
          continue;
        }
        const read = readProfileJson(manifestPath);
        res.hadBom = read.hadBom;
        if (!read.ok) {
          res.status = 'broken';
          res.error = read.error;
          results.push(res);
          continue;
        }
        if (!read.hadBom) {
          res.status = 'ok';
          results.push(res);
          continue;
        }
        if (args.dryRun) {
          res.status = 'would-fix';
          results.push(res);
          continue;
        }
        const b = createBackup(manifestPath);
        res.backupPath = b.path;
        writeAtomicText(manifestPath, read.text);
        res.status = 'fixed';
        res.fixed = true;
        results.push(res);
      } catch (e) {
        res.status = 'error';
        res.error = e.message;
        results.push(res);
      }
    }

    const summary = {
      ok: true,
      dryRun: args.dryRun,
      total: results.length,
      fixed: results.filter((r) => r.status === 'fixed').length,
      wouldFix: results.filter((r) => r.status === 'would-fix').length,
      okCount: results.filter((r) => r.status === 'ok').length,
      broken: results.filter((r) => r.status === 'broken').length,
      missing: results.filter((r) => r.status === 'missing').length,
      errors: results.filter((r) => r.status === 'error').length,
      results,
    };

    if (args.json) {
      out(`${JSON.stringify(summary, null, 2)}\n`);
    } else {
      const lines = [`[repair-profile] ${args.dryRun ? '预演（未写入）' : '扫描完成'}：共 ${summary.total} 个 profile package.json`];
      for (const r of results) {
        const tag = { fixed: '已修复', 'would-fix': '将修复', ok: '正常', broken: '坏 JSON（未改）', missing: '缺失', error: '错误' }[r.status] || r.status;
        lines.push(`  - ${displayPath(r.path)}: ${tag}${r.backupPath ? `（备份：${displayPath(r.backupPath)}）` : ''}${r.error ? `（${r.error}）` : ''}`);
      }
      lines.push(`汇总：已修复 ${summary.fixed}，将修复 ${summary.wouldFix}，正常 ${summary.okCount}，坏 JSON ${summary.broken}，缺失 ${summary.missing}，错误 ${summary.errors}`);
      out(`${lines.join('\n')}\n`);
    }
    return 0;
  } catch (e) {
    if (argv.includes('--json')) out(`${JSON.stringify({ ok: false, error: e.message }, null, 2)}\n`);
    else err(`[repair-profile] 错误：${e.message}\n`);
    return 1;
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) process.exitCode = run(process.argv.slice(2));
