#!/usr/bin/env node
// scripts/install-profile.mjs — 安全把 dsh-context-jz 安装进 DSH profile（无 BOM、幂等、可预演）
// 用法：
//   node scripts/install-profile.mjs --profile-dir <dir> [--package-dir <path>] [--spec <version>] [--dry-run] [--json]
//   node scripts/install-profile.mjs --dsh-home <dir> --profile <name> [同上]
// 默认 profile：~/.dsh/profiles/desktop（仅在显式无 --profile-dir/--dsh-home 时使用）。
import { existsSync, readFileSync, cpSync, rmSync, mkdirSync, statSync } from 'node:fs';
import { dirname, join, resolve, relative, basename } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  PLUGIN_NAME,
  readProfileJson,
  validateProfileManifest,
  createBackup,
  writeJsonNoBom,
  writeAtomicText,
  displayPath,
} from './lib/profile-json.mjs';

const PKG_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const EXCLUDE_DIRS = new Set(['.git', 'node_modules', '.npm-cache', '.cache']);
const EXCLUDE_FILE_RE = /\.(db|sqlite|sqlite3|log|tgz|db-journal|db-wal|db-shm)$/i;

function usage() {
  return [
    '用法：node scripts/install-profile.mjs --profile-dir <dir> [选项]',
    '      node scripts/install-profile.mjs --dsh-home <dir> --profile <name> [选项]',
    '选项：',
    '  --profile-dir <dir>    直接指定 profile 目录（含 package.json）',
    '  --dsh-home <dir>       DSH_HOME（默认 ~/.dsh）；与 --profile 联用',
    '  --profile <name>       profile 名（默认 desktop）',
    '  --package-dir <path>   额外把插件文件安全复制到 <profile>/node_modules/dsh-context-jz',
    '  --spec <version>       dependencies 中写入的版本（默认读包内 package.json version）',
    '  --dry-run              只显示将要做的改动，不备份/不写/不复制',
    '  --json                 输出机器可读 JSON',
    '  -h, --help             显示帮助',
  ].join('\n');
}

function parseArgs(argv) {
  const out = { profileDir: null, dshHome: null, profile: 'desktop', packageDir: null, spec: null, dryRun: false, json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const take = () => {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith('-')) throw new Error(`参数 ${a} 缺少值`);
      i += 1;
      return v;
    };
    switch (a) {
      case '--profile-dir': out.profileDir = take(); break;
      case '--dsh-home': out.dshHome = take(); break;
      case '--profile': out.profile = take(); break;
      case '--package-dir': out.packageDir = take(); break;
      case '--spec': out.spec = take(); break;
      case '--dry-run': out.dryRun = true; break;
      case '--json': out.json = true; break;
      case '-h': case '--help': out.help = true; break;
      default: throw new Error(`未知参数：${a}`);
    }
  }
  return out;
}

function ownVersion() {
  try {
    const pkg = JSON.parse(readFileSync(join(PKG_ROOT, 'package.json'), 'utf8'));
    return String(pkg.version || '0.3.1');
  } catch {
    return '0.3.1';
  }
}

function shouldCopy(src, packageDir) {
  const rel = relative(packageDir, src);
  if (!rel) return true;
  for (const seg of rel.split(/[\\/]+/)) {
    if (EXCLUDE_DIRS.has(seg)) return false;
  }
  if (EXCLUDE_FILE_RE.test(rel)) return false;
  return true;
}

function copyPackageDir(packageDir, targetDir) {
  if (!existsSync(packageDir)) throw new Error(`--package-dir 不存在：${displayPath(packageDir)}`);
  if (!statSync(packageDir).isDirectory()) throw new Error(`--package-dir 不是目录：${displayPath(packageDir)}`);
  const resolvedFrom = resolve(packageDir);
  const resolvedTo = resolve(targetDir);
  if (resolvedFrom === resolvedTo) return { copied: false, reason: 'same-path' };
  mkdirSync(dirname(resolvedTo), { recursive: true });
  rmSync(resolvedTo, { recursive: true, force: true });
  cpSync(resolvedFrom, resolvedTo, {
    recursive: true,
    force: true,
    errorOnExist: false,
    filter: (src) => shouldCopy(src, resolvedFrom),
  });
  return { copied: true, from: resolvedFrom, to: resolvedTo };
}

/** 执行安装；返回退出码（0 成功 / 1 错误）。io 可注入（测试用）。 */
export function run(argv, io = {}) {
  const out = io.stdout ?? ((s) => process.stdout.write(s));
  const err = io.stderr ?? ((s) => process.stderr.write(s));
  try {
    const args = parseArgs(argv);
    if (args.help) {
      out(`${usage()}\n`);
      return 0;
    }
    let profileDir;
    if (args.profileDir) {
      profileDir = resolve(args.profileDir);
    } else {
      const home = resolve(args.dshHome || join(homedir(), '.dsh'));
      profileDir = join(home, 'profiles', args.profile);
    }
    if (!existsSync(profileDir) || !statSync(profileDir).isDirectory()) {
      throw new Error(`profile 目录不存在：${displayPath(profileDir)}（请先创建或用 DSH 初始化该 profile）`);
    }
    const manifestPath = join(profileDir, 'package.json');
    const spec = args.spec ?? ownVersion();

    let manifest;
    let hadBom = false;
    let originalText = '';
    if (existsSync(manifestPath)) {
      const read = readProfileJson(manifestPath);
      if (!read.ok) {
        throw new Error(`profile package.json 不是合法 JSON，未做任何修改：${read.error}`);
      }
      hadBom = read.hadBom;
      originalText = read.text;
      manifest = read.value;
    } else {
      manifest = { name: `dsh-profile-${basename(profileDir)}`, private: true, dsh: { profile: { bundles: [] } }, dependencies: {} };
    }
    const check = validateProfileManifest(manifest);
    if (!check.ok) throw new Error(`profile package.json 结构不合法，未做任何修改：${check.errors.join('；')}`);

    const changes = [];
    if (manifest.dependencies === undefined) {
      manifest.dependencies = {};
      changes.push('created:dependencies');
    }
    let depAction = 'kept';
    if (!Object.prototype.hasOwnProperty.call(manifest.dependencies, PLUGIN_NAME)) {
      manifest.dependencies[PLUGIN_NAME] = spec;
      depAction = 'added';
      changes.push(`dependencies.${PLUGIN_NAME}=${spec}`);
    }
    let bundlesAction = 'kept';
    if (manifest.dsh === undefined) manifest.dsh = {};
    if (manifest.dsh.profile === undefined) manifest.dsh.profile = {};
    if (manifest.dsh.profile.bundles === undefined) manifest.dsh.profile.bundles = [];
    if (!manifest.dsh.profile.bundles.includes(PLUGIN_NAME)) {
      manifest.dsh.profile.bundles.push(PLUGIN_NAME);
      bundlesAction = 'added';
      changes.push(`bundles+=${PLUGIN_NAME}`);
    }

    const manifestChanged = changes.length > 0 || hadBom || !existsSync(manifestPath);
    const copyTarget = join(profileDir, 'node_modules', PLUGIN_NAME);
    const plan = {
      ok: true,
      dryRun: args.dryRun,
      profileDir,
      manifestPath,
      plugin: PLUGIN_NAME,
      spec,
      hadBom,
      bomFixed: hadBom && manifestChanged,
      depAction,
      bundlesAction,
      changes,
      manifestChanged,
      backupPath: null,
      copy: null,
      written: false,
    };

    if (args.packageDir && args.dryRun) {
      plan.copy = { planned: true, from: resolve(args.packageDir), to: copyTarget };
    }
    if (!args.dryRun) {
      if (manifestChanged) {
        if (existsSync(manifestPath)) {
          const b = createBackup(manifestPath);
          plan.backupPath = b.path;
        }
        if (hadBom && changes.length === 0 && existsSync(manifestPath)) {
          // 仅去 BOM：保留原文本格式
          writeAtomicText(manifestPath, originalText);
        } else {
          writeJsonNoBom(manifestPath, manifest);
        }
        plan.written = true;
      }
      if (args.packageDir) {
        plan.copy = copyPackageDir(args.packageDir, copyTarget);
      }
    }

    if (args.json) {
      out(`${JSON.stringify(plan, null, 2)}\n`);
    } else {
      const lines = [];
      lines.push(`[install-profile] ${args.dryRun ? '预演（未写入）' : '完成'}：${displayPath(profileDir)}`);
      lines.push(`  plugin: ${PLUGIN_NAME}@${spec}`);
      lines.push(`  dependencies: ${depAction}；bundles: ${bundlesAction}${changes.length ? `（${changes.join('，')}）` : '（无需改动）'}`);
      lines.push(`  原 BOM: ${hadBom ? '有（已去/将去）' : '无'}；备份: ${plan.backupPath ? displayPath(plan.backupPath) : '无'}`);
      if (plan.copy) lines.push(`  复制插件: ${plan.copy.planned ? '将复制' : plan.copy.copied ? '已复制' : '跳过'} → ${displayPath(plan.copy.to)}`);
      else lines.push('  复制插件: 未指定 --package-dir（跳过）');
      out(`${lines.join('\n')}\n`);
    }
    return 0;
  } catch (e) {
    if (argv.includes('--json')) out(`${JSON.stringify({ ok: false, error: e.message }, null, 2)}\n`);
    else err(`[install-profile] 错误：${e.message}\n`);
    return 1;
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) process.exitCode = run(process.argv.slice(2));
