// patch.mjs — dsh-selective-trim 对接补丁（G3）
// 用法：
//   node patch.mjs status  <selective-trim 安装目录>
//   node patch.mjs apply   <selective-trim 安装目录>
//   node patch.mjs rollback <selective-trim 安装目录>
// 改什么（仅 lib/ledger.mjs、lib/clean.mjs 两个文件，改动前整份备份）：
//   1) 重置折叠账：不再 DELETE bili 的 blocks/messages/refs/dead_refs/conversations、不再把快照改名为 .reset-*；
//      改为「停用折叠」：UPDATE blocks SET active = 0（保留行/保留快照），并通知 dsh-context-jz（globalThis.__DSH_CONTEXT_PACK__.notifySessionChanged；协议常量保留兼容）。
//      原函数名 重置折叠账 保留为兼容别名，所有既有调用点（clean/ops/backup/transfer）自动改走停用折叠。
//   2) 估体tokens：优先委托 globalThis.__DSH_CONTEXT_PACK__.estimateEventsTokens（口径 字数/1.6 四舍五入），无插件时退回原实现（0 差异）。
//   3) clean.mjs 的 dedupe / clean 两处调用传会话对象 s，让补丁能算新会话文件 sha256；其余调用（只有 id）传 hash=null。
// 只改传入目录内的副本；调用方自行保证目标是工作区内副本（真 ~/.dsh 下已装插件不改）。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const MARK = 'dsh-context-pack:stop-fold';
const BACKUP_ROOT = '.context-pack-backup';
const LEDGER_FN = 'export function 重置折叠账(id, 备注 = \'clean\') {';
const EST_FN = 'export function 估体tokens(体) {';

const APPEND_LEDGER = `

// ---- ${MARK}（对接补丁，回滚：node patch.mjs rollback <目录>）----
export function 估体tokens(体) {
  try {
    const h = globalThis.__DSH_CONTEXT_PACK__
    if (h && typeof h.estimateEventsTokens === 'function') return h.estimateEventsTokens(体)
  } catch {}
  return _原估体tokens(体)
}
function _cp会话文件(s) {
  const p = s && (s.文件 || s.路径 || s.file || s.path)
  return typeof p === 'string' && fs.existsSync(p) ? p : null
}
function _cp文件哈希(p) {
  try { return _cpCreateHash('sha256').update(fs.readFileSync(p)).digest('hex') } catch { return null }
}
export function 停用折叠(id, 备注 = 'clean', 会话 = null) {
  let 停用块 = 0
  let 键 = []
  let 错 = null
  const 有账 = fs.existsSync(ACP库)
  if (有账) {
    let 库 = null
    try {
      const { DatabaseSync } = require_node_sqlite()
      库 = new DatabaseSync(ACP库)
      const 裸键 = 账本键(id)
      键 = Array.from(new Set([...(Array.isArray(裸键) ? 裸键 : [裸键]), ...全部账键(库, id)])).filter((x) => typeof x === 'string')
      for (const k of 键) {
        if (!k) continue
        try {
          const r = 库.prepare('update blocks set active = 0 where session_id = ? and active = 1').run(k)
          停用块 += Number(r.changes ?? 0)
        } catch (e) { 错 = String(e) }
      }
    } catch (e) { 错 = String(e) } finally { try { 库 && 库.close && 库.close() } catch {} }
  }
  let 已通知 = false
  let 文件哈希 = null
  try {
    const p = _cp会话文件(会话)
    if (p) 文件哈希 = _cp文件哈希(p)
    const h = globalThis.__DSH_CONTEXT_PACK__
    if (h && typeof h.notifySessionChanged === 'function') {
      h.notifySessionChanged(id, 文件哈希, { lazy: true })
      已通知 = true
    }
  } catch {}
  return { 有账, 停用块, 键, 已通知, 备注, 文件哈希, 错 }
}
// 兼容别名：既有调用点（clean/ops/backup/transfer）全部改走停用折叠。
export function 重置折叠账(id, 备注 = 'clean') { return 停用折叠(id, 备注) }
`;

function sha256File(p) {
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

function ensureDir(p) { fs.mkdirSync(p, { recursive: true }); }

function checkTarget(target) {
  const lib = path.join(target, 'lib');
  const ledger = path.join(lib, 'ledger.mjs');
  const clean = path.join(lib, 'clean.mjs');
  const pkg = path.join(target, 'package.json');
  if (!fs.existsSync(ledger) || !fs.existsSync(clean) || !fs.existsSync(pkg)) {
    throw new Error(`not a dsh-selective-trim install dir: ${target}`);
  }
  let name = '';
  try { name = JSON.parse(fs.readFileSync(pkg, 'utf8')).name ?? ''; } catch {}
  if (name && name !== 'dsh-selective-trim') throw new Error(`unexpected package name: ${name}`);
  return { ledger, clean };
}

function isPatched(ledgerPath) {
  return fs.readFileSync(ledgerPath, 'utf8').includes(MARK);
}

function latestManifestPath(target) {
  return path.join(target, BACKUP_ROOT, 'latest.json');
}

function cmdStatus(target) {
  const { ledger } = checkTarget(target);
  const patched = isPatched(ledger);
  let latest = null;
  try { latest = JSON.parse(fs.readFileSync(latestManifestPath(target), 'utf8')); } catch {}
  console.log(JSON.stringify({ target, patched, latest }, null, 2));
}

function cmdApply(target) {
  const { ledger, clean } = checkTarget(target);
  if (isPatched(ledger)) {
    console.log(JSON.stringify({ target, alreadyPatched: true }));
    return;
  }
  let ledgerSrc = fs.readFileSync(ledger, 'utf8');
  if (!ledgerSrc.includes(LEDGER_FN)) throw new Error('ledger.mjs: 重置折叠账 function header not found (版本不匹配?)');
  if (!ledgerSrc.includes(EST_FN)) throw new Error('ledger.mjs: 估体tokens function header not found (版本不匹配?)');
  if (ledgerSrc.includes('_cp文件哈希')) throw new Error('ledger.mjs already has patch helpers');
  let cleanSrc = fs.readFileSync(clean, 'utf8');
  const cleanImport = "import { 过闸, 重置折叠账 } from './ledger.mjs'";
  if (!cleanSrc.includes(cleanImport)) throw new Error('clean.mjs: expected import line not found (版本不匹配?)');
  const callA = "try { 重置折叠账(s.id, 'dedupe') } catch {}";
  const callB = "try { 重置折叠账(s.id, 'clean') } catch {}";
  if (!cleanSrc.includes(callA) || !cleanSrc.includes(callB)) throw new Error('clean.mjs: expected 重置折叠账 call sites not found (版本不匹配?)');

  // 1) 备份（先备份再改）
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const backupDir = path.join(target, BACKUP_ROOT, ts);
  ensureDir(backupDir);
  fs.copyFileSync(ledger, path.join(backupDir, 'ledger.mjs'));
  fs.copyFileSync(clean, path.join(backupDir, 'clean.mjs'));
  const manifest = {
    ts, target, mark: MARK,
    files: {
      'lib/ledger.mjs': { backup: 'ledger.mjs', origSha256: sha256File(ledger) },
      'lib/clean.mjs': { backup: 'clean.mjs', origSha256: sha256File(clean) },
    },
  };
  fs.writeFileSync(path.join(backupDir, 'manifest.json'), JSON.stringify(manifest, null, 2));

  // 2) 打补丁
  ledgerSrc = ledgerSrc.replace(LEDGER_FN, "function _原重置折叠账(id, 备注 = 'clean') {");
  ledgerSrc = ledgerSrc.replace(EST_FN, 'function _原估体tokens(体) {');
  // 文件顶部还没引 crypto 时补上
  if (!ledgerSrc.includes("from 'node:crypto'")) {
    ledgerSrc = "import { createHash as _cpCreateHash } from 'node:crypto'\n" + ledgerSrc;
  }
  const append = APPEND_LEDGER;
  ledgerSrc = ledgerSrc.replace(/\s*$/, '') + '\n' + append;
  cleanSrc = cleanSrc.replace(cleanImport, "import { 过闸, 重置折叠账, 停用折叠 } from './ledger.mjs'")
    .replace(callA, "try { 停用折叠(s.id, 'dedupe', s) } catch {}")
    .replace(callB, "try { 停用折叠(s.id, 'clean', s) } catch {}");
  fs.writeFileSync(ledger, ledgerSrc);
  fs.writeFileSync(clean, cleanSrc);
  fs.writeFileSync(latestManifestPath(target), JSON.stringify({ backupDir, ts, patchedAt: new Date().toISOString() }, null, 2));
  console.log(JSON.stringify({
    target, patched: true, backupDir,
    files: ['lib/ledger.mjs', 'lib/clean.mjs'],
    patchedSha256: { ledger: sha256File(ledger), clean: sha256File(clean) },
  }, null, 2));
}

function cmdRollback(target) {
  const { ledger, clean } = checkTarget(target);
  const latestPath = latestManifestPath(target);
  if (!fs.existsSync(latestPath)) throw new Error('no backup manifest (latest.json); nothing to rollback');
  const latest = JSON.parse(fs.readFileSync(latestPath, 'utf8'));
  const manifest = JSON.parse(fs.readFileSync(path.join(latest.backupDir, 'manifest.json'), 'utf8'));
  for (const rel of Object.keys(manifest.files)) {
    const info = manifest.files[rel];
    const src = path.join(latest.backupDir, info.backup);
    const dst = path.join(target, rel);
    const cur = sha256File(dst);
    fs.copyFileSync(src, dst);
    const back = sha256File(dst);
    if (back !== info.origSha256) throw new Error(`rollback hash mismatch for ${rel}`);
  }
  fs.unlinkSync(latestPath);
  const restored = { ledger: sha256File(ledger), clean: sha256File(clean) };
  console.log(JSON.stringify({ target, rolledBack: true, backupDir: latest.backupDir, restoredSha256: restored }, null, 2));
}

const [cmd, targetArg] = process.argv.slice(2);
if (!cmd || !targetArg) {
  console.error('usage: node patch.mjs <status|apply|rollback> <dsh-selective-trim-dir>');
  process.exit(2);
}
const target = path.resolve(targetArg);
try {
  if (cmd === 'status') cmdStatus(target);
  else if (cmd === 'apply') cmdApply(target);
  else if (cmd === 'rollback') cmdRollback(target);
  else { console.error('unknown command', cmd); process.exit(2); }
} catch (e) {
  console.error(JSON.stringify({ ok: false, error: String(e?.message || e) }));
  process.exit(1);
}
