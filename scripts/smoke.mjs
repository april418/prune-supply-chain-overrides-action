// Run the bundled dist/index.js and dist/cli/index.js against throwaway pnpm
// and npm projects, with the real npm registry and package managers, the way a
// consumer would. Unit tests stub the network and the package managers, so they cannot
// catch a dependency bundled into dist that breaks at runtime (e.g. undici
// 8.11.0 breaking Node's fetch).
//
// The projects live in temp directories because pnpm treats any package.json
// under this repository as a workspace project.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// SMOKE_DIST points at another build, e.g. to check the test catches a known-bad one.
const distEntry = path.resolve(process.env.SMOKE_DIST ?? 'dist/index.js');
const cliEntry = path.resolve(process.env.SMOKE_CLI ?? 'dist/cli/index.js');

const scenarios = [
  {
    name: 'pnpm',
    // is-number@7.0.0 was published in 2018, so both entries are stale.
    files: {
      'package.json': JSON.stringify({
        name: 'smoke',
        private: true,
        dependencies: { 'is-number': '7.0.0' },
      }),
      'pnpm-workspace.yaml': `# header that must survive
minimumReleaseAge: 10080
minimumReleaseAgeExclude:
  - is-number
overrides:
  is-number@<7.0.0: '^7.0.0'
`,
    },
    resolve: ['pnpm', ['install', '--lockfile-only', '--ignore-scripts']],
    lockfile: 'pnpm-lock.yaml',
    removed: ['minimumReleaseAgeExclude:is-number', 'overrides:is-number@<7.0.0'],
    kept: [],
  },
  {
    name: 'npm',
    // is-odd@3.0.1 depends on is-number@^6, so only the <7.0.0 override holds
    // anything back; the <5.0.0 one is redundant.
    files: {
      'package.json': JSON.stringify({
        name: 'smoke',
        version: '1.0.0',
        private: true,
        dependencies: { 'is-odd': '3.0.1' },
        overrides: { 'is-number@<5.0.0': '^7.0.0', 'is-number@<7.0.0': '^7.0.0' },
      }),
    },
    resolve: ['npm', ['install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund']],
    lockfile: 'package-lock.json',
    removed: ['overrides:is-number@<5.0.0'],
    kept: ['is-number@<7.0.0'],
  },
];

const failures = [];
for (const scenario of scenarios) {
  for (const failure of runScenario(scenario)) failures.push(`[${scenario.name}] ${failure}`);
}
for (const failure of runCliFailures()) failures.push(`[cli] ${failure}`);
if (failures.length > 0) {
  console.error(`smoke test failed:\n- ${failures.join('\n- ')}`);
  process.exit(1);
}
console.log(`smoke test passed: ${scenarios.map((s) => s.name).join(', ')}`);

function runScenario({ files, resolve, lockfile, removed: expectedRemoved, kept }) {
  const dir = mkdtempSync(path.join(tmpdir(), 'prune-smoke-'));
  for (const [file, content] of Object.entries(files)) writeFileSync(path.join(dir, file), content);
  execFileSync(resolve[0], resolve[1], { cwd: dir, stdio: 'inherit' });

  const tracked = [...Object.keys(files), lockfile];
  const snapshot = () =>
    Object.fromEntries(tracked.map((f) => [f, readFileSync(path.join(dir, f), 'utf8')]));
  const before = snapshot();
  const outputFile = path.join(dir, 'github-output');
  writeFileSync(outputFile, '');
  const result = spawnSync(process.execPath, [distEntry], {
    cwd: dir,
    stdio: 'inherit',
    env: {
      ...process.env,
      GITHUB_OUTPUT: outputFile,
      'INPUT_WORKING-DIRECTORY': '.',
      INPUT_TARGETS: 'minimumReleaseAgeExclude,overrides,trustPolicyExclude,onlyBuiltDependencies',
      INPUT_REGISTRY: 'https://registry.npmjs.org',
      'INPUT_DRY-RUN': 'true',
      'INPUT_CREATE-PR': 'false',
      'INPUT_PR-BRANCH': 'smoke',
      'INPUT_PR-TITLE': 'smoke',
      'INPUT_COMMIT-MESSAGE': 'smoke',
    },
  });

  const failures = [];
  if (result.status !== 0) failures.push(`dist/index.js exited with ${result.status}`);
  const reports = JSON.parse(parseOutputs(readFileSync(outputFile, 'utf8')).pruned ?? '[]');
  const removed = reports.flatMap((r) => r.removed.map((e) => `${r.pruner}:${e.key}`));
  const skipped = reports.flatMap((r) => r.skipped.map((e) => e.key));
  for (const key of expectedRemoved) {
    if (!removed.includes(key)) failures.push(`expected ${key} to be pruned`);
  }
  for (const key of kept) {
    if (!skipped.includes(key)) failures.push(`expected ${key} to be kept`);
  }
  for (const [file, content] of Object.entries(snapshot())) {
    if (content !== before[file]) failures.push(`dry-run modified ${file}`);
  }

  failures.push(...runCliScenario(dir, expectedRemoved, snapshot, before));
  return failures;
}

/**
 * Run the CLI with --dry-run and then for real in `dir`. A lockfile that fails
 * to regenerate makes the CLI exit non-zero, so only the exit code covers it.
 */
function runCliScenario(dir, expectedRemoved, snapshot, before) {
  const failures = [];
  // The CLI reports each removed entry as "  <pruner>: <key> ..." on stdout.
  const unreported = (stdout) =>
    expectedRemoved.filter((entry) => {
      const [pruner, ...key] = entry.split(':');
      return !stdout.includes(`  ${pruner}: ${key.join(':')} `);
    });
  // Progress and the package manager's output belong on stderr.
  const resultLine =
    /^(Would remove|Removed) \d+ entr|^ {2}\S+: |^(Would update|Updated): |^No stale entries found\.$/;
  const strayLines = (stdout) => stdout.split('\n').filter((l) => l !== '' && !resultLine.test(l));

  const dry = runCli(dir, ['--dry-run']);
  if (dry.status !== 0) failures.push(`cli --dry-run exited with ${dry.status}: ${dry.stderr}`);
  for (const entry of unreported(dry.stdout)) failures.push(`cli --dry-run did not report ${entry}`);
  for (const line of strayLines(dry.stdout)) failures.push(`cli --dry-run printed to stdout: ${line}`);
  for (const [file, content] of Object.entries(snapshot())) {
    if (content !== before[file]) failures.push(`cli --dry-run modified ${file}`);
  }

  const write = runCli(dir, []);
  if (write.status !== 0) failures.push(`cli exited with ${write.status}: ${write.stderr}`);
  for (const entry of unreported(write.stdout)) failures.push(`cli did not report ${entry}`);
  for (const line of strayLines(write.stdout)) failures.push(`cli printed to stdout: ${line}`);
  const after = snapshot();
  if (Object.keys(after).every((file) => after[file] === before[file])) {
    failures.push('cli left every file unchanged');
  }
  return failures;
}

/** The bundled CLI's exit codes for a failed run (1) and invalid arguments (2). */
function runCliFailures() {
  const failures = [];
  const empty = mkdtempSync(path.join(tmpdir(), 'prune-smoke-'));
  const noManifest = runCli(empty, []);
  if (noManifest.status !== 1 || !noManifest.stderr.includes('No pnpm-workspace.yaml or package.json')) {
    failures.push(`cli without a manifest exited with ${noManifest.status}: ${noManifest.stderr}`);
  }
  const unknownFlag = runCli(empty, ['--no-such-flag']);
  if (unknownFlag.status !== 2) {
    failures.push(`cli with an unknown flag exited with ${unknownFlag.status}: ${unknownFlag.stderr}`);
  }
  return failures;
}

function runCli(cwd, args) {
  return spawnSync(process.execPath, [cliEntry, ...args], { cwd, encoding: 'utf8' });
}

/** Parse the `name<<delimiter` blocks @actions/core writes to GITHUB_OUTPUT. */
function parseOutputs(text) {
  const out = {};
  const re = /^(.+?)<<(.+)\n([\s\S]*?)\n\2$/gm;
  for (const m of text.matchAll(re)) out[m[1]] = m[3];
  return out;
}
