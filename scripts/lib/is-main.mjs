// scripts/lib/is-main.mjs — 稳健判断当前 ESM 模块是否为 Node 直接入口
// 背景：Windows / Node 24 下 process.argv[1] 与 import.meta.url 可能因盘符大小写、
// 相对路径、中文/空格编码或 junction/符号链接解析结果不同而使简单字符串比较失败。
// 做法：两边都尽量 realpath（native 优先，失败回退普通 realpath），再规范化后比较；
// Windows 下路径大小写不敏感且统一分隔符；解析失败时回退为原始路径比较。
// 只读文件系统元信息，无副作用（import 时不会写文件或执行命令）。
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export function safeRealpath(p) {
  try {
    return realpathSync.native(p);
  } catch {
    try {
      return realpathSync(p);
    } catch {
      return p;
    }
  }
}

export function normalizeForCompare(p, platform = process.platform) {
  const s = String(p);
  if (platform !== 'win32') return s;
  return s.replace(/\//g, '\\').toLowerCase();
}

export function isMainEntry(moduleUrl, entryPath, opts = {}) {
  if (!moduleUrl || !entryPath) return false;
  const platform = opts.platform || process.platform;
  const resolvePath = opts.resolvePath || ((p) => resolve(opts.cwd || process.cwd(), p));
  const realpath = opts.realpath || safeRealpath;
  const toPath = opts.fileUrlToPath || fileURLToPath;
  let modulePath;
  try {
    modulePath = toPath(moduleUrl);
  } catch {
    return false;
  }
  let entry;
  try {
    entry = resolvePath(entryPath);
  } catch {
    return false;
  }
  let a = modulePath;
  let b = entry;
  try {
    a = realpath(modulePath) || modulePath;
  } catch { /* 回退原始路径 */ }
  try {
    b = realpath(entry) || entry;
  } catch { /* 回退原始路径 */ }
  return normalizeForCompare(a, platform) === normalizeForCompare(b, platform);
}
