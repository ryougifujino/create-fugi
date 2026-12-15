import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import readline, { type Key } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { syncElectronDevScripts } from './sync-electron-dev.ts';
import { createDevReporter, renderDryRun, type DevProgress, type DevReporter } from './verify-template-dev-reporter.ts';

interface RunnableTemplate {
  name: string;
  absolutePath: string;
  devCommand: string;
}

type ReviewAction = 'abort' | 'continue' | 'quit';

interface ChildExit {
  code: number | null;
  signal: NodeJS.Signals | null;
}

const scriptPath = fileURLToPath(import.meta.url);
const scriptDir = path.dirname(scriptPath);
const repoRoot = path.resolve(scriptDir, '..');
const templatesDir = path.join(repoRoot, 'templates');
const pnpmCommand = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
const continueKey = 'c';
const quitKey = 'q';
const stopTimeoutMs = 5_000;
const killTimeoutMs = 2_000;
const processTrackingIntervalMs = 500;
const stopPollIntervalMs = 100;
const execFileAsync = promisify(execFile);
const dryRunEnabled = process.argv.includes('--dry-run');
const autoEnabled = process.argv.includes('--auto');

async function main() {
  const templates = await listTemplates();
  const runnableTemplates = [];
  const skippedTemplates = [];

  for (const template of templates) {
    const packageJsonPath = path.join(template.absolutePath, 'package.json');
    const packageJson = await readPackageJson(packageJsonPath);
    const devCommand = readDevCommand(packageJson);

    if (devCommand === null) {
      skippedTemplates.push(template.name);
      continue;
    }

    runnableTemplates.push({
      ...template,
      devCommand,
    });
  }

  if (runnableTemplates.length === 0) {
    throw new Error(
      `No template package.json with a dev script was found under ${relativeToRepo(templatesDir)}.`,
    );
  }

  if (dryRunEnabled) {
    renderDryRun(runnableTemplates, skippedTemplates);
    return;
  }

  if (!autoEnabled && (!process.stdin.isTTY || !process.stderr.isTTY)) {
    throw new Error(
      'verify-template-dev requires an interactive TTY. Use --auto for non-interactive verification.',
    );
  }

  await syncElectronDevScripts();

  const reporter = createDevReporter({
    auto: autoEnabled,
    total: runnableTemplates.length,
    logPath: path.join(repoRoot, 'verify-template-dev-report.log'),
  });
  let restoreKeyboard: (() => void) | undefined;
  try {
    if (autoEnabled) {
      const { verifyTemplates } = await import('./verify-template-dev-auto.ts');
      await verifyTemplates(runnableTemplates, startTemplateDev, pnpmCommand, reporter);
    } else {
      restoreKeyboard = setupKeyboard();
      for (const [index, template] of runnableTemplates.entries()) {
        reporter.start(template, index + 1);
        const action = await reviewTemplate(template, reporter);
        if (action === 'quit') break;
      }
    }
    reporter.summary(skippedTemplates);
  } finally {
    restoreKeyboard?.();
    reporter.close();
  }
}

async function listTemplates() {
  const entries = await readdir(templatesDir, { withFileTypes: true });

  return entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => ({
      name: entry.name,
      absolutePath: path.join(templatesDir, entry.name),
    }))
    .sort((left, right) => left.name.localeCompare(right.name));
}

async function readPackageJson(packageJsonPath: string): Promise<{ scripts?: unknown } | null> {
  const packageJsonContent = await readFile(packageJsonPath, 'utf-8');

  return JSON.parse(packageJsonContent);
}

function readDevCommand(packageJson: { scripts?: unknown } | null) {
  const scripts = packageJson?.scripts;

  if (scripts === null || typeof scripts !== 'object') {
    return null;
  }

  return 'dev' in scripts && typeof scripts.dev === 'string' && scripts.dev.trim() !== ''
    ? scripts.dev.trim()
    : null;
}

function setupKeyboard() {
  readline.emitKeypressEvents(process.stdin);

  const wasRaw = process.stdin.isRaw === true;

  process.stdin.setRawMode(true);
  process.stdin.resume();

  return () => {
    if (!wasRaw) {
      process.stdin.setRawMode(false);
    }

    process.stdin.pause();
  };
}

function startTemplateDev(template: RunnableTemplate, env: NodeJS.ProcessEnv = {}) {
  const childProcess = spawn(pnpmCommand, ['dev'], {
    cwd: template.absolutePath,
    env: {
      ...process.env,
      FORCE_COLOR: '0',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
    windowsHide: true,
  });
  const exitPromise = waitForChildExit(childProcess);
  const processTracker =
    process.platform !== 'win32' && childProcess.pid !== undefined
      ? trackProcessGroups(childProcess.pid)
      : null;

  return {
    childProcess,
    exitPromise,
    async stop(logger: Pick<DevProgress, 'appendLog'>) {
      await processTracker?.stopTracking();
      return stopChildProcess(childProcess, exitPromise, logger, processTracker);
    },
  };
}

async function reviewTemplate(template: RunnableTemplate, reporter: DevReporter) {
  const controls = 'c continue · q quit · Ctrl+C abort';
  const { childProcess, exitPromise, stop } = startTemplateDev(template);
  reporter.setPhase(`Running · ${controls}`);

  for (const [source, input] of [['stdout', childProcess.stdout], ['stderr', childProcess.stderr]] as const) {
    readline.createInterface({ input }).on('line', (line) => reporter.appendLog(line, source));
  }

  const actionWaiter = createActionWaiter();
  let firstResult;
  try {
    firstResult = await Promise.race([exitPromise, actionWaiter.promise]);
  } finally {
    actionWaiter.cancel();
  }

  reporter.setPhase('Stopping dev processes…');
  await stop(reporter);

  let action: ReviewAction;
  let detail = 'Stopped dev server';
  let failed = false;
  if (typeof firstResult === 'string') {
    action = firstResult;
  } else {
    detail = `Process exited ${formatExit(firstResult)}`;
    failed = firstResult.code !== 0;
    reporter.setPhase(`${detail} · ${controls}`);
    action = await createActionWaiter().promise;
  }

  if (action === 'abort') throw createAbortError();
  reporter.finish(action === 'quit' ? 'quit' : failed ? 'failed' : 'reviewed', detail);
  return action;
}

function createActionWaiter() {
  let active = true;
  let onKeypress: ((str: string | undefined, key: Key | undefined) => void) | undefined;

  const promise = new Promise<ReviewAction>((resolve) => {
    const handleKeypress = (str: string | undefined, key: Key | undefined) => {
      if (!active) {
        return;
      }

      if (key?.ctrl === true && key.name === 'c') {
        active = false;
        process.stdin.off('keypress', handleKeypress);
        resolve('abort');
        return;
      }

      const pressedKey =
        typeof key?.name === 'string' && key.name !== ''
          ? key.name
          : typeof str === 'string'
            ? str
            : '';
      const normalizedKey = pressedKey.toLowerCase();

      if (normalizedKey === continueKey) {
        active = false;
        process.stdin.off('keypress', handleKeypress);
        resolve('continue');
        return;
      }

      if (normalizedKey === quitKey) {
        active = false;
        process.stdin.off('keypress', handleKeypress);
        resolve('quit');
      }
    };

    onKeypress = handleKeypress;
    process.stdin.on('keypress', handleKeypress);
  });

  return {
    promise,
    cancel() {
      active = false;

      if (onKeypress !== undefined) {
        process.stdin.off('keypress', onKeypress);
      }
    },
  };
}

function waitForChildExit(childProcess: ChildProcess) {
  return new Promise<ChildExit>((resolve, reject) => {
    childProcess.once('error', reject);
    childProcess.once('exit', (code, signal) => {
      resolve({ code, signal });
    });
  });
}

function trackProcessGroups(rootPid: number) {
  let groups = new Set([rootPid]);
  let scanPromise: Promise<Set<number>> | undefined;

  function scan() {
    scanPromise ??= execFileAsync('ps', ['-ax', '-o', 'pid=,ppid=,pgid=,stat='])
      .then(({ stdout }) => {
        groups = findRunningProcessGroups(stdout, groups);
        return groups;
      })
      .finally(() => {
        scanPromise = undefined;
      });
    return scanPromise;
  }

  // Remember groups while pnpm is running, before their members can be reparented.
  const timer = setInterval(() => {
    void scan().catch(() => {
      // Retry during shutdown, where a scan failure can be reported to the user.
    });
  }, processTrackingIntervalMs);
  timer.unref();

  return {
    scan,
    async stopTracking() {
      clearInterval(timer);
      await scanPromise?.catch(() => {});
    },
  };
}

function findRunningProcessGroups(processList: string, groups: ReadonlySet<number>) {
  const childrenByParent = new Map<number, { pid: number; group: number }[]>();
  const pending = [];
  for (const line of processList.trim().split('\n')) {
    const [pidText, parentText, groupText, status] = line.trim().split(/\s+/);
    const group = Number(groupText);
    if (!(group > 1) || !status || status.startsWith('Z')) {
      continue;
    }

    const entry = { pid: Number(pidText), group };
    const parent = Number(parentText);
    const siblings = childrenByParent.get(parent) ?? [];
    siblings.push(entry);
    childrenByParent.set(parent, siblings);

    if (groups.has(entry.group)) {
      pending.push(entry);
    }
  }

  const seen = new Set();
  const runningGroups = new Set<number>();
  for (const { pid, group } of pending) {
    if (seen.has(pid)) {
      continue;
    }
    seen.add(pid);
    runningGroups.add(group);
    pending.push(...(childrenByParent.get(pid) ?? []));
  }
  return runningGroups;
}

async function stopChildProcess(
  childProcess: ChildProcess,
  exitPromise: Promise<ChildExit>,
  logger: Pick<DevProgress, 'appendLog'>,
  processTracker: ReturnType<typeof trackProcessGroups> | null,
) {
  async function stop(signal: NodeJS.Signals, timeoutMs: number) {
    if (processTracker !== null) {
      return stopProcessGroups(processTracker, signal, timeoutMs);
    }
    if (childProcess.exitCode === null && childProcess.signalCode === null) {
      childProcess.kill(signal);
    }
    return (await raceWithTimeout(exitPromise, timeoutMs)) !== null;
  }

  if (await stop('SIGINT', stopTimeoutMs)) {
    return exitPromise;
  }
  logger.appendLog(
    `Dev processes did not exit within ${stopTimeoutMs / 1000}s. Sending SIGKILL…`,
    'system',
  );
  if (await stop('SIGKILL', killTimeoutMs)) {
    return exitPromise;
  }

  throw new Error('Failed to stop all dev processes after SIGINT and SIGKILL.');
}

async function stopProcessGroups(processTracker: ReturnType<typeof trackProcessGroups>, signal: NodeJS.Signals, timeoutMs: number) {
  const signaled = new Set();
  const deadline = performance.now() + timeoutMs;
  do {
    const groups = await processTracker.scan();
    if (groups.size === 0) {
      return true;
    }
    for (const group of groups) {
      if (signaled.has(group)) {
        continue;
      }
      try {
        process.kill(-group, signal);
      } catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) {
          throw error;
        }
      }
      signaled.add(group);
    }
    await delay(stopPollIntervalMs);
  } while (performance.now() < deadline);
  return false;
}

async function raceWithTimeout<T>(promise: Promise<T>, timeoutMs: number) {
  let timeoutId: NodeJS.Timeout | undefined;

  try {
    return await Promise.race([
      promise,
      new Promise<null>((resolve) => {
        timeoutId = setTimeout(() => resolve(null), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timeoutId);
  }
}

function formatExit(exit: ChildExit) {
  if (exit.signal !== null) {
    return `with signal ${exit.signal}`;
  }

  return `with exit code ${exit.code ?? 0}`;
}

function relativeToRepo(targetPath: string) {
  return path.relative(repoRoot, targetPath) || '.';
}

function createAbortError() {
  const error = new Error('Template dev review aborted by user.');
  error.name = 'AbortError';
  return error;
}

const isDirectRun =
  typeof process.argv[1] === 'string' && path.resolve(process.argv[1]) === scriptPath;

if (isDirectRun) {
  try {
    await main();
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') {
      process.exitCode = 130;
    } else {
      process.exitCode = 1;
    }

    if (error instanceof Error) {
      process.stderr.write(`${error.message}\n`);
    } else {
      process.stderr.write(`Unexpected error: ${String(error)}\n`);
    }
  }
}

export type { RunnableTemplate, startTemplateDev };
export { findRunningProcessGroups };
