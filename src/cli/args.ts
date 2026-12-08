import { parseArgs } from 'node:util';
import type { ParseArgsConfig } from 'node:util';
import type { Io } from './io.ts';

export type Parsed<T extends ParseArgsConfig['options']> = {
  values: { [K in keyof T]?: T[K] extends { type: 'boolean' } ? boolean : string };
  positionals: string[];
};

/** Hand-sized wrapper over `node:util` parseArgs. A bad flag is a usage error: exit 3 with the command usage. */
export function parseOrUsage<T extends NonNullable<ParseArgsConfig['options']>>(
  args: string[], options: T, io: Io, usage: string, allowPositionals = false,
): Parsed<T> | number {
  try {
    const r = parseArgs({ args, options, allowPositionals, strict: true });
    return { values: r.values as Parsed<T>['values'], positionals: r.positionals };
  } catch (e) {
    io.stderr.write(`error: ${(e as Error).message}\n${usage}\n`);
    return 3;
  }
}

export function usageError(io: Io, message: string, usage: string): number {
  io.stderr.write(`error: ${message}\n${usage}\n`);
  return 3;
}
