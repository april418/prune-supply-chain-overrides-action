import { rmSync } from 'node:fs';

// ncc emits a `package.json` with `{ "type": "module" }` next to each bundle.
// Our root package.json already declares ESM, so the marker is redundant — and
// worse, pnpm picks it up as a second workspace project, which trips the
// `verifyDepsBeforeRun: error` check we use to harden the supply chain.
for (const dir of ['dist', 'dist/cli']) rmSync(`${dir}/package.json`, { force: true });
