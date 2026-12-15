import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { verifyTemplate } from '../scripts/verify-template-dev-auto.ts';
import {
  findRunningProcessGroups,
  renderDashboard,
  sanitizeLogChunk,
  stripAnsi,
} from '../scripts/verify-template-dev.ts';

const dashboardState = {
  templates: [
    {
      name: 'react',
      absolutePath: '/repo/templates/react',
      devCommand: 'vite',
      status: 'running',
      detail: 'pnpm dev',
    },
    {
      name: 'mono-node',
      absolutePath: '/repo/templates/mono-node',
      devCommand: 'pnpm --filter @mono-node/node dev',
      status: 'pending',
      detail: 'waiting',
    },
  ],
  currentIndex: 0,
  phase: 'Starting dev server…',
  logs: [
    {
      text: 'VITE ready in 120 ms',
      source: 'stdout',
    },
  ],
};

test('renderDashboard renders a full dashboard within the terminal dimensions', () => {
  const output = stripAnsi(
    renderDashboard(dashboardState, {
      columns: 80,
      rows: 24,
      frame: 0,
    }),
  );
  const lines = output.split('\n');

  assert.ok(lines.length <= 24);
  assert.ok(lines.every((line) => [...line].length <= 80));
  assert.match(output, /Template Dev Review/);
  assert.match(output, /react/);
  assert.match(output, /VITE ready in 120 ms/);
  assert.match(output, /c continue \/ stop current/);
});

test('renderDashboard switches to a compact layout for narrow terminals', () => {
  const output = stripAnsi(
    renderDashboard(dashboardState, {
      columns: 40,
      rows: 12,
      frame: 1,
    }),
  );
  const lines = output.split('\n');

  assert.ok(lines.length <= 12);
  assert.ok(lines.every((line) => [...line].length <= 40));
  assert.match(output, /react/);
  assert.match(output, /c continue/);
});

test('sanitizeLogChunk removes terminal control sequences and splits carriage returns', () => {
  assert.deepEqual(sanitizeLogChunk('\u001B[32mready\u001B[0m\rbuilding 50%\r\n'), [
    'ready',
    'building 50%',
  ]);
});

test('tracks nested dev process groups after pnpm exits and its children are reparented', () => {
  const running = findRunningProcessGroups(
    '100 50 100 S\n101 100 101 S\n102 101 102 S\n200 50 200 S',
    new Set([100]),
  );
  assert.deepEqual(running, new Set([100, 101, 102]));

  const remaining = findRunningProcessGroups(
    '101 1 101 Z\n102 1 102 S\n103 102 103 S\n200 50 200 S',
    running,
  );
  assert.deepEqual(remaining, new Set([102, 103]));
});

test('auto verification installs Electron before starting the 60 second dev timeout', async (context) => {
  const absolutePath = await mkdtemp(path.join(tmpdir(), 'fugi-electron-'));
  context.after(() => rm(absolutePath, { recursive: true, force: true }));
  const desktop = path.join(absolutePath, 'apps', 'desktop');
  await mkdir(desktop, { recursive: true });
  // Use `node exec install-electron` in place of pnpm so the test needs no network.
  await writeFile(path.join(desktop, 'exec'), "require('node:fs').writeFileSync(process.argv[2], 'done');");

  const events: string[] = [];
  const timeout = AbortSignal.timeout;
  context.mock.method(AbortSignal, 'timeout', (ms: number) => {
    if (existsSync(path.join(desktop, 'install-electron'))) events.push('installed');
    events.push(`timeout ${ms}`);
    return timeout(ms);
  });
  const template = { name: 'mono-electron-react', absolutePath, devCommand: 'dev' };
  const startDev = () => {
    events.push('dev');
    throw new Error('Stop before opening a real window');
  };
  await assert.rejects(
    verifyTemplate(template, startDev, process.execPath, new AbortController().signal),
    /Stop before opening a real window/,
  );
  assert.deepEqual(events, ['installed', 'timeout 60000', 'dev']);
});
