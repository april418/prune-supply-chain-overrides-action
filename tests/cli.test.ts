import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PruneResult } from '../src/prune.js';
import type { Logger } from '../src/util/logger.js';

const execMock = vi.hoisted(() => vi.fn());
vi.mock('@actions/exec', () => ({
  exec: execMock,
}));

// Import AFTER vi.mock so the lockfile is "regenerated" by the mocked exec.
const { CliUsageError, USAGE, parseCliArgs, runCli } = await import('../src/cli/run-cli.js');

const silentLogger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  group: (_label, fn) => fn(),
};

function capture() {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    stdout,
    stderr,
    deps: {
      logger: silentLogger,
      stdout: (line: string) => stdout.push(line),
      stderr: (line: string) => stderr.push(line),
    },
  };
}

describe('parseCliArgs', () => {
  it('defaults to every pruner in the current directory', () => {
    expect(parseCliArgs([])).toEqual({
      kind: 'prune',
      inputs: {
        workingDirectory: '.',
        targets: [
          'minimumReleaseAgeExclude',
          'overrides',
          'trustPolicyExclude',
          'onlyBuiltDependencies',
        ],
        packageManager: 'auto',
        registry: 'https://registry.npmjs.org',
        dryRun: false,
      },
    });
  });

  it('reads every option', () => {
    expect(
      parseCliArgs([
        '-C',
        'packages/app',
        '--targets',
        'overrides, onlyBuiltDependencies',
        '--package-manager',
        'npm',
        '--registry',
        'https://registry.example.test',
        '--dry-run',
      ]),
    ).toEqual({
      kind: 'prune',
      inputs: {
        workingDirectory: 'packages/app',
        targets: ['overrides', 'onlyBuiltDependencies'],
        packageManager: 'npm',
        registry: 'https://registry.example.test',
        dryRun: true,
      },
    });
    expect(parseCliArgs(['--working-directory=sub'])).toMatchObject({
      inputs: { workingDirectory: 'sub' },
    });
  });

  it('returns help for -h and --help', () => {
    expect(parseCliArgs(['-h'])).toEqual({ kind: 'help' });
    expect(parseCliArgs(['--dry-run', '--help'])).toEqual({ kind: 'help' });
  });

  it.each([
    [['--create-pr']],
    [['extra']],
    [['--targets', 'nope']],
    [['--package-manager', 'yarn']],
    [['--targets']],
  ])('rejects %j as a usage error', (argv) => {
    expect(() => parseCliArgs(argv)).toThrow(CliUsageError);
  });
});

describe('runCli', () => {
  const emptyResult: PruneResult = {
    cwd: '/repo',
    packageManager: 'pnpm',
    reports: [],
    totalRemoved: 0,
    changed: false,
    changedFiles: [],
  };

  it('prints the usage and exits 0 for --help', async () => {
    const io = capture();
    const prune = vi.fn();
    expect(await runCli(['--help'], { ...io.deps, prune })).toBe(0);
    expect(io.stdout).toEqual([USAGE]);
    expect(prune).not.toHaveBeenCalled();
  });

  it('exits 2 on invalid arguments without pruning', async () => {
    const io = capture();
    const prune = vi.fn();
    expect(await runCli(['--targets', 'nope'], { ...io.deps, prune })).toBe(2);
    expect(io.stderr[0]).toContain('Unknown target "nope"');
    expect(prune).not.toHaveBeenCalled();
  });

  it('exits 1 when pruning fails', async () => {
    const io = capture();
    const prune = vi.fn().mockRejectedValue(new Error('registry unreachable'));
    expect(await runCli([], { ...io.deps, prune })).toBe(1);
    expect(io.stderr).toEqual(['prune-supply-chain-overrides: registry unreachable']);
  });

  it('exits 0 and says so when nothing is stale', async () => {
    const io = capture();
    const prune = vi.fn().mockResolvedValue(emptyResult);
    expect(await runCli(['--dry-run'], { ...io.deps, prune })).toBe(0);
    expect(io.stdout).toEqual(['No stale entries found.']);
    expect(prune.mock.calls[0]![0]).toMatchObject({ workingDirectory: '.', dryRun: true });
  });

  it('exits 0 and lists every removed entry', async () => {
    const io = capture();
    const prune = vi.fn().mockResolvedValue({
      ...emptyResult,
      reports: [
        {
          pruner: 'overrides',
          removed: [
            {
              field: 'overrides',
              key: 'undici',
              value: '>=8.12.2',
              reason: 'lockfile resolves undici@8.13.0 without the override',
              file: '/repo/pnpm-workspace.yaml',
            },
          ],
          skipped: [{ key: 'vite', reason: 'still holds back vite@8.0.0' }],
        },
      ],
      totalRemoved: 1,
      changed: true,
      changedFiles: ['/repo/pnpm-workspace.yaml', '/repo/pnpm-lock.yaml'],
    } satisfies PruneResult);
    expect(await runCli([], { ...io.deps, prune })).toBe(0);
    expect(io.stdout).toEqual([
      'Removed 1 entry:',
      '  overrides: undici (>=8.12.2) in pnpm-workspace.yaml — lockfile resolves undici@8.13.0 without the override',
      'Updated: pnpm-workspace.yaml, pnpm-lock.yaml',
    ]);
  });
});

describe('runCli against a project', () => {
  const workspaceYaml = 'minimumReleaseAge: 10080\nminimumReleaseAgeExclude:\n  - is-number\n';
  let dir: string;

  beforeEach(async () => {
    execMock.mockReset();
    execMock.mockResolvedValue(0);
    // is-number@7.0.0 was published in 2018, so the exclude is stale.
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          name: 'is-number',
          time: { '7.0.0': '2018-07-04T15:08:58.238Z' },
          versions: { '7.0.0': {} },
        }),
      ),
    );
    dir = await mkdtemp(path.join(tmpdir(), 'prune-cli-test-'));
    await writeFile(path.join(dir, 'package.json'), '{"name":"app","private":true}\n');
    await writeFile(path.join(dir, 'pnpm-workspace.yaml'), workspaceYaml);
    await writeFile(
      path.join(dir, 'pnpm-lock.yaml'),
      [
        "lockfileVersion: '9.0'",
        'packages:',
        '  is-number@7.0.0:',
        '    resolution: { integrity: sha512-x }',
        'snapshots:',
        '  is-number@7.0.0: {}',
        '',
      ].join('\n'),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('rewrites the files and regenerates the lockfile without touching git', async () => {
    const io = capture();
    const code = await runCli(['-C', dir, '--targets', 'minimumReleaseAgeExclude'], io.deps);

    expect(io.stderr).toEqual([]);
    expect(code).toBe(0);
    expect(await readFile(path.join(dir, 'pnpm-workspace.yaml'), 'utf8')).not.toContain(
      'is-number',
    );
    expect(execMock).toHaveBeenCalledTimes(1);
    expect(execMock.mock.calls[0]![0]).toBe('pnpm');
    expect(execMock.mock.calls[0]![1]).toContain('--lockfile-only');
    expect(io.stdout[0]).toBe('Removed 1 entry:');
    expect(io.stdout[1]).toMatch(
      /^ {2}minimumReleaseAgeExclude: is-number in pnpm-workspace\.yaml/,
    );
    expect(io.stdout[2]).toBe('Updated: pnpm-workspace.yaml, pnpm-lock.yaml');
  });

  it('leaves every file as it was with --dry-run', async () => {
    const io = capture();
    const code = await runCli(
      ['-C', dir, '--targets', 'minimumReleaseAgeExclude', '--dry-run'],
      io.deps,
    );

    expect(code).toBe(0);
    expect(await readFile(path.join(dir, 'pnpm-workspace.yaml'), 'utf8')).toBe(workspaceYaml);
    expect(io.stdout[0]).toBe('Would remove 1 entry:');
    expect(io.stdout[2]).toBe('Would update: pnpm-workspace.yaml');
  });

  it('exits 1 when the lockfile cannot be regenerated', async () => {
    execMock.mockResolvedValue(1);
    const io = capture();
    const code = await runCli(['-C', dir, '--targets', 'minimumReleaseAgeExclude'], io.deps);

    expect(code).toBe(1);
    expect(io.stderr[0]).toContain('failed with exit code 1');
  });
});
