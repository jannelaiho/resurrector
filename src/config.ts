import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { parseDocument } from 'yaml';
import { REQUEST_TIMEOUT_SECONDS } from './shelly.ts';
import type { MachineConfig } from './state-machine.ts';

export type PowerBack = 'auto' | 'manual';
export type NotifyFormat = 'json' | 'text' | 'discord';

export interface Config {
  device: string;
  plug: { host: string; switchId: number; password: string | null };
  thresholds: { deadBelowWatts: number; onAboveWatts: number; standbyNeverZero: boolean };
  timing: {
    pollSeconds: number;
    deadForSeconds: number;
    offSeconds: number;
    verifySeconds: number;
    settleSeconds: number;
    armAfterSeconds: number;
  };
  recovery: {
    maxAttempts: number;
    powerBack: PowerBack;
    hoursBetweenCuts: number;
    trustAfterHours: number;
    failsafe: boolean;
  };
  notify: { url: string; format: NotifyFormat } | null;
  database: string;
  traceDays: number;
}

/** How long after the planned switch-on the plug should do it by itself. */
export const FAILSAFE_MARGIN_SECONDS = 300;

export class ConfigError extends Error {}

type Obj = Record<string, unknown>;

/** Reads one mapping and, in done(), rejects keys nobody asked for. */
class Section {
  #path: string;
  #values: Obj;
  #known = new Set<string>();

  constructor(path: string, value: unknown) {
    if (
      value !== undefined &&
      value !== null &&
      (typeof value !== 'object' || Array.isArray(value))
    ) {
      throw new ConfigError(`${path || 'config'} must be a mapping`);
    }
    this.#path = path;
    this.#values = (value ?? {}) as Obj;
  }

  name(key: string): string {
    return this.#path ? `${this.#path}.${key}` : key;
  }

  raw(key: string): unknown {
    this.#known.add(key);
    return this.#values[key] ?? undefined;
  }

  section(key: string): Section {
    return new Section(this.name(key), this.raw(key));
  }

  string(key: string, fallback?: string): string {
    const v = this.raw(key) ?? fallback;
    if (typeof v !== 'string' || v.trim() === '')
      throw new ConfigError(`${this.name(key)} must be a non-empty string`);
    return v.trim();
  }

  number(key: string, fallback: number, min: number, integer = false): number {
    const v = this.raw(key) ?? fallback;
    if (
      typeof v !== 'number' ||
      !Number.isFinite(v) ||
      v < min ||
      (integer && !Number.isInteger(v))
    ) {
      throw new ConfigError(
        `${this.name(key)} must be ${integer ? 'a whole number' : 'a number'} of at least ${min}`,
      );
    }
    return v;
  }

  boolean(key: string, fallback: boolean): boolean {
    const v = this.raw(key) ?? fallback;
    if (typeof v !== 'boolean') throw new ConfigError(`${this.name(key)} must be true or false`);
    return v;
  }

  done(): void {
    for (const key of Object.keys(this.#values)) {
      if (!this.#known.has(key)) throw new ConfigError(`unknown setting: ${this.name(key)}`);
    }
  }
}

/** The errors say what and where, but never quote the file, because it can hold secrets. */
function readYaml(text: string): unknown {
  // Without the log level, the library prints warnings of its own that quote the file.
  const doc = parseDocument(text, { logLevel: 'error' });
  // A warning is an unknown tag or directive, such as an unquoted value that starts with "!".
  const problem = doc.errors[0] ?? doc.warnings[0];
  if (problem) {
    const at = problem.linePos?.[0];
    const what = problem.code.toLowerCase().replaceAll('_', ' ');
    throw new ConfigError(
      `not valid YAML${at ? ` at line ${at.line}, column ${at.col}` : ''}: ${what}` +
        (doc.errors[0] ? '' : '. A value that starts with "!" or "%" needs quotes'),
    );
  }
  try {
    return doc.toJS();
  } catch {
    throw new ConfigError(
      'not valid YAML: an alias without an anchor. A value that starts with "*" needs quotes',
    );
  }
}

/** JSON is valid YAML, so this reads both. */
export function parseConfig(text: string, baseDir: string, env: NodeJS.ProcessEnv = {}): Config {
  const doc = readYaml(text);
  const root = new Section('', doc);

  const plug = root.section('plug');
  const thresholds = root.section('thresholds');
  const timing = root.section('timing');
  const recovery = root.section('recovery');

  const config: Config = {
    device: root.string('device', 'device'),
    plug: {
      host: plug.string('host'),
      switchId: plug.number('switchId', 0, 0, true),
      password: null,
    },
    thresholds: {
      deadBelowWatts: thresholds.number('deadBelowWatts', 0.5, 0.01),
      onAboveWatts: thresholds.number('onAboveWatts', 15, 0.01),
      standbyNeverZero: thresholds.boolean('standbyNeverZero', false),
    },
    timing: {
      pollSeconds: timing.number('pollSeconds', 15, 1),
      deadForSeconds: timing.number('deadForSeconds', 120, 10),
      offSeconds: timing.number('offSeconds', 300, 5),
      verifySeconds: timing.number('verifySeconds', 180, 10),
      settleSeconds: timing.number('settleSeconds', 60, 0),
      armAfterSeconds: timing.number('armAfterSeconds', 1800, 0),
    },
    recovery: {
      maxAttempts: recovery.number('maxAttempts', 1, 1, true),
      powerBack: 'auto',
      hoursBetweenCuts: recovery.number('hoursBetweenCuts', 2, 0.5),
      trustAfterHours: recovery.number('trustAfterHours', 48, 1),
      failsafe: recovery.boolean('failsafe', true),
    },
    notify: null,
    database: resolve(baseDir, root.string('database', 'resurrector.db')),
    traceDays: root.number('traceDays', 14, 1),
  };

  if (plug.raw('password') !== undefined) config.plug.password = plug.string('password');
  if (env.RESURRECTOR_PLUG_PASSWORD) config.plug.password = env.RESURRECTOR_PLUG_PASSWORD;

  if (!/^[A-Za-z0-9.\-]+(:\d+)?$/.test(config.plug.host)) {
    throw new ConfigError('plug.host must be an IP address or hostname, without http://');
  }
  const powerBack = recovery.string('powerBack', 'auto');
  if (powerBack !== 'auto' && powerBack !== 'manual') {
    throw new ConfigError('recovery.powerBack must be auto or manual');
  }
  if (powerBack === 'manual') {
    if (!config.thresholds.standbyNeverZero) {
      throw new ConfigError('recovery.powerBack: manual needs thresholds.standbyNeverZero: true');
    }
    // The plug must not switch itself back on.
    config.recovery.failsafe = false;
  }
  config.recovery.powerBack = powerBack;

  if (config.thresholds.onAboveWatts <= config.thresholds.deadBelowWatts) {
    throw new ConfigError('thresholds.onAboveWatts must be higher than thresholds.deadBelowWatts');
  }
  if (config.timing.pollSeconds > 60)
    throw new ConfigError('timing.pollSeconds must be at most 60');
  if (config.timing.pollSeconds * 2 > config.timing.deadForSeconds) {
    throw new ConfigError('timing.deadForSeconds must be at least twice timing.pollSeconds');
  }

  if (root.raw('notify') !== undefined) {
    const notify = root.section('notify');
    const url = notify.string('url');
    const format = notify.string('format', 'json');
    if (!URL.canParse(url) || !/^https?:$/.test(new URL(url).protocol)) {
      throw new ConfigError('notify.url must be an http(s) URL');
    }
    if (new URL(url).username || new URL(url).password) {
      throw new ConfigError('notify.url must not contain a username or password');
    }
    if (format !== 'json' && format !== 'text' && format !== 'discord') {
      throw new ConfigError('notify.format must be json, text or discord');
    }
    config.notify = { url, format };
    notify.done();
  }

  for (const s of [plug, thresholds, timing, recovery, root]) s.done();
  return config;
}

export function loadConfig(path: string): Config {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (err) {
    throw new ConfigError(`cannot read ${path}: ${(err as Error).message}`);
  }
  return parseConfig(text, dirname(resolve(path)), process.env);
}

export function machineConfig(c: Config, dryRun: boolean): MachineConfig {
  return {
    deadBelowWatts: c.thresholds.deadBelowWatts,
    onAboveWatts: c.thresholds.onAboveWatts,
    deadForMs: c.timing.deadForSeconds * 1000,
    offMs: c.timing.offSeconds * 1000,
    verifyMs: c.timing.verifySeconds * 1000,
    settleMs: c.timing.settleSeconds * 1000,
    armAfterMs: c.timing.armAfterSeconds * 1000,
    // Room for two lost polls with their timeouts, plus slack. Never longer than
    // the proof itself.
    maxGapMs:
      1000 *
      Math.min(c.timing.pollSeconds * 3 + REQUEST_TIMEOUT_SECONDS * 2 + 5, c.timing.deadForSeconds),
    failsafeMs: c.recovery.failsafe ? 1000 * (c.timing.offSeconds + FAILSAFE_MARGIN_SECONDS) : null,
    maxAttempts: c.recovery.maxAttempts,
    standbyNeverZero: c.thresholds.standbyNeverZero,
    manualPowerBack: c.recovery.powerBack === 'manual',
    minBetweenCutsMs: c.recovery.hoursBetweenCuts * 60 * 60 * 1000,
    trustAfterMs: c.recovery.trustAfterHours * 60 * 60 * 1000,
    dryRun,
  };
}
