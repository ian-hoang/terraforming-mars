import * as fs from 'fs';
import * as path from 'path';
import {DEFAULT_PARAMS, Params} from '@/server/bot/econ';

/* True when the script being run is bot/<name>.ts, or a bundle of it whose file name starts the same. */
export function isScript(name: string): boolean {
  return path.basename(process.argv[1] ?? '').startsWith(name);
}

/* Where the tuner saves its best strategy knobs. */
export const TUNED_PARAMS_FILE = path.join(__dirname, 'tuned-params.json');

/* Knob overrides: an inline spec like "vpEarly=5,buyThreshold=1", or explicit values by knob name (lessons included). */
export type ParamSpec = string | Readonly<Record<string, unknown>>;

/*
 * Knobs saved in bot/tuned-params.json, or an empty object when there is no such file.
 *
 * Entries that aren't numeric knobs of today's `DEFAULT_PARAMS` are dropped, so a file from an older brain still loads.
 */
export function readTunedParams(): Partial<Params> {
  if (!fs.existsSync(TUNED_PARAMS_FILE)) {
    return {};
  }
  const tuned: unknown = JSON.parse(fs.readFileSync(TUNED_PARAMS_FILE, 'utf8'));
  const result: Record<string, number> = {};
  for (const [key, value] of Object.entries(tuned ?? {})) {
    if (key in DEFAULT_PARAMS && typeof value === 'number') {
      result[key] = value;
    }
  }
  return result;
}

/* Copies `base` with `spec` applied. Throws on a knob `base` doesn't have, or a value that isn't a finite number. */
export function withParams<P extends object>(base: Readonly<P>, spec?: ParamSpec): P {
  const result: Record<string, unknown> = {...base};
  const overrides: Array<[string, unknown]> = typeof spec === 'string' ?
    spec.split(',').filter((pair) => pair.trim() !== '').map((pair) => {
      const [key, value] = pair.split('=');
      return [key.trim(), value === undefined || value.trim() === '' ? NaN : Number(value)];
    }) :
    Object.entries(spec ?? {});
  for (const [key, value] of overrides) {
    if (key === 'lessons' && typeof value === 'object') {
      result[key] = value;
      continue;
    }
    if (typeof result[key] !== 'number') {
      throw new Error(`Unknown param ${key}. Known: ${Object.keys(base).join(', ')}`);
    }
    if (!Number.isFinite(value)) {
      throw new Error(`Param ${key} needs a number, got ${JSON.stringify(spec)}`);
    }
    result[key] = value;
  }
  return result as P;
}

/*
 * The bot's strategy knobs: the defaults, overridden by bot/tuned-params.json when the tuner has written one,
 * then by `spec`.
 */
export function loadParams(spec?: ParamSpec): Params {
  return withParams(withParams(DEFAULT_PARAMS, readTunedParams()), spec);
}
