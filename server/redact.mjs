const SECRET_KEY = /(?:authorization|cookie|password|passwd|secret|credential|private[-_]?key|api[-_]?key|access[-_]?key|access[-_]?token|refresh[-_]?token|bearer[-_]?token|(^|[-_])token$)/i;
const REDACTED = '[已隐藏]';

export function environmentSecrets(env = process.env) {
  return Object.entries(env)
    .filter(([key, value]) => SECRET_KEY.test(key) && typeof value === 'string' && value.length >= 6)
    .map(([, value]) => value)
    .sort((a, b) => b.length - a.length);
}

export function redactText(value, { secrets = [], maxLength = 32_000 } = {}) {
  let text = String(value ?? '');
  for (const secret of secrets) {
    if (secret && secret.length >= 6) text = text.split(secret).join(REDACTED);
  }
  text = text
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9+/=._~:-]+/gi, `$1 ${REDACTED}`)
    .replace(/((?:^|\n)\s*(?:cookie|set-cookie)\s*:\s*)[^\n]*/gi, `$1${REDACTED}`)
    .replace(/(["']?(?:[a-z][a-z0-9_-]*[-_])?(?:authorization|password|passwd|secret|api[_-]?key|access[_-]?key|access[_-]?token|refresh[_-]?token|bearer[_-]?token|token|cookie)["']?\s*[:=]\s*)(["'])(?:\\.|(?!\2).)*?\2/gi, (_, prefix, quote) => `${prefix}${quote}${REDACTED}${quote}`)
    .replace(/(\b(?:authorization|password|passwd|secret|api[_-]?key|access[_-]?key|access[_-]?token|refresh[_-]?token|bearer[_-]?token|token|cookie)\s*[=:]\s*)[^\s,;"'}]+/gi, `$1${REDACTED}`)
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{8,}\b/g, REDACTED)
    .replace(/\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{16,}\b/g, REDACTED)
    .replace(/(https?:\/\/)[^\s/@:]+:[^\s/@]+@/gi, `$1${REDACTED}@`)
    .replace(/([?&](?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret)=)[^&#\s]+/gi, `$1${REDACTED}`);
  return text.length > maxLength ? `${text.slice(0, maxLength)}\n[内容过长，已截断]` : text;
}

export function redact(value, options = {}, depth = 0, seen = new WeakSet()) {
  if (typeof value === 'string') return redactText(value, options);
  if (value === null || typeof value !== 'object') return value;
  if (depth > 18) return '[嵌套内容已省略]';
  if (seen.has(value)) return '[循环引用已省略]';
  seen.add(value);
  if (Array.isArray(value)) {
    return value.slice(0, 1000).map(item => redact(item, options, depth + 1, seen));
  }
  const output = {};
  for (const [key, item] of Object.entries(value).slice(0, 2000)) {
    output[key] = SECRET_KEY.test(key) ? REDACTED : redact(item, options, depth + 1, seen);
  }
  return output;
}
