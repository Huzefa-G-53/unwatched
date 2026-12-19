interface AddedLine {
  lineNumber: number;
  text: string;
}

interface DiffFile {
  paths: string[];
  destination: string | undefined;
  added: AddedLine[];
}

interface FilePatch {
  paths: Set<string>;
  destination: string | undefined;
  fallback: string | undefined;
  nextLine: number | undefined;
  added: AddedLine[];
}

const gitEscapes: Readonly<Record<string, string>> = {
  a: '\x07', b: '\b', t: '\t', n: '\n', v: '\v', f: '\f', r: '\r', '\\': '\\', '"': '"',
};

function decodePath(value: string): string {
  if (!value.startsWith('"')) return value.split('\t', 1)[0] ?? '';
  const bytes: number[] = [];
  for (const [token] of value.slice(1, -1).matchAll(/\\[0-7]{3}|\\.|[^\\]/gu)) {
    if (token.length === 4 && token.startsWith('\\')) {
      bytes.push(Number.parseInt(token.slice(1), 8));
    } else {
      const text = token.startsWith('\\') ? (gitEscapes[token.slice(1)] ?? token.slice(1)) : token;
      for (const byte of Buffer.from(text)) bytes.push(byte);
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

function patchPath(value: string, prefix: string): string {
  const path = decodePath(value);
  return path.startsWith(prefix) ? path.slice(prefix.length) : path;
}

function unchangedHeaderPath(header: string): string | undefined {
  // For mode-only and binary patches Git may emit no ---/+++ markers.
  // Identical old/new names put the separator exactly in the middle, even with spaces.
  const midpoint = Math.floor(header.length / 2);
  const before = patchPath(header.slice(0, midpoint), 'a/');
  const after = patchPath(header.slice(midpoint + 1), 'b/');
  return before && before === after && header[midpoint] === ' ' ? before : undefined;
}

function readMetadata(patch: FilePatch, line: string): void {
  const pathHeader = headers.find(({ prefix }) => line.startsWith(prefix));
  if (!pathHeader) return;
  const rawPath = line.slice(pathHeader.prefix.length);
  if (rawPath === '/dev/null') return;
  const path = patchPath(rawPath, pathHeader.sidePrefix);
  patch.paths.add(path);
  if (pathHeader.destination) patch.destination = path;
}

const headers = [
  { prefix: '--- ', sidePrefix: 'a/', destination: false },
  { prefix: '+++ ', sidePrefix: 'b/', destination: true },
  { prefix: 'rename from ', sidePrefix: '', destination: false },
  { prefix: 'rename to ', sidePrefix: '', destination: true },
  { prefix: 'copy to ', sidePrefix: '', destination: true },
];

function readPatchLine(patch: FilePatch, line: string): void {
  const hunkStart = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line)?.[1];
  if (hunkStart !== undefined) {
    patch.nextLine = Number(hunkStart);
    return;
  }
  if (patch.nextLine === undefined) {
    readMetadata(patch, line);
    return;
  }
  if (line.startsWith('+')) patch.added.push({ lineNumber: patch.nextLine, text: line.slice(1) });
  if (line.startsWith('+') || line.startsWith(' ')) patch.nextLine += 1;
}

function finish(patch: FilePatch): DiffFile {
  if (patch.paths.size === 0 && patch.fallback) patch.paths.add(patch.fallback);
  return { paths: [...patch.paths], destination: patch.destination ?? patch.fallback, added: patch.added };
}

export function* readUnifiedDiff(diff: string): Generator<DiffFile> {
  let patch: FilePatch | undefined;
  for (const line of diff.split('\n')) {
    if (line.startsWith('diff --git ')) {
      if (patch) yield finish(patch);
      patch = { paths: new Set(), destination: undefined, fallback: unchangedHeaderPath(line.slice(11)), nextLine: undefined, added: [] };
    } else if (patch) {
      readPatchLine(patch, line);
    }
  }
  if (patch) yield finish(patch);
}
