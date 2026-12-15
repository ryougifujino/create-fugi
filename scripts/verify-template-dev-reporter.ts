import { closeSync, openSync, writeSync } from 'node:fs';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import ora from 'ora';
import {
  color,
  formatDuration,
  renderTuiHeader,
  renderTuiPanel,
  renderTuiTemplateHeader,
  writeTuiLine,
} from './template-tui.ts';
import type { RunnableTemplate } from './verify-template-dev.ts';

type Result = 'passed' | 'reviewed' | 'failed' | 'quit';
export type LogSource = 'stdout' | 'stderr' | 'system';

export type DevReporter = ReturnType<typeof createDevReporter>;
export type DevProgress = Pick<DevReporter, 'setPhase' | 'appendLog'>;

const maxFailureLines = 25;

function outputMode() {
  if (process.env.VERIFY_TEMPLATE_DEV_VERBOSE === '1') return 'verbose';
  return process.stderr.isTTY ? 'tui' : 'plain';
}

export function renderDryRun(templates: RunnableTemplate[], skipped: string[]) {
  const rows = templates.map(({ name, devCommand }, index) =>
    `${String(index + 1).padStart(2)}. ${name} · ${devCommand}`,
  );
  if (skipped.length > 0) {
    rows.push(`Skipped (no root dev script): ${skipped.join(', ')}`);
  }
  const title = 'verify-template-dev · dry run';
  const summary = `Found ${templates.length} runnable templates. No dev server was started.`;
  if (outputMode() === 'tui') {
    renderTuiPanel(title, rows, color.heading);
    writeTuiLine(color.muted(summary));
  } else {
    console.log([title, ...rows, summary].join('\n'));
  }
}

export function createDevReporter({ auto, total, logPath }: { auto: boolean; total: number; logPath: string }) {
  const mode = outputMode();
  const title = auto ? 'verify-template-dev:auto' : 'verify-template-dev';
  const run = auto ? 'Verify template dev scripts' : 'Review template dev scripts';
  const report = path.basename(logPath);
  const startedAt = Date.now();
  const log = openSync(logPath, 'w');
  const logLine = (message: string) => writeSync(log, `${stripVTControlCharacters(message)}\n`);
  // Keep key presses and SIGINT available to the runner while Ora is active.
  const spinner = mode === 'tui' ? ora({ stream: process.stderr, discardStdin: false }) : null;
  const logTail: string[] = [];
  let templateStartedAt = 0;
  let succeeded = 0;
  let failed = 0;
  let quit = false;

  logLine(`=== ${title} · ${new Date(startedAt).toISOString()} ===`);
  if (spinner) {
    renderTuiHeader({ title, run, templateCount: total, report });
  }

  return {
    start(template: RunnableTemplate, index: number) {
      templateStartedAt = Date.now();
      logTail.length = 0;
      const templateLabel = `templates/${template.name}`;
      const detail = `pnpm dev · ${template.devCommand}`;
      const heading = `[${index}/${total}] ${template.name} · pnpm dev`;
      logLine(`\n${heading} · ${template.devCommand}`);
      if (spinner) {
        renderTuiTemplateHeader({ index, total, templateLabel, detail });
      } else {
        console.log(heading);
      }
    },
    setPhase(message: string) {
      logLine(message);
      if (spinner) {
        spinner.text = color.info(message);
        if (!spinner.isSpinning) spinner.start();
      } else if (!auto || mode === 'verbose') {
        console.log(`  ${message}`);
      }
    },
    appendLog(chunk: string, source: LogSource = 'stdout') {
      for (const raw of stripVTControlCharacters(chunk).split(/[\r\n]/)) {
        // oxlint-disable-next-line no-control-regex
        const line = raw.replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, '').trimEnd();
        if (!line) continue;
        const entry = `[${source}] ${line}`;
        logLine(entry);
        if (auto && mode !== 'verbose') {
          logTail.push(entry);
          if (logTail.length > maxFailureLines) logTail.shift();
        } else if (spinner) {
          const text = source === 'stdout' ? line : color.muted(line);
          writeTuiLine(`${color.muted('│')} ${text}`);
        } else {
          (source === 'stderr' ? process.stderr : process.stdout).write(`${line}\n`);
        }
      }
    },
    finish(status: Result, detail: string) {
      const duration = formatDuration(Date.now() - templateStartedAt);
      const label = status === 'passed' ? 'PASS' : status === 'failed' ? 'FAIL' : status.toUpperCase();
      logLine(`${label} (${duration}) ${detail}`);
      if (status === 'failed') failed++;
      else if (status === 'quit') quit = true;
      else succeeded++;

      if (spinner) {
        const task = `pnpm dev (${duration})`;
        const style = status === 'failed' ? color.error : status === 'quit' ? color.warning : color.success;
        if (status === 'failed') spinner.fail(style(task));
        else if (status === 'quit') spinner.warn(style(task));
        else spinner.succeed(style(task));
        writeTuiLine(`${color.muted('└')} ${style(status)} ${color.muted('·')} ${detail}`);
      } else if (status === 'failed') {
        console.error(`  ${label} ${detail}`);
      } else {
        console.log(`  ${label} ${detail}`);
      }
      if (status === 'failed') {
        for (const line of logTail) writeTuiLine(`    ${line}`);
      }
    },
    summary(skipped: string[]) {
      const duration = formatDuration(Date.now() - startedAt);
      const status = quit ? 'Review stopped' : failed > 0 ? 'Finished with failures' : 'Completed';
      const outcome = auto ? 'passed' : 'reviewed';
      const results = `${succeeded} ${outcome}, ${failed} failed, ${skipped.length} skipped`;
      const skipDetail = `Skipped (no root dev script): ${skipped.join(', ')}`;
      logLine(`\n=== ${status} (${duration}) ===\n${results}`);
      if (skipped.length > 0) logLine(skipDetail);
      if (spinner) {
        const style = quit ? color.warning : failed > 0 ? color.error : color.success;
        writeTuiLine();
        renderTuiPanel(status, [
          `${color.muted('Templates')}  ${style(`${succeeded}/${total} ${outcome} · ${failed} failed`)}`,
          `${color.muted('Skipped')}    ${skipped.length}`,
          `${color.muted('Duration')}   ${duration}`,
          `${color.muted('Report')}     ${report}`,
        ], style);
        if (skipped.length > 0) writeTuiLine(color.warning(skipDetail));
      } else {
        console.log(`\n${results}`);
        if (skipped.length > 0) console.log(skipDetail);
      }
    },
    close() {
      if (spinner?.isSpinning) spinner.stop();
      closeSync(log);
    },
  };
}
