import { createHash } from 'node:crypto';

const PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i;
const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
export const BRANCH_PREFIX = 'nightshift/dep-';

export function isPackageName(value: string): boolean {
  return value.length <= 214 && PACKAGE_NAME.test(value) && !/\s/.test(value);
}

function parseVersion(value: unknown): RegExpExecArray | null {
  if (typeof value !== 'string' || value.length > 256 || /[^0-9A-Za-z.+-]/.test(value)) return null;
  const match = VERSION.exec(value);
  return match?.[4]?.split('.').some((part) => /^0\d+$/.test(part)) ? null : match;
}

export function parsePackageFilter(value: string | undefined): { name: string; version?: string } | undefined {
  if (value === undefined) return undefined;
  const separator = value.indexOf('@', 1);
  const name = separator < 0 ? value : value.slice(0, separator);
  const version = separator < 0 ? undefined : value.slice(separator + 1);
  if (!isPackageName(name) || (version !== undefined && !parseVersion(version))) throw new Error('Invalid package filter');
  return { name, ...(version === undefined ? {} : { version }) };
}

function compareIdentifier(a: string, b: string): number {
  const numericA = /^\d+$/.test(a);
  const numericB = /^\d+$/.test(b);
  if (numericA !== numericB) return numericA ? -1 : 1;
  if (numericA && a.length !== b.length) return a.length - b.length;
  return a < b ? -1 : Number(a > b);
}

function comparePrerelease(a: string | undefined, b: string | undefined): number {
  if (a === b) return 0;
  if (a === undefined) return 1;
  if (b === undefined) return -1;
  const left = a.split('.');
  const right = b.split('.');
  for (const [index, part] of left.entries()) {
    const other = right[index];
    if (other === undefined) return 1;
    const order = compareIdentifier(part, other);
    if (order !== 0) return order;
  }
  return left.length - right.length;
}

export function upgradeDifference(current: unknown, latest: unknown): 'major' | 'minor' | 'patch' | undefined {
  const from = parseVersion(current);
  const to = parseVersion(latest);
  if (!from || !to) return undefined;
  for (const [index, kind] of (['major', 'minor', 'patch'] as const).entries()) {
    const order = compareIdentifier(from[index + 1] ?? '', to[index + 1] ?? '');
    if (order !== 0) return order < 0 ? kind : undefined;
  }
  return comparePrerelease(from[4], to[4]) < 0 ? 'patch' : undefined;
}

function slug(value: string, limit: number): string {
  const truncated = value.toLowerCase().replace(/[^a-z0-9.-]+|\.{2,}/g, '-').slice(0, limit);
  let end = truncated.length;
  while (truncated[end - 1] === '.' || truncated[end - 1] === '-') end -= 1;
  return truncated.slice(0, end).replace(/^[.-]+/, '');
}

export function upgradeKey(repoId: string, packageName: string, version: string): string {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(repoId) || /\s/.test(repoId) || !isPackageName(packageName) || !parseVersion(version)) {
    throw new Error('Invalid repository, package, or version for upgrade identity');
  }
  // Hash the full identity so collapsing scopes, case, or long names does not alias paths.
  const digest = createHash('sha256').update(JSON.stringify([repoId, packageName, version])).digest('hex').slice(0, 20);
  return `dep-${slug(repoId, 32)}-${slug(packageName, 48)}-${digest}-${slug(version, 48).replace(/\.lock$/, '-lock')}`;
}
