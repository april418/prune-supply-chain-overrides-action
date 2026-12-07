#!/usr/bin/env node
import { runCli } from './cli/run-cli.js';

// exitCode instead of process.exit() so buffered stdout is flushed first.
void runCli(process.argv.slice(2)).then((code) => {
  process.exitCode = code;
});
