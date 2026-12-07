import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PruneInputs } from '../src/types.js';
import type { Logger } from '../src/util/logger.js';

const execMock = vi.hoisted(() => vi.fn());
vi.mock('@actions/exec', () => ({
  exec: execMock,
}));

const { prune } = await import('../src/prune.js');

const silentLogger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  group: (_label, fn) => fn(),
};

describe('prune onPruned hook', () => {
  let inputs: PruneInputs;
  const events: string[] = [];
  const onPruned = (_reports: unknown, changed: boolean) => events.push(`onPruned:${changed}`);

  beforeEach(async () => {
    events.length = 0;
    execMock.mockReset();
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
    const dir = await mkdtemp(path.join(tmpdir(), 'prune-test-'));
    await writeFile(path.join(dir, 'package.json'), '{"name":"app","private":true}\n');
    await writeFile(
      path.join(dir, 'pnpm-workspace.yaml'),
      'minimumReleaseAge: 10080\nminimumReleaseAgeExclude:\n  - is-number\n',
    );
    await writeFile(
      path.join(dir, 'pnpm-lock.yaml'),
      "lockfileVersion: '9.0'\npackages:\n  is-number@7.0.0:\n    resolution: { integrity: sha512-x }\n",
    );
    inputs = {
      workingDirectory: dir,
      targets: ['minimumReleaseAgeExclude'],
      packageManager: 'auto',
      registry: 'https://registry.example.test',
      dryRun: false,
    };
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('is called before the lockfile is regenerated', async () => {
    execMock.mockImplementation(async () => {
      events.push('regenerate');
      return 0;
    });

    const result = await prune(inputs, silentLogger, { onPruned });

    expect(result.changed).toBe(true);
    expect(events).toEqual(['onPruned:true', 'regenerate']);
  });

  it('is called before the lockfile is regenerated in dry-run', async () => {
    execMock.mockImplementation(async () => {
      events.push('regenerate');
      return 0;
    });

    await prune({ ...inputs, dryRun: true }, silentLogger, { onPruned });

    expect(events).toEqual(['onPruned:true', 'regenerate']);
  });

  it('has been called when regenerating the lockfile throws', async () => {
    execMock.mockImplementation(async () => {
      events.push('regenerate');
      return 1;
    });

    await expect(prune(inputs, silentLogger, { onPruned })).rejects.toThrow(
      'failed with exit code 1',
    );
    expect(events).toEqual(['onPruned:true', 'regenerate']);
  });

  it('is called when nothing is stale', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          name: 'is-number',
          time: { '7.0.0': new Date().toISOString() },
          versions: { '7.0.0': {} },
        }),
      ),
    );

    const result = await prune(inputs, silentLogger, { onPruned });

    expect(result.changed).toBe(false);
    expect(events).toEqual(['onPruned:false']);
    expect(execMock).not.toHaveBeenCalled();
  });
});
