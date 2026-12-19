import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createLockedProbeManifest, hashProbeFile, resolveSafeProbePath, verifyProbeLock } from '../src/engine/probe-lock.js';

const digest = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
const probePath = '.nightshift/probes/fixture.test.ts';

describe('probe locks', () => {
  let root: string;
  let file: string;

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'nightshift probe ')));
    await mkdir(join(root, '.nightshift', 'probes'), { recursive: true });
    file = join(root, probePath);
    await writeFile(file, Buffer.from([97, 98, 99]));
  });
  afterEach(async () => { await rm(root, { recursive: true, maxRetries: 3, retryDelay: 100 }); });

  it.each(['../escape.test.ts', '..\\escape.test.ts', '.nightshift/probes/a/../fixture.test.ts'])('rejects traversal: %s', (input) => {
    expect(() => resolveSafeProbePath(root, input)).toThrow('Invalid probe path');
  });

  it('rejects an absolute path outside the probes directory', () => {
    expect(() => resolveSafeProbePath(root, join(root, 'escape.test.ts'))).toThrow('outside');
  });

  it('rejects a nested symlink or junction pointing outside the probes directory', async () => {
    const outside = join(root, 'outside');
    await mkdir(outside);
    await writeFile(join(outside, 'fixture.test.ts'), 'outside');
    await symlink(outside, join(root, '.nightshift', 'probes', 'redirect'), 'junction');
    expect(() => resolveSafeProbePath(root, 'redirect/fixture.test.ts')).toThrow('escapes');
  });

  it('rejects a redirected probes directory', async () => {
    const directory = join(root, '.nightshift', 'probes');
    const outside = join(root, 'outside');
    await rm(directory, { recursive: true });
    await mkdir(outside);
    await writeFile(join(outside, 'fixture.test.ts'), 'outside');
    await symlink(outside, directory, 'junction');
    await expect(hashProbeFile(root, probePath)).rejects.toThrow('redirected');
  });

  it('creates a validated portable manifest and detects a one-byte edit', async () => {
    expect(await hashProbeFile(root, 'fixture.test.ts')).toBe(digest);
    const manifest = await createLockedProbeManifest(root, 'fixture-2', file, ['keeps totals']);
    expect(manifest).toEqual({ idempotencyKey: 'fixture-2', probeFilePath: probePath, probeSha256: digest, testCaseNames: ['keeps totals'] });
    expect(await verifyProbeLock(root, manifest)).toEqual({ valid: true, expectedSha256: digest, actualSha256: digest });
    await writeFile(file, Buffer.from([97, 98, 100]));
    const result = await verifyProbeLock(root, manifest);
    expect(result).toMatchObject({ valid: false, expectedSha256: digest, actualSha256: expect.stringMatching(/^[a-f0-9]{64}$/), reason: expect.stringContaining('does not match') });
    expect(result.actualSha256).not.toBe(digest);
  });

  it('fails closed for missing files and unsafe or invalid manifests', async () => {
    const manifest = await createLockedProbeManifest(root, 'fixture-2', probePath, []);
    await rm(file);
    await expect(hashProbeFile(root, probePath)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(verifyProbeLock(root, manifest)).resolves.toMatchObject({ valid: false, actualSha256: null, reason: 'Probe file is missing' });
    for (const invalid of [{ ...manifest, probeFilePath: '../escape.test.ts' }, { ...manifest, probeSha256: 'invalid' }]) {
      await expect(verifyProbeLock(root, invalid)).resolves.toMatchObject({ valid: false, actualSha256: null });
    }
  });
});
