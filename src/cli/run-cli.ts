import path from 'node:path';
import { parseArgs } from 'node:util';
import { ALL_PRUNERS, DEFAULT_REGISTRY, parsePackageManager, parseTargets } from '../config.js';
import { prune, type PruneResult } from '../prune.js';
import type { PruneInputs } from '../types.js';
import { stderrLogger, type Logger } from '../util/logger.js';

export const BIN_NAME = 'prune-supply-chain-overrides';

/** Exit code for invalid arguments; any failure while pruning exits with 1. */
export const USAGE_ERROR = 2;

export const USAGE = `Usage: ${BIN_NAME} [options]

Prune stale supply-chain mitigation entries in the project and regenerate its
lockfile, leaving the changes in the working tree. Unlike the GitHub Action,
it never commits or opens a pull request.

Options:
  -C, --working-directory <dir>  Project root (default: current directory)
      --targets <list>           Comma-separated pruners to run
                                 (default: ${ALL_PRUNERS.join(',')})
      --package-manager <name>   auto, pnpm or npm (default: auto)
      --registry <url>           Registry to look up publish times
                                 (default: ${DEFAULT_REGISTRY})
      --dry-run                  Report what would be removed; leave every file as it was
  -h, --help                     Show this help

Prints the removed entries and the updated files to stdout; progress and the
package manager's output go to stderr. Exits with 0 whether or not anything was
removed, 1 when pruning fails (files written by then are restored) and
${USAGE_ERROR} on invalid arguments.`;

export class CliUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CliUsageError';
  }
}

export type CliCommand = { kind: 'help' } | { kind: 'prune'; inputs: PruneInputs };

function parseOptions(argv: readonly string[]) {
  return parseArgs({
    args: [...argv],
    strict: true,
    allowPositionals: false,
    options: {
      'working-directory': { type: 'string', short: 'C', default: '.' },
      targets: { type: 'string', default: '' },
      'package-manager': { type: 'string', default: '' },
      registry: { type: 'string', default: DEFAULT_REGISTRY },
      'dry-run': { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  }).values;
}

/** Turn argv (without the node and script paths) into the inputs the Action would read. */
export function parseCliArgs(argv: readonly string[]): CliCommand {
  try {
    const values = parseOptions(argv);
    if (values.help) return { kind: 'help' };
    return {
      kind: 'prune',
      inputs: {
        workingDirectory: values['working-directory'] || '.',
        targets: parseTargets(values.targets),
        packageManager: parsePackageManager(values['package-manager']),
        registry: values.registry || DEFAULT_REGISTRY,
        dryRun: values['dry-run'],
      },
    };
  } catch (err) {
    throw new CliUsageError(err instanceof Error ? err.message : String(err));
  }
}

/** Lines printed to stdout after a run: every removed entry and the files touched. */
export function formatResult(result: PruneResult, dryRun: boolean): string[] {
  if (!result.changed) return ['No stale entries found.'];
  const entries = result.totalRemoved === 1 ? 'entry' : 'entries';
  const lines = [`${dryRun ? 'Would remove' : 'Removed'} ${result.totalRemoved} ${entries}:`];
  for (const report of result.reports) {
    for (const entry of report.removed) {
      const value = entry.value ? ` (${entry.value})` : '';
      const file = path.relative(result.cwd, entry.file);
      lines.push(`  ${report.pruner}: ${entry.key}${value} in ${file} — ${entry.reason}`);
    }
  }
  const files = [...new Set(result.changedFiles.map((f) => path.relative(result.cwd, f)))];
  lines.push(`${dryRun ? 'Would update' : 'Updated'}: ${files.join(', ')}`);
  return lines;
}

export interface CliDeps {
  prune: typeof prune;
  logger: Logger;
  stdout: (line: string) => void;
  stderr: (line: string) => void;
}

const defaultDeps: CliDeps = {
  prune,
  logger: stderrLogger,
  stdout: (line) => console.log(line),
  stderr: (line) => console.error(line),
};

/** Run the CLI and return its exit code. Never throws. */
export async function runCli(
  argv: readonly string[],
  deps: Partial<CliDeps> = {},
): Promise<number> {
  const { prune: runPrune, logger, stdout, stderr } = { ...defaultDeps, ...deps };
  let command: CliCommand;
  try {
    command = parseCliArgs(argv);
  } catch (err) {
    stderr(`${BIN_NAME}: ${err instanceof Error ? err.message : String(err)}`);
    stderr(`Run '${BIN_NAME} --help' for usage.`);
    return USAGE_ERROR;
  }
  if (command.kind === 'help') {
    stdout(USAGE);
    return 0;
  }
  try {
    const result = await runPrune(command.inputs, logger);
    for (const line of formatResult(result, command.inputs.dryRun)) stdout(line);
    return 0;
  } catch (err) {
    stderr(`${BIN_NAME}: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}
