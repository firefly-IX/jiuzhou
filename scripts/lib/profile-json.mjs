// scripts/lib/profile-json.mjs — profile package.json 读写的安全底座
// 目标：UTF-8 BOM 检测/剥离、严格 JSON 校验、备份不覆盖、始终 UTF-8 无 BOM 写回；解析失败零写入。
import {
  existsSync,
  readFileSync,
  writeFileSync,
  renameSync,
  copyFileSync,
  mkdirSync,
  readdirSync,
  rmSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

export const PLUGIN_NAME = 'dsh-context-jz';

/** 是否以 UTF-8 BOM（EF BB BF）开头 */
export function hasBom(buf) {
  return Boolean(buf) && buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
}

/** 去掉字符串开头的 U+FEFF（可处理多重 BOM） */
export function stripBomChars(str) {
  let s = String(str ?? '');
  while (s.charCodeAt(0) === 0xfeff) s = s.slice(1);
  return s;
}

/** 去掉 Buffer 开头的 UTF-8 BOM */
export function stripBomBuffer(buf) {
  let b = buf;
  while (hasBom(b)) b = b.subarray(3);
  return b;
}

/** 严格 JSON 解析（允许文本带 BOM，但返回的 text 已去 BOM）；失败不抛异常 */
export function parseJsonText(text) {
  const raw = String(text ?? '');
  const hadBom = raw.charCodeAt(0) === 0xfeff;
  const clean = stripBomChars(raw);
  try {
    return { ok: true, value: JSON.parse(clean), hadBom, text: clean };
  } catch (e) {
    return { ok: false, error: e.message, hadBom, text: clean };
  }
}

/**
 * 读取并解析 profile 根 package.json。
 * 返回 { exists, path, ok, hadBom, value, text, error }；不存在不抛异常。
 */
export function readProfileJson(filePath) {
  if (!existsSync(filePath)) {
    return { exists: false, path: filePath, ok: false, hadBom: false, value: null, text: '', error: 'not found' };
  }
  const buf = readFileSync(filePath);
  const hadBom = hasBom(buf);
  const text = stripBomChars(stripBomBuffer(buf).toString('utf8'));
  const parsed = parseJsonText(text);
  return {
    exists: true,
    path: filePath,
    ok: parsed.ok,
    hadBom,
    value: parsed.ok ? parsed.value : null,
    text: parsed.text,
    error: parsed.ok ? null : parsed.error,
  };
}

/** 生成备份时间戳（本地时间 YYYYMMDD-HHMMSS-mmm） */
export function backupStamp(now = new Date()) {
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}-${p(now.getMilliseconds(), 3)}`;
}

/**
 * 备份文件；绝不覆盖已有备份（冲突名追加 -2/-3…）。
 * 返回 { path, created }；文件不存在时 created=false、path=null。
 */
export function createBackup(filePath, { stamp } = {}) {
  if (!existsSync(filePath)) return { path: null, created: false };
  const s = stamp ?? backupStamp();
  let target = `${filePath}.bak-${s}`;
  let n = 1;
  while (existsSync(target)) {
    n += 1;
    target = `${filePath}.bak-${s}-${n}`;
  }
  copyFileSync(filePath, target);
  return { path: target, created: true };
}

/** 原子写文本（同目录临时文件 + rename），UTF-8 无 BOM */
export function writeAtomicText(filePath, text) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const clean = stripBomChars(String(text ?? ''));
  writeFileSync(tmp, clean, 'utf8');
  try {
    renameSync(tmp, filePath);
  } catch (e) {
    try { rmSync(tmp, { force: true }); } catch { /* ignore */ }
    throw e;
  }
}

/** 按 2 空格缩进 + 末尾换行写 JSON，始终 UTF-8 无 BOM */
export function writeJsonNoBom(filePath, value) {
  const text = `${JSON.stringify(value, null, 2)}\n`;
  writeAtomicText(filePath, text);
}

/** 校验 profile 清单结构（宽松：字段缺省允许新建；类型错误报错） */
export function validateProfileManifest(manifest) {
  const errors = [];
  if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return { ok: false, errors: ['package.json 顶层必须是 JSON 对象'] };
  }
  if (manifest.dependencies !== undefined) {
    if (manifest.dependencies === null || typeof manifest.dependencies !== 'object' || Array.isArray(manifest.dependencies)) {
      errors.push('dependencies 必须是对象');
    }
  }
  if (manifest.dsh !== undefined) {
    if (manifest.dsh === null || typeof manifest.dsh !== 'object' || Array.isArray(manifest.dsh)) {
      errors.push('dsh 必须是对象');
    } else if (manifest.dsh.profile !== undefined) {
      if (manifest.dsh.profile === null || typeof manifest.dsh.profile !== 'object' || Array.isArray(manifest.dsh.profile)) {
        errors.push('dsh.profile 必须是对象');
      } else if (manifest.dsh.profile.bundles !== undefined && !Array.isArray(manifest.dsh.profile.bundles)) {
        errors.push('dsh.profile.bundles 必须是数组');
      }
    }
  }
  return { ok: errors.length === 0, errors };
}

/** 列出 <dshHome>/profiles/<name>/package.json（只扫 profile 根，跳过 node_modules 等） */
export function discoverProfiles(dshHome) {
  const profilesRoot = join(dshHome, 'profiles');
  if (!existsSync(profilesRoot)) return [];
  const out = [];
  for (const ent of readdirSync(profilesRoot, { withFileTypes: true })) {
    if (!ent.isDirectory()) continue;
    if (ent.name === 'node_modules' || ent.name.startsWith('.')) continue;
    const manifestPath = join(profilesRoot, ent.name, 'package.json');
    if (existsSync(manifestPath)) out.push(manifestPath);
  }
  return out;
}

/** 把 POSIX/Windows 路径转成用户可读片段（只用于输出，不含敏感内容） */
export function displayPath(p) {
  return String(p ?? '');
}
