import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { collectDashboardSnapshot, createDashboardServer } from '../scripts/dashboard.js';

describe('read-only local dashboard', () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'nightshift-dash-'));
    await writeFile(join(root, '.env'), 'GITHUB_TOKEN=must-never-appear-in-dashboard\n');
    await writeFile(join(root, 'repos.json'), JSON.stringify([{
      id: 'maildev',
      name: 'MailDev <script>alert(1)</script>',
      baseBranch: 'main',
      maxOpenPrs: 3,
      sonarProjectKey: 'org_maildev',
      repoUrl: 'https://github.com/example/maildev',
    }]));
    const passId = '11111111-1111-1111-1111-111111111111';
    const overnightId = '22222222-2222-2222-2222-222222222222';
    await mkdir(join(root, 'runs', passId), { recursive: true });
    await mkdir(join(root, 'runs', overnightId), { recursive: true });
    await writeFile(join(root, 'runs', 'night-shift.log'),
      '[2026-12-23T10:00:00.000Z] [SHIFT_STARTED] mode=publish\nGITHUB_TOKEN=ghp_12345678901234567890123456789012\n');
    await writeFile(join(root, 'runs', passId, 'shift.json'), JSON.stringify({
      status: 'RUNNING',
      mode: 'publish',
      startedAt: '2026-12-23T10:00:00.000Z',
      updatedAt: '2026-12-23T10:05:00.000Z',
      totalPasses: 1,
      queue: [{
        status: 'COMPLETED',
        outcome: 'PROMOTED_READY',
        pullNumber: 12,
        candidate: { packageName: 'express', currentVersion: '4.19.0', targetVersion: '4.21.0' },
        report: { prUrl: 'https://github.com/example/maildev/pull/12' },
      }],
    }));
    await writeFile(join(root, 'runs', overnightId, 'overnight.json'), JSON.stringify({
      startedAt: '2026-12-23T10:00:00.000Z',
      updatedAt: '2026-12-23T10:06:00.000Z',
      stop: null,
      passes: [passId],
      policy: { localOnly: false },
    }));
    await writeFile(join(root, 'runs', overnightId, 'morning-report.html'), '<h1>Morning Report Fixture</h1>');
    await writeFile(join(root, 'runs', overnightId, 'morning-report.json'), JSON.stringify({
      startedAt: '2026-12-23T10:00:00.000Z',
      endedAt: '2026-12-23T10:06:00.000Z',
      runStatus: 'COMPLETED',
      upgrades: [{ status: 'PROMOTED_READY', stageSummary: { rawUpgrade: 'BEHAVIORAL_REGRESSION' } }],
    }));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('collects repos, latest overnight shift, reports, and redacted logs without reading .env', async () => {
    const snapshot = await collectDashboardSnapshot({ rootDir: root });
    expect(snapshot.repos[0]).toMatchObject({ id: 'maildev', baseBranch: 'main', maxOpenPrs: 3 });
    expect(snapshot.latestShift).toMatchObject({
      kind: 'overnight',
      status: 'RUNNING',
      mode: 'publish',
      passesCount: 1,
      counts: { COMPLETED: 1, FAILED: 0, IN_PROGRESS: 0, PENDING: 0, SKIPPED_WIP: 0 },
    });
    expect(snapshot.reports[0]).toMatchObject({ runStatus: 'COMPLETED', readyPrs: 1, regressions: 1, hasHtml: true, hasJson: true });
    expect(JSON.stringify(snapshot)).not.toContain('must-never-appear-in-dashboard');
    expect(JSON.stringify(snapshot)).not.toContain('ghp_1234567890');
    expect(snapshot.recentLog.join('\n')).toContain('[REDACTED]');
  });

  it('serves escaped HTML, reports, and status JSON while blocking writes and traversal', async () => {
    const server = createDashboardServer({ rootDir: root });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing server address');
    const base = `http://127.0.0.1:${address.port}`;
    try {
      const home = await fetch(`${base}/`);
      const html = await home.text();
      expect(home.status).toBe(200);
      expect(html).toContain('Shift Dashboard');
      expect(html).toContain('maildev');
      expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
      expect(html).not.toContain('<script>alert(1)</script>');
      expect(html).toContain('Morning Reports');
      expect(html).not.toContain('must-never-appear-in-dashboard');

      const report = await fetch(`${base}/reports/22222222-2222-2222-2222-222222222222`);
      expect(report.status).toBe(200);
      expect(await report.text()).toContain('Morning Report Fixture');

      const traversal = await fetch(`${base}/reports/..%2F.env`);
      expect(traversal.status).toBe(404);

      const post = await fetch(`${base}/`, { method: 'POST' });
      expect(post.status).toBe(405);
    } finally {
      server.closeAllConnections();
      await new Promise<void>(resolve => { server.close(() => resolve()); });
    }
  });
});
