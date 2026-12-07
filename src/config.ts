import { access } from 'node:fs/promises';
import path from 'node:path';
import * as core from '@actions/core';
import type { ActionInputs, PackageManager, PrunerName } from './types.js';

export const ALL_PRUNERS: readonly PrunerName[] = [
  'minimumReleaseAgeExclude',
  'overrides',
  'trustPolicyExclude',
  'onlyBuiltDependencies',
] as const;

export const DEFAULT_REGISTRY = 'https://registry.npmjs.org';

/** Parse a comma-separated pruner list. An empty string selects every pruner. */
export function parseTargets(input: string): PrunerName[] {
  const targets = (input || ALL_PRUNERS.join(','))
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0) as PrunerName[];
  for (const t of targets) {
    if (!ALL_PRUNERS.includes(t)) {
      throw new Error(`Unknown target "${t}". Valid: ${ALL_PRUNERS.join(', ')}`);
    }
  }
  return targets;
}

/** Parse a package manager hint. An empty string means auto-detection. */
export function parsePackageManager(input: string): PackageManager | 'auto' {
  const packageManager = input || 'auto';
  if (packageManager !== 'auto' && packageManager !== 'pnpm' && packageManager !== 'npm') {
    throw new Error(`Invalid package-manager "${packageManager}". Valid: auto, pnpm, npm`);
  }
  return packageManager;
}

export function readActionInputs(): ActionInputs {
  const workingDirectory = core.getInput('working-directory') || '.';
  const targets = parseTargets(core.getInput('targets'));
  const packageManager = parsePackageManager(core.getInput('package-manager'));
  const labels = (core.getInput('pr-labels') || '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  return {
    workingDirectory,
    targets,
    packageManager,
    registry: core.getInput('registry') || DEFAULT_REGISTRY,
    dryRun: core.getBooleanInput('dry-run'),
    createPr: core.getBooleanInput('create-pr'),
    prBranch: core.getInput('pr-branch') || 'chore/prune-supply-chain-overrides',
    prTitle: core.getInput('pr-title') || 'chore: prune stale supply-chain overrides',
    prBase: core.getInput('pr-base') || '',
    prLabels: labels,
    commitMessage: core.getInput('commit-message') || 'chore: prune stale supply-chain overrides',
    githubToken: core.getInput('github-token') || process.env.GITHUB_TOKEN || '',
  };
}

export async function detectPackageManager(
  cwd: string,
  hint: PackageManager | 'auto',
): Promise<PackageManager> {
  if (hint !== 'auto') return hint;
  const hasPnpmWorkspace = await fileExists(path.join(cwd, 'pnpm-workspace.yaml'));
  const hasPnpmLock = await fileExists(path.join(cwd, 'pnpm-lock.yaml'));
  if (hasPnpmWorkspace || hasPnpmLock) return 'pnpm';
  return 'npm';
}

async function fileExists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}
