---
name: update-template-deps
description: Update dependencies across create-fugi templates, verify their dev scripts automatically, and fix failures. Use when asked to upgrade template dependencies in this repository.
---

# Update template dependencies

Run these steps in order from the repository root.

1. Run `pnpm up-template-deps`. Review `up-template-deps-report.log` for failed updates, failed or skipped checks, and dependency warnings. Fix any problems and rerun this step until it passes.
2. Run `pnpm verify-template-dev:auto`. For each failure, inspect the affected template's output in `verify-template-dev-report.log`, fix the cause, and rerun automatic verification. If a fix changes dependencies or code covered by the first step, repeat both steps in order.

Keep fixes focused on the affected templates and preserve the existing checks. Edit shared Electron dev scripts in `template-assets/electron-dev/` because verification replaces the copies under `apps/desktop/scripts/dev/`.

If an environment issue blocks progress, report the failing step and what remains unverified. Otherwise, summarize the dependency changes, fixes, and results of both steps in chat.