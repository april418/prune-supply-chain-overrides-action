import path from 'node:path';
import { detectPackageManager } from './config.js';
import { NpmRegistry, assertRegistryReachable } from './registry/npm-registry.js';
import { readScopeRegistries } from './registry/scope-registries.js';
import { loadPnpmWorkspace, savePnpmWorkspace } from './files/pnpm-workspace.js';
import { loadPackageJson, savePackageJson } from './files/package-json.js';
import { loadNpmrc, saveNpmrc } from './files/npmrc.js';
import { lockfileManager } from './lockfile/manager.js';
import {
  regenerateAndVerify,
  withFilesRestored,
  withFilesRestoredOnFailure,
} from './lockfile/verify.js';
import { minimumReleaseAgeExcludePruner, trustPolicyExcludePruner } from './pruners/age-based.js';
import { overridesPruner } from './pruners/overrides.js';
import { onlyBuiltDependenciesPruner } from './pruners/only-built-dependencies.js';
import type { Pruner, PrunerContext } from './pruners/types.js';
import type { PackageManager, PruneInputs, PrunerName, PrunerReport } from './types.js';
import type { Logger } from './util/logger.js';

const REGISTRY: Record<PrunerName, Pruner> = {
  minimumReleaseAgeExclude: minimumReleaseAgeExcludePruner,
  trustPolicyExclude: trustPolicyExcludePruner,
  overrides: overridesPruner,
  onlyBuiltDependencies: onlyBuiltDependenciesPruner,
};

export interface PruneResult {
  cwd: string;
  packageManager: PackageManager;
  reports: PrunerReport[];
  /** Number of entries removed (or, in dry-run, that would be removed). */
  totalRemoved: number;
  /** True when at least one entry was removed (or would be, in dry-run). */
  changed: boolean;
  /**
   * Absolute paths of the files written, regenerated lockfiles included. In
   * dry-run, the files that would be written, without the lockfiles.
   */
  changedFiles: string[];
}

export interface PruneHooks {
  /**
   * Called once the pruners have run, whether or not anything changed: after
   * the pruned files are written (in dry-run, before they are written for the
   * check) and before the lockfile is regenerated. It has been called by the
   * time regeneration or its check throws, although prune() then restores the
   * files.
   */
  onPruned?(reports: readonly PrunerReport[], changed: boolean): void;
}

/**
 * Run the pruners on the project in `inputs.workingDirectory` (resolved
 * against `process.cwd()`), write the pruned files and regenerate the
 * lockfile. With `dryRun`, every file is restored before returning. Throws
 * when the project has no manifest, the registry is unreachable, the lockfile
 * cannot be regenerated, or the regenerated lockfile does not hold the removed
 * overrides; a throw after the files are written restores them first.
 */
export async function prune(
  inputs: PruneInputs,
  logger: Logger,
  hooks: PruneHooks = {},
): Promise<PruneResult> {
  const cwd = path.resolve(process.cwd(), inputs.workingDirectory);
  logger.info(`Working directory: ${cwd}`);

  const packageManager = await detectPackageManager(cwd, inputs.packageManager);
  logger.info(`Package manager: ${packageManager}`);

  const workspace = await loadPnpmWorkspace(cwd);
  const packageJson = await loadPackageJson(cwd);
  const npmrc = await loadNpmrc(cwd);
  const lockfile = await lockfileManager(packageManager).load(cwd);

  if (!workspace && !packageJson) {
    throw new Error(`No pnpm-workspace.yaml or package.json found in ${cwd}`);
  }
  if (!lockfile) {
    logger.warn(
      `${lockfileManager(packageManager).name} is missing — the overrides pruner is skipped and the release-age and onlyBuiltDependencies pruners keep every entry.`,
    );
  }

  const ctx: PrunerContext = {
    cwd,
    packageManager,
    registry: new NpmRegistry(
      inputs.registry,
      globalThis.fetch,
      readScopeRegistries(npmrc, workspace),
    ),
    workspace,
    packageJson,
    npmrc,
    lockfile,
    now: new Date(),
    logger,
  };

  // The overrides pruner resolves the lockfile on top of the other pruners'
  // removals, so it has to run after all of them.
  const targets = [
    ...inputs.targets.filter((t) => t !== 'overrides'),
    ...inputs.targets.filter((t) => t === 'overrides'),
  ];
  const reports: PrunerReport[] = [];
  for (const targetName of targets) {
    const pruner = REGISTRY[targetName];
    if (!pruner) continue;
    const report = await logger.group(`Pruner: ${targetName}`, async () => {
      const r = await pruner.run(ctx);
      logReport(r, logger);
      return r;
    });
    reports.push(report);
  }
  assertRegistryReachable(ctx.registry.stats(), logger);

  const totalRemoved = reports.reduce((n, r) => n + r.removed.length, 0);
  // Every file prune() may write: the pruned files and the lockfiles.
  const writable = [
    ctx.workspace?.filePath,
    ctx.packageJson?.filePath,
    ctx.npmrc?.filePath,
    ...(ctx.lockfile?.filePaths ?? []),
  ].filter((p): p is string => p !== undefined);
  const verify = () =>
    logger.group('Regenerate lockfile', () =>
      regenerateAndVerify(cwd, packageManager, reports, ctx.lockfile, logger),
    );

  if (inputs.dryRun) {
    const changedFiles = await persistChanges(ctx, reports, true, logger);
    const changed = changedFiles.length > 0 && totalRemoved > 0;
    hooks.onPruned?.(reports, changed);
    if (changed && ctx.lockfile) {
      // dry-run must leave the tree untouched, so the pruned files exist only
      // while the lockfile is regenerated and checked against them.
      await withFilesRestored(writable, async () => {
        await persistChanges(ctx, reports, false, logger);
        await verify();
      });
    }
    return { cwd, packageManager, reports, totalRemoved, changed, changedFiles };
  }

  // A caller may commit whatever is left in the tree, so a failure must not
  // leave behind pruned files that the lockfile was never checked against.
  return withFilesRestoredOnFailure(writable, async () => {
    const changedFiles = await persistChanges(ctx, reports, false, logger);
    const changed = changedFiles.length > 0 && totalRemoved > 0;
    hooks.onPruned?.(reports, changed);
    if (changed && ctx.lockfile) {
      for (const regenerated of await verify()) {
        if (!changedFiles.includes(regenerated)) changedFiles.push(regenerated);
      }
    }
    return { cwd, packageManager, reports, totalRemoved, changed, changedFiles };
  });
}

async function persistChanges(
  ctx: PrunerContext,
  reports: PrunerReport[],
  dryRun: boolean,
  logger: Logger,
): Promise<string[]> {
  const changed = new Set<string>();
  for (const report of reports) {
    for (const entry of report.removed) changed.add(entry.file);
  }
  if (changed.size === 0) return [];
  if (dryRun) {
    logger.info(`[dry-run] Would write ${changed.size} file(s): ${[...changed].join(', ')}`);
    return [...changed];
  }
  if (ctx.workspace) await savePnpmWorkspace(ctx.workspace);
  if (ctx.packageJson) await savePackageJson(ctx.packageJson);
  if (ctx.npmrc) await saveNpmrc(ctx.npmrc);
  return [...changed];
}

function logReport(report: PrunerReport, logger: Logger): void {
  if (report.removed.length === 0 && report.skipped.length === 0) {
    logger.info('  no entries');
    return;
  }
  for (const entry of report.removed) {
    logger.info(`  remove ${entry.key}${entry.value ? ` (${entry.value})` : ''} — ${entry.reason}`);
  }
  for (const entry of report.skipped) {
    logger.info(`  keep   ${entry.key} — ${entry.reason}`);
  }
}
