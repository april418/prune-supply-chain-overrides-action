import type { Writable } from 'node:stream';
import * as core from '@actions/core';

export interface Logger {
  debug(message: string): void;
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
  group<T>(label: string, fn: () => Promise<T>): Promise<T>;
  /**
   * Where the output of the package manager run to regenerate the lockfile
   * goes. When unset, it goes to process.stdout and process.stderr.
   */
  childOutput?: Writable;
}

export const actionsLogger: Logger = {
  debug: (m) => core.debug(m),
  info: (m) => core.info(m),
  warn: (m) => core.warning(m),
  error: (m) => core.error(m),
  group: (label, fn) => core.group(label, fn),
};

export const consoleLogger: Logger = {
  debug: (m) => console.debug(`[debug] ${m}`),
  info: (m) => console.log(m),
  warn: (m) => console.warn(`[warn] ${m}`),
  error: (m) => console.error(`[error] ${m}`),
  group: async (label, fn) => {
    console.log(`▼ ${label}`);
    try {
      return await fn();
    } finally {
      console.log(`▲ ${label}`);
    }
  },
};

/** Logs everything, child process output included, to stderr. */
export const stderrLogger: Logger = {
  debug: (m) => console.error(`[debug] ${m}`),
  info: (m) => console.error(m),
  warn: (m) => console.error(`[warn] ${m}`),
  error: (m) => console.error(`[error] ${m}`),
  group: async (label, fn) => {
    console.error(`▼ ${label}`);
    try {
      return await fn();
    } finally {
      console.error(`▲ ${label}`);
    }
  },
  childOutput: process.stderr,
};
