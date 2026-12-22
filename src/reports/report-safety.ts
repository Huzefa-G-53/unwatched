const redacted = '[REDACTED]';
const wordChar = /[A-Za-z0-9_]/;
const whitespace = /\s/;
const valueEnd = /[\s;]/;

function credentialName(name: string): boolean {
  const upper = name.toUpperCase();
  return upper === 'AUTHORIZATION' || upper === 'PASSWORD' || upper.endsWith('_PASSWORD') ||
    upper.endsWith('_SECRET') || upper.endsWith('_TOKEN') || upper.endsWith('_API_KEY');
}

function horizontalSpace(text: string, start: number): number {
  let end = start;
  while (text[end] === ' ' || text[end] === '\t') end++;
  return end;
}

function isQuote(char: string | undefined): boolean {
  return char === '"' || char === "'" || char === '`';
}

function quotedEnd(text: string, start: number): number {
  let end = start + 1;
  while (end < text.length) {
    if (text[end] === text[start]) return end + 1;
    end += text[end] === '\\' ? 2 : 1;
  }
  return text.length;
}

function credentialValueStart(text: string, nameEnd: number): number | undefined {
  const separator = horizontalSpace(text, nameEnd + Number(isQuote(text[nameEnd])));
  if (text[separator] !== '=' && text[separator] !== ':') return undefined;
  let start = separator + 1;
  while (whitespace.test(text.charAt(start))) start++;
  return start;
}

function credentialValueEnd(text: string, start: number): number {
  if (isQuote(text[start])) return quotedEnd(text, start);
  const authScheme = /^(?:bearer|basic)\s+/i.exec(text.slice(start, start + 24));
  let end = start + (authScheme?.[0].length ?? 0);
  while (end < text.length && !valueEnd.test(text.charAt(end))) {
    end = isQuote(text[end]) ? quotedEnd(text, end) : end + (text[end] === '\\' && end + 1 < text.length ? 2 : 1);
  }
  return end;
}

export function redactCredentials(text: string): string {
  const parts: string[] = [];
  let cursor = 0;
  let copied = 0;
  while (cursor < text.length) {
    const start = cursor++;
    if (!wordChar.test(text.charAt(start))) continue;
    while (wordChar.test(text.charAt(cursor))) cursor++;
    if (!credentialName(text.slice(start, cursor))) continue;
    const valueStart = credentialValueStart(text, cursor);
    if (valueStart === undefined) continue;
    cursor = credentialValueEnd(text, valueStart);
    parts.push(text.slice(copied, valueStart), redacted);
    copied = cursor;
  }
  parts.push(text.slice(copied));
  return parts.join('')
    .replace(/\b(?:proxy-)?authorization\s*[:=]\s*(?:bearer|basic)\s+[^\s,;]+/gi, `Authorization: ${redacted}`)
    .replace(/\bhttps?:\/\/[^\s/@]+@/gi, `https://${redacted}@`)
    .replace(/\b(?:gh[pousr]_[\w]{20,}|github_pat_[\w]{20,}|squ_[a-f0-9]{30,}|sk-[\w-]{30,})\b/gi, redacted)
    .replace(/([?&](?:token|access_token|api[-_]?key|signature|password|secret)=)[^&#\s]+/gi, `$1${redacted}`);
}

function redactValue(value: unknown): unknown {
  if (typeof value === 'string') {
    const text = redactCredentials(value).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u202A-\u202E\u2066-\u2069]/g, '');
    return text.length > 1_000 ? `${text.slice(0, 1_000)}…` : text;
  }
  if (Array.isArray(value)) return value.map(redactValue);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, child]: [string, unknown]) => [
    redactCredentials(key), credentialName(key) ? redacted : redactValue(child),
  ]));
}

// Report records contain only JSON data. Redaction keeps their declared shape.
export function redactReportRecord<T extends object>(value: T): T {
  return redactValue(value) as T;
}

const entities = new Map([['&', '&amp;'], ['<', '&lt;'], ['>', '&gt;'], ['"', '&quot;'], ["'", '&#39;']]);

export function escapeHtml(value: string | number): string {
  return String(value).replace(/[&<>"']/g, char => entities.get(char) ?? char);
}

export function escapeMarkdown(value: string | number): string {
  return escapeHtml(String(value).replace(/[\r\n\t]/g, ' '))
    .replace(/[\\`*_{}\[\]()#+!|~]/g, '\\$&').replace(/^-/, '\\-');
}

export function safePrLink(value: string | undefined): string | undefined {
  if (!value || value.length > 1_000 || value.includes(redacted) || /[\s\\]/.test(value)) return undefined;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined;
    if (url.username || url.password) return undefined;
    return url.href;
  } catch {
    return undefined;
  }
}

export function markdownLinkTarget(url: string): string {
  return escapeHtml(url.replace(/[()\\]/g, char => `%${char.charCodeAt(0).toString(16)}`));
}
