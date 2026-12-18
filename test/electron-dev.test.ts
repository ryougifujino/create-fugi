import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { ElectronController } from '../template-assets/electron-dev/electron-controller.ts';
import { ProcessSupervisor } from '../template-assets/electron-dev/process-supervisor.ts';

async function createDevApp(context: TestContext) {
  const appDir = await mkdtemp(path.join(tmpdir(), 'fugi-electron-dev-'));
  const electronEntryPath = path.join(appDir, 'index.js');
  await writeFile(
    electronEntryPath,
    `process.on('SIGTERM', () => {});
    require('node:fs').appendFileSync('pids', process.pid + '\\n');
    setTimeout(() => process.exit(0), 10000);`,
  );
  const supervisor = new ProcessSupervisor({ cwd: appDir, pnpmCommand: process.execPath, onUnexpectedExit: assert.fail });
  context.after(async () => {
    await supervisor.stopAll();
    await rm(appDir, { recursive: true, force: true });
  });

  function waitForStart(count: number) {
    return context.waitFor(async () => {
      const pids = (await readFile(path.join(appDir, 'pids'), 'utf8')).trim().split('\n');
      assert.equal(pids.length, count);
      const pid = Number(pids.at(-1));
      assert.ok(pid > 1);
      return pid;
    }, { timeout: 3000 });
  }
  return { appDir, electronEntryPath, supervisor, waitForStart };
}

test('a bundle rebuild replaces Electron even if it ignores SIGTERM', async (context) => {
  const { appDir, electronEntryPath, supervisor, waitForStart } = await createDevApp(context);
  const controller = new ElectronController({
    appDir,
    electronBinary: process.execPath,
    electronEntryPath,
    electronEntryWatchIntervalMs: 20,
    electronShutdownGraceMs: 100,
    log: () => {},
    onStopped: () => assert.fail('Unexpected stop during restart'),
    onUnexpectedExit: assert.fail,
    supervisor,
  });
  context.after(() => controller.stopWatching());
  controller.setElectronEntryMtime((await stat(electronEntryPath)).mtimeMs);
  controller.watchElectronEntry();
  controller.start();
  const original = await waitForStart(1);
  const updated = new Date(Date.now() + 1000);
  await utimes(electronEntryPath, updated, updated);
  const replacement = await waitForStart(2);
  assert.throws(() => process.kill(original, 0), { code: 'ESRCH' });
  assert.ok(process.kill(replacement, 0));
});

test('stopping dev terminates a watcher that outlives pnpm', { skip: process.platform === 'win32' }, async (context) => {
  const { appDir, supervisor, waitForStart } = await createDevApp(context);
  // Stand in for pnpm with a wrapper that does not forward signals to its child.
  await writeFile(path.join(appDir, 'exec'), "require('node:child_process').spawn(process.execPath, ['.']);");
  supervisor.spawnPnpmCommand(['exec', 'tsdown', '--watch'], 'bundle watcher');
  const watcher = await waitForStart(1);
  await supervisor.stopAll();
  await context.waitFor(() => assert.throws(() => process.kill(watcher, 0), { code: 'ESRCH' }));
});
