import { stripVTControlCharacters } from 'node:util';
import chalk from 'chalk';

export const color = {
  heading: chalk.bold.cyan,
  subheading: chalk.bold.blue,
  info: chalk.cyan,
  success: chalk.green,
  warning: chalk.yellow,
  error: chalk.red,
  muted: chalk.gray,
};

export function writeTuiLine(message = '') {
  process.stderr.write(`${message}\n`);
}

function visibleLength(message: string) {
  return stripVTControlCharacters(message).length;
}

function fitTuiText(message: string, width: number) {
  if (visibleLength(message) <= width) {
    return message;
  }

  return `${stripVTControlCharacters(message).slice(0, Math.max(0, width - 1))}…`;
}

function padTuiText(message: string, width: number) {
  const fittedMessage = fitTuiText(message, width);
  return `${fittedMessage}${' '.repeat(Math.max(0, width - visibleLength(fittedMessage)))}`;
}

export function renderTuiPanel(title: string, rows: string[], borderColor = color.info) {
  const availableWidth = Math.max(2, (process.stderr.columns || 80) - 4);
  const desiredWidth = Math.max(
    visibleLength(title) + 1,
    36,
    ...rows.map((row) => visibleLength(row)),
  );
  const contentWidth = Math.min(availableWidth, desiredWidth);
  const fittedTitle = fitTuiText(title, contentWidth - 1);
  const topRule = '─'.repeat(Math.max(0, contentWidth - visibleLength(fittedTitle) - 1));

  writeTuiLine(borderColor(`╭─ ${fittedTitle} ${topRule}╮`));
  for (const row of rows) {
    writeTuiLine(
      `${borderColor('│')} ${padTuiText(row, contentWidth)} ${borderColor('│')}`,
    );
  }
  writeTuiLine(borderColor(`╰${'─'.repeat(contentWidth + 2)}╯`));
}

export function pluralize(count: number, singular: string, plural = `${singular}s`) {
  return `${count} ${count === 1 ? singular : plural}`;
}

export function renderTuiHeader({ title, run, templateCount, report }: {
  title: string;
  run: string;
  templateCount: number;
  report: string;
}) {
  writeTuiLine();
  renderTuiPanel(
    title,
    [
      `${color.muted('Run')}     ${color.info(run)}`,
      `${color.muted('Scope')}   ${pluralize(templateCount, 'template')}`,
      `${color.muted('Report')}  ${report}`,
    ],
    color.heading,
  );
}

export function renderTuiTemplateHeader({
  index,
  total,
  templateLabel,
  detail,
}: { index: number; total: number; templateLabel: string; detail: string }) {
  writeTuiLine();
  writeTuiLine(
    `${color.info('◆')} ${chalk.bold(templateLabel)} ${color.muted(`${index}/${total}`)}`,
  );
  writeTuiLine(`${color.muted('│')} ${detail}`);
}

export function formatDuration(durationMs: number) {
  return `${(durationMs / 1000).toFixed(1)}s`;
}
