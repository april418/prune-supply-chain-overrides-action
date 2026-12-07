import path from 'node:path';
import * as core from '@actions/core';
import { readActionInputs } from './config.js';
import { actionsLogger } from './util/logger.js';
import { prune } from './prune.js';
import { LockfileRegenerationError } from './lockfile/regenerate.js';
import type { PrunerReport } from './types.js';
import { createPullRequest } from './github/pr.js';
import { resolveDefaultBranch } from './github/default-branch.js';

export async function run(): Promise<void> {
  const inputs = readActionInputs();
  const logger = actionsLogger;

  const result = await prune(inputs, logger, {
    onPruned: (reports, changed) => {
      core.setOutput('changed', changed ? 'true' : 'false');
      core.setOutput('pruned', JSON.stringify(reports));
    },
  }).catch((err: unknown) => {
    if (err instanceof LockfileRegenerationError) {
      throw new Error(`${err.message} No pull request was created.`, { cause: err });
    }
    throw err;
  });
  if (!result.changed) {
    logger.info('No stale entries found. Nothing to commit.');
    return;
  }

  const { cwd, reports, totalRemoved, changedFiles } = result;
  await writeSummary(reports);

  if (inputs.dryRun) {
    logger.info(
      `[dry-run] ${totalRemoved} entries would be removed across ${changedFiles.length} file(s).`,
    );
    return;
  }
  if (!inputs.createPr) {
    logger.info(
      `Wrote changes to ${changedFiles.length} file(s); create-pr is false so leaving them in the working tree.`,
    );
    return;
  }
  if (!inputs.githubToken) {
    core.setFailed('github-token is required to create a pull request.');
    return;
  }

  const base = inputs.prBase || (await resolveDefaultBranch(inputs.githubToken, cwd, logger));
  const pr = await createPullRequest({
    cwd,
    token: inputs.githubToken,
    branch: inputs.prBranch,
    base,
    title: inputs.prTitle,
    commitMessage: inputs.commitMessage,
    labels: inputs.prLabels,
    changedFiles: [...new Set(changedFiles.map((f) => path.relative(cwd, f)))],
    reports,
    logger,
  });
  core.setOutput('pr-number', String(pr.number));
  core.setOutput('pr-url', pr.url);
}

async function writeSummary(reports: PrunerReport[]): Promise<void> {
  if (!process.env.GITHUB_STEP_SUMMARY) return;
  const summary = core.summary.addHeading('Pruned supply-chain overrides', 2);
  for (const report of reports) {
    if (report.removed.length === 0) continue;
    summary.addHeading(report.pruner, 3);
    summary.addTable([
      [
        { data: 'Key', header: true },
        { data: 'Value', header: true },
        { data: 'Reason', header: true },
      ],
      ...report.removed.map((e) => [e.key, e.value ?? '', e.reason]),
    ]);
  }
  await summary.write();
}

run().catch((err) => {
  core.setFailed(err instanceof Error ? err.message : String(err));
  if (err instanceof Error && err.stack) core.debug(err.stack);
});
