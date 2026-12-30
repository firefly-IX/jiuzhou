#!/usr/bin/env node
// make-checksums.mjs — 生成/校验发布文件校验和 SHA256SUMS.txt（T023-D4）
// 用法：node scripts/make-checksums.mjs [--out <file>] [--verify]
// 清单覆盖 npm 包将分发的文件：package.json 的 files 条目（目录递归）+ package.json/README/LICENSE/CHANGELOG。
// 格式：`<sha256>  <posix-relative-path>`（两空格），按路径排序；校验：`node scripts/make-checksums.mjs --verify`。
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, statSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMainEntry } from './lib/is-main.mjs';

const pkgRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const EXCLUDE_DIRS = new Set(['.git', 'node_modules', '.cache', '.npm-cache']);
const EXCLUDE_FILES = /(^|\/)(SHA256SUMS\.txt|\.DS_Store|.*\.log|.*\.tgz|.*\.db(-.*)?|.*\.db-wal|.*\.db-shm)$/i;

function parseArgs(argv) {
  let out = join(pkgRoot, 'SHA256SUMS.txt');
  let verify = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--out') { out = resolve(process.cwd(), argv[++i] ?? ''); continue; }
    if (argv[i] === '--verify') { verify = true; continue; }
    if (argv[i] === '--help' || argv[i] === '-h') {
      console.log('Usage: node scripts/make-checksums.mjs [--out <file>] [--verify]');
      process.exit(0);
    }
    throw new Error(`unknown argument: ${argv[i]}`);
  }
  return { out, verify };
}

function walk(abs, relBase, out) {
  const st = statSync(abs);
  if (st.isDirectory()) {
    for (const name of readdirSync(abs).sort()) {
      if (EXCLUDE_DIRS.has(name)) continue;
      walk(join(abs, name), `${relBase}/${name}`, out);
    }
    return;
  }
  if (!st.isFile()) return;
  if (EXCLUDE_FILES.test(relBase)) return;
  out.push(relBase);
}

function collectFiles() {
  const pkg = JSON.parse(readFileSync(join(pkgRoot, 'package.json'), 'utf8'));
  const entries = new Set(['package.json', 'README.md', 'LICENSE', 'CHANGELOG.md']);
  for (const f of Array.isArray(pkg.files) ? pkg.files : []) {
    const cleaned = String(f).replace(/^\.?\//, '').replace(/\/+$/, '');
    if (cleaned && !EXCLUDE_DIRS.has(cleaned)) entries.add(cleaned);
  }
  const files = [];
  for (const e of entries) {
    const abs = join(pkgRoot, ...e.split('/'));
    if (!existsSync(abs)) continue;
    walk(abs, e, files);
  }
  return Array.from(new Set(files)).sort();
}

function sha256File(abs) {
  return createHash('sha256').update(readFileSync(abs)).digest('hex');
}

export function makeManifest() {
  const lines = [];
  for (const rel of collectFiles()) {
    const abs = join(pkgRoot, ...rel.split('/'));
    lines.push(`${sha256File(abs)}  ${rel.split(sep).join('/')}`);
  }
  return lines.join('\n') + '\n';
}

export function verifyManifest(file) {
  const text = readFileSync(file, 'utf8');
  const errors = [];
  const lines = text.split(/\r?\n/).filter(Boolean);
  for (const line of lines) {
    const m = /^([0-9a-f]{64})  (.+)$/.exec(line);
    if (!m) { errors.push(`bad line: ${line}`); continue; }
    const abs = join(pkgRoot, ...m[2].split('/'));
    if (!existsSync(abs)) { errors.push(`missing: ${m[2]}`); continue; }
    const actual = sha256File(abs);
    if (actual !== m[1]) errors.push(`mismatch: ${m[2]}`);
  }
  return errors;
}

if (isMainEntry(import.meta.url, process.argv[1])) {
  const { out, verify } = parseArgs(process.argv.slice(2));
  if (verify) {
    if (!existsSync(out)) { console.error(`not found: ${out}`); process.exit(2); }
    const errors = verifyManifest(out);
    if (errors.length > 0) { console.error(errors.join('\n')); process.exit(1); }
    console.log(`OK ${out}`);
  } else {
    const manifest = makeManifest();
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, manifest, 'utf8');
    console.log(`wrote ${out} (${manifest.trim().split('\n').length} files)`);
  }
}
