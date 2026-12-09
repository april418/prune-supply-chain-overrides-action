# prune-supply-chain-overrides-action

GitHub Action that prunes stale supply-chain mitigation entries from your pnpm /
npm project and opens a pull request with the cleanup.

When you mitigate a supply-chain risk by adding entries to your
`pnpm-workspace.yaml` — for example, listing `next` under
`minimumReleaseAgeExclude` so that an urgent security release can be installed
before it has aged 7 days — those entries become **dead weight** after time
passes. They make later audits noisier and they keep the mitigation surface
larger than it needs to be.

This action runs on a schedule, checks each entry against the npm registry and
the current lockfile, removes only the entries that are demonstrably safe to
remove, and opens a pull request for review.

## What gets pruned

| Field | When it is removed |
| --- | --- |
| `minimumReleaseAgeExclude` (pnpm) | The most recently published version that the entry covers (a package, a name pattern such as `@scope/*`, or listed versions) and that is resolved in `pnpm-lock.yaml` is at least `minimumReleaseAge` minutes old. |
| `trustPolicyExclude` (pnpm) | The most recently published resolved version that the entry covers (same entry syntax as `minimumReleaseAgeExclude`) is at least `trustPolicyIgnoreAfter` minutes old. |
| `overrides` (pnpm `pnpm-workspace.yaml`, npm `package.json`) | Removing the override and re-resolving the lockfile (`pnpm install --lockfile-only` / `npm install --package-lock-only`) produces a lockfile in which every resolved version of the target package still satisfies the override's range, apart from versions outside the override's selector that were already resolved before, and none of them is lower than the version the override resolved it to. |
| `onlyBuiltDependencies` (pnpm) | The package is no longer in the dependency graph, or its currently-resolved version does not declare `preinstall` / `install` / `postinstall` scripts. |

Entries that the action cannot verify (e.g. the registry has no publish time,
or the simulation fails) are kept and reported under "Skipped" in the PR body.
Without a lockfile nothing can be verified, so nothing is removed: the
`overrides` pruner is skipped and the other pruners keep every entry.
If some npm registry requests fail, the action logs a warning and keeps the
affected entries. If every request fails, the action fails instead of
reporting that nothing needs pruning, since no entry could be verified.

Packages whose scope the project installs from another registry are not looked
up in `registry`: the entries that cover them are kept, and no request is made
or counted as failed. The action reads these routes from `@scope:registry=` in
the project's `.npmrc` and from `registries` in `pnpm-workspace.yaml`, on top of
pnpm's built-in route for `@jsr` (`https://npm.jsr.io/`). Like pnpm 11, it
ignores a `.npmrc` route whose URL contains an environment variable placeholder.
Routes set only in user-level config (`~/.npmrc`, pnpm's global config, or the
file `actions/setup-node` writes for `registry-url`) are not read, so those
packages are still looked up in `registry`.

## Usage

```yaml
# .github/workflows/prune-supply-chain.yml
name: Prune supply-chain overrides

on:
  schedule:
    - cron: '0 6 * * 1' # every Monday 06:00 UTC
  workflow_dispatch:

permissions:
  contents: write
  pull-requests: write

jobs:
  prune:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0

      - uses: pnpm/action-setup@v4

      - uses: actions/setup-node@v4
        with:
          node-version-file: package.json

      - uses: april418/prune-supply-chain-overrides-action@v1
        with:
          working-directory: .
```

With `sharedWorkspaceLockfile: false` (or `shared-workspace-lockfile=false`
in `.npmrc`), every `pnpm-lock.yaml` in the workspace outside `node_modules`
is read as one, and all of them are regenerated and committed together.

`pnpm` must be on `PATH` for any pnpm project. The `overrides` pruner runs
`pnpm install --lockfile-only` to simulate removal, and after **any** prune
the action re-runs `pnpm install --lockfile-only` once more so that
`pnpm-lock.yaml` reflects the post-prune state of `pnpm-workspace.yaml`
(otherwise downstream `pnpm install --frozen-lockfile` fails with
`ERR_PNPM_LOCKFILE_CONFIG_MISMATCH`). The setup shown above
(`pnpm/action-setup` + `actions/setup-node`) covers this.

For npm projects the same happens with `npm install --package-lock-only` and
`package-lock.json`; `actions/setup-node` provides `npm`.

### Required repository settings

By default this action opens a pull request with `GITHUB_TOKEN`, so the consumer
repository must allow GitHub Actions to do so (not needed when `github-token` is
an App token or a PAT; see below). This is a **repository-level
gate** that is independent of the workflow-level `permissions:` block — even
with `pull-requests: write` declared, PR creation fails with
`GitHub Actions is not permitted to create or approve pull requests` until the
setting is flipped.

To enable it:

1. Open **Settings → Actions → General** in your repository
   (`https://github.com/<owner>/<repo>/settings/actions`).
2. Scroll to **Workflow permissions**.
3. Tick **Allow GitHub Actions to create and approve pull requests**.
4. **Save**.

`default_workflow_permissions` can stay on _Read repository contents and
packages permissions_ — the workflow snippet above already declares
`contents: write` and `pull-requests: write` explicitly.

You can verify the result with `gh`:

```sh
gh api repos/<owner>/<repo>/actions/permissions/workflow
# => { "default_workflow_permissions": "read", "can_approve_pull_request_reviews": true }
```

#### Alternatives without flipping the repository setting

If the gate is enforced at the organization or enterprise level and you cannot
toggle it on the repository, pass a token from a non-`GITHUB_TOKEN` principal
to `github-token`:

- **Personal Access Token (PAT)** — simplest. Author of the PR will be your
  user account. Store the PAT in a secret and pass it as `github-token`.
- **GitHub App token** — preferred for fleet use. Create a GitHub App with
  `Contents: Write` and `Pull requests: Write`, install it on the repository,
  and mint an ephemeral token in the workflow via
  [`actions/create-github-app-token`](https://github.com/actions/create-github-app-token).
  The PR will be authored by `<your-app>[bot]`.

#### Running CI on the pull request

Pushes and pull requests made with `GITHUB_TOKEN` do not start workflows, so a
pull request opened with the default token gets no checks. If the base branch
requires status checks, it cannot be merged without bypassing them. Pass a
GitHub App token (or a PAT) as `github-token` instead: the branch is then pushed
and the pull request opened by the App, which starts `on: push` and
`on: pull_request` workflows.

```yaml
      - uses: actions/create-github-app-token@v3
        id: app-token
        with:
          client-id: ${{ vars.PRUNE_APP_CLIENT_ID }}
          private-key: ${{ secrets.PRUNE_APP_PRIVATE_KEY }}

      - uses: april418/prune-supply-chain-overrides-action@v1
        with:
          working-directory: .
          github-token: ${{ steps.app-token.outputs.token }}
```

`actions/checkout` persists its token as an HTTP header, which git sends in
preference to the token in a remote URL. The action clears that header when it
fetches and pushes the branch, so the checkout step can keep its default
`persist-credentials`. Versions up to v1.0.11 did not clear it and pushed with
`GITHUB_TOKEN` whatever `github-token` was; with those, set
`persist-credentials: false` on the checkout step.

### Inputs

| Input | Default | Description |
| --- | --- | --- |
| `working-directory` | `.` | Path to the project root. |
| `targets` | all | Comma-separated subset of `minimumReleaseAgeExclude,overrides,trustPolicyExclude,onlyBuiltDependencies`. |
| `package-manager` | `auto` | `auto` (detect), `pnpm`, or `npm`. |
| `registry` | `https://registry.npmjs.org` | npm registry to query for publish times and manifests. Scopes the project routes to another registry are not queried (see [What gets pruned](#what-gets-pruned)). |
| `dry-run` | `false` | When `true`, do not create a PR or leave changes behind. The report is still emitted, and the lockfile is still regenerated and verified (see below) before the files are restored. |
| `create-pr` | `true` | When `false`, leave changes in the working tree without opening a PR. |
| `pr-branch` | `chore/prune-supply-chain-overrides` | Branch name for the PR. Reused on every run — see [Repeated runs](#repeated-runs-and-open-prs). |
| `pr-title` | `chore: prune stale supply-chain overrides` | Title of the PR. |
| `pr-base` | default branch | Base branch for the PR. |
| `pr-labels` | _(none)_ | Comma-separated labels to attach to the PR. |
| `commit-message` | `chore: prune stale supply-chain overrides` | Commit message. |
| `github-token` | `${{ github.token }}` | Token used to push and to open the PR. |

### Outputs

| Output | Description |
| --- | --- |
| `changed` | `true` when at least one entry was pruned. |
| `pruned` | JSON report grouped by pruner (matches the PR body). |
| `pr-number` | Number of the opened PR, when `create-pr` is `true`. Also set when the open PR is left as it is because of someone else's commits. |
| `pr-url` | URL of the opened PR. |

### Repeated runs and open PRs

The action always uses the `pr-branch` name as-is, so scheduled runs never pile
up duplicate pull requests. When a previous run's PR is still open:

- The branch is force-pushed with the freshly computed prune result (rebased on
  the current base branch), and the PR title and body are updated in place.
- If the new result is identical to what the branch already contains, the push
  is skipped so the PR is not churned with no-op commits.
- If someone has pushed commits onto the PR branch (e.g. rebuilt files that
  depend on the lockfile), the branch is left as it is. The run succeeds with a
  warning and comments on the PR with those commits and the new prune result,
  once per branch head; if the comment cannot be posted, the run fails instead,
  still without pushing. The PR title, body and labels keep the earlier result.
  Merge or close the PR to let the next run that finds entries to prune start
  the branch over.

To tell the commits apart, the run looks at the commits on the branch that the
checked-out commit does not contain, i.e. the ones a force-push would drop.
Only the oldest of them can be the action's own, and only when its author and
committer emails match the commit the run has just made. Every other one,
including a merge from **Update branch** or a rewrite of the action's commit,
counts as someone else's. Without an open PR, the branch is force-pushed
whatever it contains: its PR has been merged or closed, or was never opened.

Versions up to v1.0.4 pushed to `<pr-branch>/<YYYYMMDDHHMM>` instead. Git
cannot create `<pr-branch>` while any branch exists under `<pr-branch>/`, so
whenever a run is about to push, it first deletes those leftover branches,
whether or not they still have an open PR. Open PRs on them are closed with a
comment, and linked to the new PR once it exists. Any other branch under
`<pr-branch>/` stops the run with an error before anything is deleted; rename
that branch or choose a different `pr-branch`.

If you run the action more than once in the same repository (e.g. several
`working-directory` values in a monorepo), give each instance a distinct
`pr-branch` so the runs do not fight over one branch. Do not pick names where
one is the other followed by `/` (e.g. `x` and `x/app`): git cannot hold both.

## Comments in `pnpm-workspace.yaml`

A comment above a removed entry is split into paragraphs at blank lines.

- Paragraphs separated from the entry by a blank line are treated as section
  headers and move to the next entry that stays (or to the end of the file).
- The paragraph directly above the entry is treated as describing it. It moves
  to the next remaining entry only when that entry overrides the same package
  and has no comment of its own; otherwise it is removed with the entry.

A header written in the same paragraph as an entry's explanation (no blank
line between them) is therefore removed together with that entry. Comments
elsewhere in the file that mention a removed entry are not rewritten.

## How each pruner decides

### `minimumReleaseAgeExclude`

The pnpm setting `minimumReleaseAge: 10080` blocks installation of any version
that has been public for less than 7 days. Entries in
`minimumReleaseAgeExclude` opt specific packages out of that gate so that, for
example, a freshly released security patch can be installed immediately.

Once the resolved version itself is older than `minimumReleaseAge`, the opt-out
is no longer load-bearing — removing the entry does not change which version
pnpm will install. The action keeps the entry only when at least one
currently-resolved version is younger than the threshold.

Entries are read the way pnpm reads them:

- `next` covers every resolved version of `next`.
- `'@next/*'` covers every resolved package whose name matches the pattern.
  `*` matches any run of characters, `/` included, so `'@next*'` also covers
  `@next/env`. The entry is kept while any of them is young.
- `'webpack@4.47.0 || 5.102.1'` covers only the listed versions. The entry is
  removed once none of them is resolved any more, or every one that is still
  resolved is old.
- Only registry versions count; workspace links and other non-registry entries
  in the lockfile are ignored, as pnpm does. An entry that covers nothing in
  the lockfile is removed. Entries that pnpm rejects, and negations such as
  `'!next'`, are kept and reported as skipped.

### `trustPolicyExclude`

`trustPolicy: no-downgrade` errors when a package's trust level drops compared
to previous releases. `trustPolicyIgnoreAfter` relaxes the rule for legacy
packages older than the threshold. The pruner uses the same age check and the
same entry syntax as `minimumReleaseAgeExclude`, against
`trustPolicyIgnoreAfter`.

### `overrides`

Overrides are typically added either to backport a fix
(e.g. `fast-uri: '>=3.1.2'`) or to deduplicate a transitive dependency. Once
the natural resolution catches up, the override is a no-op.

The pruner runs after the other pruners, whatever the order of `targets`, and
starts from the file as they left it: an override can be needed only because
a `minimumReleaseAgeExclude` or `trustPolicyExclude` entry is being removed in
the same run. If that state does not resolve, no override is removed.

The pruner verifies this by:

1. Backing up `pnpm-workspace.yaml` and `pnpm-lock.yaml`.
2. Removing **one** override entry at a time, on top of the entries already
   accepted for removal, and running
   `pnpm install --lockfile-only --ignore-scripts --no-frozen-lockfile`.
3. Checking that every resolved version of the override's target package in
   the new lockfile that matches the override's selector (the part after `@`
   in the key, e.g. `<0.2.6` in `tmp@<0.2.6`) satisfies the override's range —
   and that the same still holds for every override accepted earlier.
   A version outside the selector is ignored only if it was already resolved
   before any override was removed, so one override per major series
   (`foo@<1.2.0`, `foo@>=2.0.0 <2.3.0`) is not kept alive by the other
   series. A version that newly appears outside the selector still has to
   satisfy the range: pnpm applies an override when the *declared* range
   intersects the selector, so removing `foo@<1.2.0` can let a dependency on
   `foo@>=1.0.0` jump to a later major. A key without a selector, or with one
   that is not a semver range, matches every version.
4. Checking that removing the override does not lower the target. An
   override with an open-ended range (e.g. `websocket-driver: '>=0.7.5'`)
   also lifts the target to the newest version in that range, so the natural
   resolution (0.7.5) can satisfy the range and still be lower than the
   version resolved with the override (0.8.3). The comparison is against the
   highest version resolved before any override was removed that satisfies
   the override's range; a lower version counts if it newly appears, or if no
   resolved version reaches that one any more.
5. Keeping that state when the entry is removable, or rolling back to the
   last accepted state otherwise.

If `pnpm install` fails, any matching version violates a range, or the
target would be lowered, the entry is kept. Evaluating removals cumulatively matters when several overrides
cover the same package (e.g. `tmp@<=0.2.3` and `tmp@<0.2.6`): each one looks
redundant while the other is in place, but removing both is not safe.

After all pruners run, the regenerated `pnpm-lock.yaml` is checked against
every removed override once more, and the action fails instead of opening a
pull request if any of them no longer holds. When the check or the
regeneration fails, the pruned files and the lockfile are written back to their
contents from before the run. With `dry-run: true` the same
regeneration and check run against the pruned files, which are then restored
together with `pnpm-lock.yaml`, so a dry run fails exactly when a real run
would.

### `onlyBuiltDependencies`

The pnpm setting `onlyBuiltDependencies: []` blocks all lifecycle scripts
unless the package is explicitly allow-listed. Entries become redundant when:

- The package is no longer in `pnpm-lock.yaml`, or
- The currently-resolved version no longer declares `preinstall` / `install` /
  `postinstall` scripts (so the allow-list grant has nothing to grant).

The pruner fetches each resolved version's manifest from the npm registry to
inspect its `scripts` field.

## Dry-run / inspecting the report

```yaml
- uses: april418/prune-supply-chain-overrides-action@v1
  id: prune
  with:
    dry-run: 'true'

- run: echo '${{ steps.prune.outputs.pruned }}' | jq
```

## Command-line usage

The same pruners also run as a command outside GitHub Actions, for example as
a step in another automation that already has the repository checked out and
commits the result itself. The command only rewrites the working tree: it
prunes the files, regenerates the lockfile and verifies it as the action does,
but never commits, pushes, or opens a pull request, and needs no GitHub token.

The package is not published to the npm registry. Run the bundle committed
under `dist/cli` from a clone, or install the package from its git URL, which
puts it on `PATH` as `prune-supply-chain-overrides`. Pin a tag or commit that
contains the CLI.

```sh
# From a clone
git clone https://github.com/april418/prune-supply-chain-overrides-action.git
node prune-supply-chain-overrides-action/dist/cli/index.js --dry-run

# Installed from the git URL
npm install --global 'git+https://github.com/april418/prune-supply-chain-overrides-action.git#<tag or commit>'
prune-supply-chain-overrides --dry-run
```

It needs Node.js `>=24.22.3 <25` (the package's `engines`), and `pnpm` or `npm`
on `PATH`, whichever the project uses: the command runs it to simulate removed
overrides and to regenerate the lockfile.

| Option | Default | Action input |
| --- | --- | --- |
| `-C`, `--working-directory <dir>` | current directory | `working-directory` |
| `--targets <list>` | all four pruners | `targets` |
| `--package-manager <auto\|pnpm\|npm>` | `auto` | `package-manager` |
| `--registry <url>` | `https://registry.npmjs.org` | `registry` |
| `--dry-run` | off | `dry-run` |
| `-h`, `--help` | | |

stdout carries only the result: one line per removed entry
(`<pruner>: <key> (<value>) in <file> — <reason>`) under a `Removed N entries:`
line and the updated files, or `No stale entries found.`. Progress and the
output of `pnpm` / `npm` go to stderr. The exit code is `0` whether or not
anything was removed, `1` when pruning fails (for example when the lockfile
cannot be regenerated, the regenerated lockfile breaks a removed override, or
every registry request fails), and `2` on invalid arguments. A failure leaves
the files as they were before the run: the pruned files and the lockfile are
written back.

## Limitations

- For npm projects only the `overrides` pruner applies (npm has no
  equivalent of the other settings). Only top-level string overrides are
  evaluated; nested overrides (an object scoping overrides to a parent
  package) and `$name` references are always kept. `npm` must be on `PATH`.
- Yarn `resolutions` is not yet supported.
- The action does not currently inspect `auditConfig`, `peerDependencyRules`,
  or `patchedDependencies`. These are out of scope until there is demand.
- Removal is simulated with `--lockfile-only` / `--package-lock-only`, which
  keeps versions already in the lockfile when they still satisfy their ranges.
  An override that only holds a version *down* (e.g. to stay below a
  compromised release) can therefore look redundant: without it the locked
  version stays, but a later update may move past it.
- For very large monorepos with many overrides, the overrides pruner can be
  slow (one `pnpm install --lockfile-only` per entry).

## Dogfooding

The action's own repository ships with a minimal `.npmrc` that mirrors the
`pnpm-workspace.yaml` settings the action is designed to clean up, so the
project's CI is itself subject to the same supply-chain mitigations the action
manages.

## License

MIT.
