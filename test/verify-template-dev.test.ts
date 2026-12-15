import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { stripVTControlCharacters } from 'node:util';
import { verifyTemplate, verifyTemplates } from '../scripts/verify-template-dev-auto.ts';
import { createDevReporter, renderDryRun } from '../scripts/verify-template-dev-reporter.ts';
import { findRunningProcessGroups } from '../scripts/verify-template-dev.ts';

const template = { name: 'react', absolutePath: '/repo/templates/react', devCommand: 'vite' };

function captureTerminal(context: TestContext, columns = 80) {
  let output = '';
  const terminal = {
    isTTY: true,
    columns,
    write(text: string) {
      output += text;
      return true;
    },
  };
  // Keep Ora's output deterministic without running its animation timer.
  context.mock.property(process, 'env', { ...process.env, TERM: 'dumb', VERIFY_TEMPLATE_DEV_VERBOSE: '0' });
  context.mock.getter(process, 'stderr', () => terminal);
  return () => stripVTControlCharacters(output);
}

async function createReport(context: TestContext, auto: boolean) {
  const dir = await mkdtemp(path.join(tmpdir(), 'fugi-dev-report-'));
  context.after(() => rm(dir, { recursive: true, force: true }));
  const logPath = path.join(dir, 'verify-template-dev-report.log');
  const reporter = createDevReporter({ auto, total: 2, logPath });
  context.after(() => reporter.close());
  return { reporter, logPath };
}

test('manual review keeps live logs, controls and a partial summary in terminal history', async (context) => {
  const output = captureTerminal(context);
  const { reporter } = await createReport(context, false);
  reporter.start(template, 1);
  reporter.setPhase('Running · c continue · q quit · Ctrl+C abort');
  reporter.appendLog('Local: http://localhost:5173/');
  reporter.finish('reviewed', 'Stopped dev server');
  reporter.start({ ...template, name: 'solid' }, 2);
  reporter.finish('quit', 'Stopped dev server');
  reporter.summary([]);

  assert.match(output(), /╭─ verify-template-dev /);
  assert.match(output(), /◆ templates\/react 1\/2/);
  assert.match(output(), /│ pnpm dev · vite/);
  assert.match(output(), /c continue · q quit · Ctrl\+C abort/);
  assert.match(output(), /│ Local: http:\/\/localhost:5173\//);
  assert.match(output(), /└ reviewed · Stopped dev server/);
  assert.match(output(), /╭─ Review stopped /);
  assert.match(output(), /1\/2 reviewed · 0 failed/);
});

test('auto verification keeps full logs in the report and shows only the failed template tail', async (context) => {
  const output = captureTerminal(context);
  const { reporter, logPath } = await createReport(context, true);
  reporter.start(template, 1);
  reporter.setPhase('Checking counter…');
  reporter.appendLog('\u001B[32mSuccessful template output\u001B[0m\rbuilding 50%\r\n');
  reporter.finish('passed', 'counter changed from 0 to 1');
  reporter.start({ ...template, name: 'solid' }, 2);
  for (let index = 0; index < 30; index++) reporter.appendLog(`line ${index}`);
  reporter.appendLog('Build error', 'stderr');
  reporter.finish('failed', 'Dev server exited');
  reporter.summary(['library']);

  assert.match(output(), /╭─ verify-template-dev:auto /);
  assert.match(output(), /└ passed · counter changed from 0 to 1/);
  assert.match(output(), /└ failed · Dev server exited/);
  assert.doesNotMatch(output(), /Successful template output|line 0\b/);
  assert.match(output(), /line 29/);
  assert.match(output(), /\[stderr\] Build error/);
  assert.match(output(), /╭─ Finished with failures /);
  assert.match(output(), /1\/2 passed · 1 failed/);
  assert.match(output(), /Skipped \(no root dev script\): library/);
  assert.match(output(), /verify-template-dev-report.log/);
  const report = await readFile(logPath, 'utf8');
  assert.match(report, /\[stdout\] Successful template output\n\[stdout\] building 50%\n/);
  assert.match(report, /line 0\b/);
  assert.match(report, /1 passed, 1 failed, 1 skipped/);
  assert.equal(report, stripVTControlCharacters(report));
});

test('dry runs fit long commands into a narrow terminal panel', (context) => {
  const output = captureTerminal(context, 32);
  renderDryRun([{ ...template, devCommand: 'pnpm --filter @mono-node/node dev' }], []);
  const lines = output().trim().split('\n');
  assert.match(lines[0]!, /╭─ verify-template-dev/);
  assert.match(lines[1]!, /react · pnpm.*…/);
  assert.ok(lines.slice(0, -1).every((line) => line.length <= 32));
  assert.match(lines.at(-1)!, /No dev server was started/);
});

test('non-interactive verification reports failures in plain text and continues', async (context) => {
  const previousExitCode = process.exitCode;
  context.after(() => {
    process.exitCode = previousExitCode;
  });
  context.mock.getter(process, 'stderr', () => ({ isTTY: false }));
  context.mock.property(process, 'env', { ...process.env, VERIFY_TEMPLATE_DEV_VERBOSE: '0' });
  const output: string[] = [];
  context.mock.method(console, 'log', (message: string) => output.push(message));
  context.mock.method(console, 'error', (message: string) => output.push(message));
  const { reporter } = await createReport(context, true);
  const startDev = () => {
    throw new Error('Could not start Vite');
  };
  await verifyTemplates([template, { ...template, name: 'unknown' }], startDev, 'pnpm', reporter);
  reporter.summary([]);

  assert.equal(process.exitCode, 1);
  assert.deepEqual(output, [
    '[1/2] react · pnpm dev',
    '  FAIL Could not start Vite',
    '[2/2] unknown · pnpm dev',
    '  FAIL No automated check defined for this template.',
    '\n0 passed, 2 failed, 0 skipped',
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
