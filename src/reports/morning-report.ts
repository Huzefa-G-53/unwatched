import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, rename, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { htmlReport } from './report-html.js';
import { markdownReport } from './report-markdown.js';
import type { MorningReportInput } from './report-types.js';
import { prepareReport } from './report-view.js';

export function renderMorningReportMarkdown(input: MorningReportInput): string {
  return markdownReport(prepareReport(input));
}

export function renderMorningReportHtml(input: MorningReportInput): string {
  return htmlReport(prepareReport(input));
}

export interface ReportArtifact {
  path: string;
  sha256: string;
}

export interface MorningReportArtifacts {
  markdown: ReportArtifact;
  html: ReportArtifact;
  json: ReportArtifact;
}

async function writeArtifact(path: string, contents: string): Promise<ReportArtifact> {
  const temporary = `${path}.${randomUUID()}.tmp`;
  let ownsTemporary = false;
  try {
    // A file handle lets us distinguish failure to create from failure while writing.
    const file = await open(temporary, 'wx', 0o600);
    ownsTemporary = true;
    try {
      await file.writeFile(contents, 'utf8');
    } finally {
      await file.close();
    }
    await rename(temporary, path);
    ownsTemporary = false;
  } finally {
    if (ownsTemporary) await rm(temporary, { force: true });
  }
  return { path, sha256: createHash('sha256').update(contents, 'utf8').digest('hex') };
}

/** Each file is replaced atomically; the three-file set is not a transaction. */
export async function writeMorningReportArtifacts({ outputDir, input }: {
  outputDir: string;
  input: MorningReportInput;
}): Promise<MorningReportArtifacts> {
  const prepared = prepareReport(input);
  const markdown = markdownReport(prepared);
  const html = htmlReport(prepared);
  const json = `${JSON.stringify(prepared.report, null, 2)}\n`;
  const directory = resolve(outputDir);
  await mkdir(directory, { recursive: true });
  return {
    markdown: await writeArtifact(resolve(directory, 'morning-report.md'), markdown),
    html: await writeArtifact(resolve(directory, 'morning-report.html'), html),
    json: await writeArtifact(resolve(directory, 'morning-report.json'), json),
  };
}
