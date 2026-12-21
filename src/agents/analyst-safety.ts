import { createHash } from 'node:crypto';
import { isAbsolute, relative, sep } from 'node:path';

const credentialNames = new Set(['GITHUB_TOKEN', 'SONAR_TOKEN', 'NIGHTSHIFT_LLM_API_KEY', 'OPENAI_API_KEY', 'OMNIROUTE_API_KEY']);

export function credentialRedactor(extra: readonly (string | undefined)[] = []): (text: string) => string {
  const secrets = [...new Set([...extra, ...Object.entries(process.env)
    .filter(([key]) => credentialNames.has(key.toUpperCase())).map(([, value]) => value)])]
    .filter((value): value is string => Boolean(value)).sort((a, b) => b.length - a.length);
  return (text) => secrets.reduce((safe, secret) => safe.replaceAll(secret, '[REDACTED]'), text);
}

export function object(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

export function cap(value: number | undefined, fallback: number, maximum = fallback): number {
  return value !== undefined && Number.isSafeInteger(value) && value > 0 ? Math.min(value, maximum) : fallback;
}

export function inside(root: string, path: string): boolean {
  const suffix = relative(root, path);
  return suffix !== '' && suffix !== '..' && !suffix.startsWith(`..${sep}`) && !isAbsolute(suffix);
}

export function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

export function isSafeRelativePath(path: string): boolean {
  return path.length <= 512 && !/[\\:\u0000-\u001f,]/.test(path)
    && path.split('/').every((part) => part !== '' && part !== '.' && part !== '..');
}

export function isCommit(value: unknown): value is string {
  return typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);
}

export function sha256(bytes: string | Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}
