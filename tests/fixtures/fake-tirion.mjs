import assert from 'node:assert/strict';
import { lstat, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const [mode, root, runId, admin] = process.argv.slice(2);
assert(!Object.keys(process.env).some(key => /^(NIGHTSHIFT_LLM_|OPENAI_|GITHUB_TOKEN$|SONAR_TOKEN$)/i.test(key)),
  'The repair child inherited protected configuration');
// The production runner releases stdin only after the spawn callback persists the child identity.
for await (const _chunk of process.stdin) { /* Discard the synthetic prompt. */ }
if (mode === 'pause') {
  await writeFile('app.mjs', 'export const value = "partial tracked edit";\n');
  await writeFile('unplanned.txt', 'partial untracked edit');
  await mkdir('node_modules', { recursive: true });
  await writeFile(join('node_modules', 'interrupted-install'), 'partial ignored state');
  const { birthtimeNs, ino } = await lstat(admin, { bigint: true });
  await writeFile(join(root, 'old-admin-id'), `${birthtimeNs}:${ino}`);
  await writeFile(join(admin, 'index.lock'), 'stale lock', { flag: 'wx' });
  await writeFile(join(root, 'barrier'), JSON.stringify({ runId, childPid: process.pid, cwd: process.cwd(), admin }), { flag: 'wx', flush: true });
  setInterval(() => {}, 1000);
} else {
  assert.equal(mode, 'repair');
  for (const path of ['unplanned.txt', join('node_modules', 'interrupted-install'), join(admin, 'index.lock')]) {
    await assert.rejects(lstat(path), { code: 'ENOENT' });
  }
  await writeFile('app.mjs', 'import { widget } from "widget";\nexport const value = (widget.stable ?? widget.legacy)();\n');
  await writeFile(join(root, 'repair-complete'), 'recreated checkout verified', { flag: 'wx', flush: true });
  process.stdout.write(JSON.stringify({ status: 'completed' }));
}
