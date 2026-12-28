// sanitize.js — 错误文本脱敏（T013 / D-G2-1）：凭据/密钥/token/Authorization/URL query 一律掩码后
// 才允许进入 reject 响应 detail、日志与账本事件；并限制长度、压平换行。
const MAX_ERROR_CHARS = 200;

export function redactSensitive(input) {
  let s = String(input ?? '');
  // Authorization: Bearer xxx / Bearer xxx / Token xxx / Basic xxx
  s = s.replace(/\b(Bearer|Token|Basic|ApiKey)\s+[A-Za-z0-9._~+/=-]{4,}/gi, '$1 [redacted]');
  // sk- 前缀密钥（OpenAI 等）
  s = s.replace(/\bsk-[A-Za-z0-9_-]{4,}/g, '[redacted]');
  // key/token/secret/password/authorization 后的值（支持 : = 与引号，kebab/snake/camel 变体）
  s = s.replace(
    /\b((?:x-)?api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|token|secret|client[_-]?secret|password|passwd|authorization|auth)\b\s*[:=]\s*(?:["'][^"']*["']|[^\s,;&"']+)/gi,
    (m) => {
      const k = /^[^\s:=]+/.exec(m)[0];
      const sep = /[:=]/.exec(m)?.[0] ?? ':';
      return `${k}${sep}[redacted]`;
    },
  );
  // 常见平台 token 前缀
  s = s.replace(/\b(ghp_|gho_|ghu_|ghs_|github_pat_|xox[baprs]-|AKIA)[A-Za-z0-9_-]{6,}/g, '[redacted]');
  // URL query 与 userinfo 凭据
  s = s.replace(/(https?:\/\/[^\s?#]+)\?[^\s]*/gi, '$1?[redacted]');
  s = s.replace(/(https?:\/\/)[^/\s:@]+:[^/\s@]+@/gi, '$1[redacted]@');
  // 压平换行/制表符，避免日志注入
  s = s.replace(/[\r\n\t]+/g, ' ');
  return s;
}

export function sanitizeErrorMessage(err, fallback = 'internal error') {
  const raw = err && typeof err === 'object' && 'message' in err ? String(err.message ?? '') : String(err ?? '');
  const cleaned = redactSensitive(raw).trim();
  if (!cleaned) return fallback;
  return cleaned.length > MAX_ERROR_CHARS ? `${cleaned.slice(0, MAX_ERROR_CHARS)}…` : cleaned;
}

// 错误 code 仅允许短的安全标识字符；可疑的一律回退 'error'
export function sanitizeErrorCode(code, fallback = 'error') {
  const c = String(code ?? '');
  return /^[A-Za-z0-9_.-]{1,48}$/.test(c) ? c : fallback;
}

// 对 reject detail 做统一脱敏（只处理 message/error 字符串字段；数值/布尔原样保留）
export function sanitizeErrorDetail(detail) {
  if (!detail || typeof detail !== 'object') return detail;
  const out = { ...detail };
  if (typeof out.message === 'string') out.message = sanitizeErrorMessage(out.message, 'request failed');
  if (typeof out.error === 'string') out.error = sanitizeErrorMessage(out.error, 'request failed');
  if (typeof out.code === 'string') out.code = sanitizeErrorCode(out.code);
  if (Array.isArray(out.errors)) {
    out.errors = out.errors.map((x) => (x && typeof x === 'object' && typeof x.error === 'string'
      ? { ...x, error: sanitizeErrorMessage(x.error, 'request failed') }
      : (typeof x === 'string' ? sanitizeErrorMessage(x, 'request failed') : x)));
  }
  return out;
}
