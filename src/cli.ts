#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
import { existsSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { ConfigError, loadConfig, type Config } from './config.ts';
import { Daemon } from './daemon.ts';
import { Store } from './log.ts';
import { describe, failureReason, send, type Notification } from './notify.ts';
import { formatLog, formatTrace, localTime } from './report.ts';
import { ShellyPlug } from './shelly.ts';

const USAGE = `Usage: resurrector <command> [options]

  run              watch the device and revive it when it dies
    --dry-run      detect and log, never switch the plug
  check            read the plug for a while and report what it sees
    --seconds N    how long (default 30)
  test-notify      send one test message to the webhook
  log              list recorded deaths
    --limit N      how many (default 20)
    --json         everything, as JSON
  trace ID         print the recorded watts around a death as CSV

  -c, --config F   config file (default resurrector.yaml)
  -h, --help`;

class UsageError extends Error {}

function positiveInt(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  if (!/^[1-9]\d*$/.test(value)) throw new UsageError(`${name} must be a positive whole number`);
  return Number(value);
}

async function run(config: Config, dryRun: boolean): Promise<void> {
  const store = new Store(config.database, config.device);
  const stop = new AbortController();
  for (const s of ['SIGINT', 'SIGTERM'] as const) process.once(s, () => stop.abort());
  const print = (line: string) => console.log(`${localTime(Date.now())}  ${line}`);
  try {
    await new Daemon({ plug: new ShellyPlug(config.plug), store, config, dryRun, print }).run(
      stop.signal,
    );
  } finally {
    store.close();
  }
}

async function check(config: Config, seconds: number): Promise<void> {
  const plug = new ShellyPlug(config.plug);
  const info = await plug.getDeviceInfo();
  console.log(
    `Plug:   ${info.id} (model ${info.model}, generation ${info.gen}, firmware ${info.firmware})`,
  );

  const watts: number[] = [];
  const end = Date.now() + seconds * 1000;
  do {
    const status = await plug.getStatus();
    if (!status.output) {
      console.log('Output: off. Switch the plug on, then check again.');
      return;
    }
    watts.push(status.watts);
    await sleep(Math.min(2000, Math.max(0, end - Date.now())));
  } while (Date.now() < end);

  const max = Math.max(...watts);
  const min = Math.min(...watts);
  console.log(`Output: on, drawing ${min === max ? max : `${min} to ${max}`} W`);

  const settings = await plug.getSwitchConfig();
  if (settings.auto_off === true)
    console.log('WARNING: the plug has auto-off enabled, which will cut the power by itself.');
  const autoOn = settings.auto_on_delay;
  if (
    settings.auto_on === true &&
    typeof autoOn === 'number' &&
    (autoOn < config.timing.offSeconds || config.recovery.powerBack === 'manual')
  ) {
    console.log(
      `WARNING: the plug has auto-on after ${autoOn}s, which will end the power cut early.`,
    );
  }
  if (settings.initial_state === 'off') {
    console.log(
      'WARNING: the plug stays off after a power failure. Set its power-on default to "on" in the Shelly app.',
    );
  }

  const { deadBelowWatts, onAboveWatts } = config.thresholds;
  if (max < deadBelowWatts) {
    console.log(
      'WARNING: this counts as dead. If the device is healthy and in standby right now, its standby\n' +
        'is too low to tell apart from death, and this tool cannot help.',
    );
  } else if (min < deadBelowWatts) {
    console.log(
      `WARNING: readings dip below ${deadBelowWatts} W (thresholds.deadBelowWatts). Consider lowering it.`,
    );
  } else {
    console.log(
      `Looks like: ${min >= onAboveWatts ? 'on' : max < onAboveWatts ? 'standby' : 'changing between on and standby'}`,
    );
  }
}

async function testNotify(config: Config): Promise<void> {
  if (!config.notify) throw new ConfigError('there is no "notify" section, so nothing can be sent');
  const n: Notification = { event: 'test', device: config.device, at: Date.now(), incident: null };
  try {
    await send(config.notify, n, describe(n, config.timing.offSeconds), []);
  } catch (err) {
    throw new Error(`the webhook did not accept the test message: ${failureReason(err)}`);
  }
  console.log('The webhook accepted the test message. Check that it arrived.');
}

function openExisting(config: Config): Store {
  if (!existsSync(config.database))
    throw new Error(`no log yet at ${config.database}; start "resurrector run" first`);
  return new Store(config.database, config.device);
}

async function main(argv: string[]): Promise<void> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        config: { type: 'string', short: 'c', default: 'resurrector.yaml' },
        help: { type: 'boolean', short: 'h' },
        'dry-run': { type: 'boolean' },
        json: { type: 'boolean' },
        limit: { type: 'string' },
        seconds: { type: 'string' },
      },
    });
  } catch (err) {
    throw new UsageError((err as Error).message);
  }
  const { values, positionals } = parsed;
  const [command, arg, ...extra] = positionals;
  if (values.help) return console.log(USAGE);
  if (!command) throw new UsageError('which command?');
  if (extra.length > 0 || (arg !== undefined && command !== 'trace'))
    throw new UsageError('too many arguments');

  // An option that does nothing here is a mistake, and "--dry-run" must never be ignored silently.
  const allowed: Record<string, string[]> = {
    run: ['dry-run'],
    check: ['seconds'],
    'test-notify': [],
    log: ['limit', 'json'],
    trace: [],
  };
  const own = allowed[command];
  if (!own) throw new UsageError(`unknown command: ${command}`);
  for (const key of Object.keys(values)) {
    if (key !== 'config' && !own.includes(key))
      throw new UsageError(`--${key} does not apply to "${command}"`);
  }

  const seconds = positiveInt(values.seconds, 30, '--seconds');
  const limit = positiveInt(values.limit, 20, '--limit');
  const config = loadConfig(values.config);

  if (command === 'run') return run(config, values['dry-run'] ?? false);
  if (command === 'check') return check(config, seconds);
  if (command === 'test-notify') return testNotify(config);

  const id = command === 'trace' ? positiveInt(arg ?? '', 0, 'incident ID') : 0;
  const store = openExisting(config);
  try {
    if (command === 'log') {
      const all = store.incidents();
      console.log(values.json ? JSON.stringify(all, null, 2) : formatLog(all, Date.now(), limit));
      return;
    }
    const incident = store.incident(id);
    if (!incident) throw new Error(`no incident ${id}`);
    const after = 10 * 60 * 1000;
    const samples = store.samples(
      incident.deadSince - 60 * 60 * 1000,
      (incident.revivedAt ?? incident.detectedAt) + after,
    );
    if (samples.length === 0)
      throw new Error(`samples for incident ${id} are gone (kept for ${config.traceDays} days)`);
    console.log(formatTrace(samples));
  } finally {
    store.close();
  }
}

main(process.argv.slice(2)).catch((err: Error) => {
  if (err instanceof UsageError) console.error(`${err.message}\n\n${USAGE}`);
  else console.error(`${err instanceof ConfigError ? 'config: ' : ''}${err.message}`);
  process.exitCode = err instanceof UsageError || err instanceof ConfigError ? 2 : 1;
});
