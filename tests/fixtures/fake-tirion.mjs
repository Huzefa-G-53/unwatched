import assert from 'node:assert/strict';
import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const [mode, root, runId, admin] = process.argv.slice(2);
assert(!Object.keys(process.env).some(key => /^(NIGHTSHIFT_LLM_|OPENAI_|GITHUB_TOKEN$|SONAR_TOKEN$)/i.test(key)),
  'The repair child inherited protected configuration');
// The production runner releases stdin only after the spawn callback persists the child identity.
for await (const _chunk of process.stdin) { /* Discard the synthetic prompt. */ }
if (mode === 'repair-verify') {
  await writeFile('app.mjs', 'import { widget } from "widget";\nexport const value = (widget.stable ?? widget.legacy)();\n');
  await writeFile(join(root, 'verify-binding'), JSON.stringify({ runId, cwd: process.cwd(), admin }), { flag: 'wx', flush: true });
  await writeFile(join(root, 'repair-complete'), 'verified edit not replayed', { flag: 'wx', flush: true });
  process.stdout.write(JSON.stringify({ status: 'completed' }));
} else if (mode === 'pause-local' || mode === 'repair-local') {
  const { birthtimeNs, ino } = await lstat(admin, { bigint: true });
  const identity = `${birthtimeNs}:${ino}`;
  if (mode === 'pause-local') {
    await writeFile(join(root, 'old-admin-id'), identity);
    await writeFile('app.mjs', 'export const value = "partial tracked edit";\n');
    await writeFile(join(root, 'barrier'), JSON.stringify({ runId, childPid: process.pid, cwd: process.cwd(), admin }), { flag: 'wx', flush: true });
    setInterval(() => {}, 1000);
  } else {
    assert.equal(identity, await readFile(join(root, 'old-admin-id'), 'utf8'));
    assert.match(await readFile('app.mjs', 'utf8'), /widget\.legacy\?\.\(\)/);
    await writeFile('app.mjs', 'import { widget } from "widget";\nexport const value = (widget.stable ?? widget.legacy)();\n');
    await writeFile(join(root, 'repair-complete'), 'in-place rollback verified', { flag: 'wx', flush: true });
    process.stdout.write(JSON.stringify({ status: 'completed' }));
  }
} else if (mode === 'pause') {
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
