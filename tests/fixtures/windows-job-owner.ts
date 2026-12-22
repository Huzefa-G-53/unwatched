import { writeFile } from 'node:fs/promises';
import { runCommand } from '../../src/engine/process-runner.js';
import { captureProcessIdentity } from '../../src/engine/process-identity.js';

const cwd = process.argv[2]!;
const marker = process.argv[3]!;
const descendant = `const fs = require('node:fs');
fs.writeFileSync('descendant.pid', String(process.pid));
setInterval(() => fs.appendFileSync('descendant.log', 'write\\n'), 20);`;
const writer = `const { spawn } = require('node:child_process');
spawn(process.execPath, ['-e', ${JSON.stringify(descendant)}], { detached: true, stdio: 'ignore' }).unref();
setInterval(() => {}, 1000);`;
const owner = await captureProcessIdentity();
try {
  await runCommand(process.execPath, ['-e', writer], { cwd, timeoutMs: 40_000, onSpawn: async (childPid, windowsJob) => {
    await writeFile(marker, JSON.stringify({ ...owner, ownerPid: process.pid, childPid, windowsJob }), { flush: true });
  } });
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
