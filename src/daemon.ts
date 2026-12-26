import { FAILSAFE_MARGIN_SECONDS, machineConfig, type Config } from './config.ts';
import type { Store } from './log.ts';
import { describe, send, type Notification, type NotifyEvent } from './notify.ts';
import type { Plug } from './shelly.ts';
import {
  initialState,
  resume,
  step,
  type Effect,
  type Incident,
  type MachineState,
  type Sample,
} from './state-machine.ts';

/** Longer than a router restart, so that one doesn't send a message. */
const UNREACHABLE_AFTER_MS = 30 * 60 * 1000;
const PRUNE_EVERY_MS = 60 * 60 * 1000;

export interface DaemonDeps {
  plug: Plug;
  store: Store;
  config: Config;
  dryRun: boolean;
  now?: () => number;
  /** Milliseconds that only move forward, unlike `now`, which jumps when the clock is set. */
  uptime?: () => number;
  print?: (line: string) => void;
  notify?: (n: Notification, text: string) => Promise<void>;
}

export class Daemon {
  #plug: Plug;
  #store: Store;
  #config: Config;
  #dryRun: boolean;
  #now: () => number;
  #uptime: () => number;
  #print: (line: string) => void;
  #notify: (n: Notification, text: string) => Promise<void>;
  #state: MachineState;
  #failedPolls = 0;
  #failingSince = 0;
  #reportedUnreachable = false;
  /** Incidents from steps that could not be written yet. */
  #unsaved: Incident[] = [];
  #saving = true;
  #startupEffects: Effect[] = [];
  #warnedAboutTimer = false;
  #prunedAt = -Infinity;
  #pending = new Set<Promise<void>>();

  constructor(deps: DaemonDeps) {
    this.#plug = deps.plug;
    this.#store = deps.store;
    this.#config = deps.config;
    this.#dryRun = deps.dryRun;
    this.#now = deps.now ?? Date.now;
    this.#uptime = deps.uptime ?? (() => performance.now());
    this.#print = deps.print ?? console.log;
    const target = deps.config.notify;
    this.#notify = deps.notify ?? (async (n, text) => (target ? send(target, n, text) : undefined));

    const saved = this.#store.loadState();
    if (saved) {
      const { state, effects } = resume(saved, this.#dryRun, this.#now());
      this.#state = state;
      this.#unsaved = incidentsIn(effects);
      this.#startupEffects = effects;
      if (state.recovery)
        this.#print('continuing a recovery that was under way when the last run stopped');
    } else {
      this.#state = initialState(this.#now());
    }
  }

  get state(): MachineState {
    return this.#state;
  }

  async run(signal: AbortSignal): Promise<void> {
    const config = this.#config;
    this.#print(
      `watching ${config.device} at ${config.plug.host} every ${config.timing.pollSeconds}s` +
        (this.#dryRun ? ' (dry run: the plug will never be switched)' : ''),
    );
    if (this.#state.armedAt === null && !config.thresholds.standbyNeverZero) {
      this.#print(
        'not armed yet: 0 W is not trusted to mean dead until the device has proven that its standby is normally above 0 W',
      );
    }
    while (!signal.aborted) {
      await this.tick();
      await wait(config.timing.pollSeconds * 1000, signal);
    }
    if (this.#state.recovery && !this.#dryRun) {
      this.#print(
        'WARNING: stopped during a recovery, so the plug may be off. ' +
          (config.recovery.powerBack === 'manual'
            ? 'Switch it on when you want to use the device.'
            : (config.recovery.failsafe ? 'It should switch itself back on. ' : '') +
              'Starting again also finishes the recovery.'),
      );
    }
    await Promise.race([this.settled(), new Promise((r) => setTimeout(r, 5_000).unref())]);
  }

  /** Resolves when all notifications sent so far have been dealt with. */
  async settled(): Promise<void> {
    await Promise.all(this.#pending);
  }

  /** One poll. Never rejects because of the plug or the webhook. */
  async tick(): Promise<void> {
    for (const effect of this.#startupEffects.splice(0)) await this.#perform(effect, this.#now());
    let sample: Sample;
    try {
      const status = await this.#plug.getStatus();
      sample = {
        at: this.#now(),
        output: status.output,
        watts: status.watts,
        timerRunning: status.timerRunning,
      };
      this.#checkTimer(status.output && status.timerRunning);
    } catch (err) {
      if (this.#failedPolls === 0) this.#failingSince = this.#uptime();
      this.#failedPolls += 1;
      if (this.#failedPolls === 1 || this.#failedPolls % 100 === 0) {
        this.#print(`poll failed (${this.#failedPolls} in a row): ${(err as Error).message}`);
      }
      const awayMs = this.#uptime() - this.#failingSince;
      if (!this.#reportedUnreachable && awayMs >= UNREACHABLE_AFTER_MS) {
        this.#reportedUnreachable = true;
        this.#tell('unreachable', this.#now(), null, awayMs);
      }
      return;
    }
    if (this.#reportedUnreachable) {
      this.#reportedUnreachable = false;
      this.#tell('reachable', sample.at, null, this.#uptime() - this.#failingSince);
    }
    if (this.#failedPolls > 0) {
      this.#print(`plug is answering again after ${this.#failedPolls} failed polls`);
      this.#failedPolls = 0;
    }

    const before = this.#state;
    const { state, effects } = step(before, sample, machineConfig(this.#config, this.#dryRun));
    // Saved before the plug is touched: a crash after "off" must not forget it.
    // If it can't be saved, no power is cut, but a cut that is under way is finished.
    const saved = this.#save(state, incidentsIn(effects), sample);
    if (!saved && effects.some((e) => e.type === 'switch' && !e.on)) {
      this.#state = { ...before, lastSampleAt: sample.at };
      return;
    }
    if (!saved) this.#unsaved.push(...incidentsIn(effects));
    this.#state = state;

    if (state.phase !== before.phase)
      this.#print(`${before.phase} -> ${state.phase} (${sample.watts} W)`);
    if (state.armedAt !== before.armedAt)
      this.#print(
        state.armedAt === null
          ? 'no longer armed'
          : 'armed: the device woke from a long non-zero standby',
      );

    for (const effect of effects) await this.#perform(effect, sample.at);

    if (saved && sample.at - this.#prunedAt >= PRUNE_EVERY_MS) {
      this.#prunedAt = sample.at;
      try {
        this.#store.pruneSamples(sample.at - this.#config.traceDays * 24 * 60 * 60 * 1000);
      } catch (err) {
        this.#print(`could not delete old samples: ${(err as Error).message}`);
      }
    }
  }

  async #perform(effect: Effect, at: number): Promise<void> {
    if (effect.type === 'switch') {
      if (this.#dryRun) return; // The detector never asks for this in a dry run. Belt and braces.
      const { failsafe } = this.#config.recovery;
      const revert =
        !effect.on && failsafe
          ? this.#config.timing.offSeconds + FAILSAFE_MARGIN_SECONDS
          : undefined;
      try {
        await this.#plug.setOutput(effect.on, revert);
        this.#print(`switched plug ${effect.on ? 'on' : 'off'}`);
      } catch (err) {
        this.#print(
          `could not switch plug ${effect.on ? 'on' : 'off'}, will retry: ${(err as Error).message}`,
        );
      }
    } else if (effect.type === 'notify') {
      this.#tell(effect.event, at, effect.incident);
    }
  }

  /** Not awaited by anyone: a slow webhook must not delay a recovery. */
  #tell(event: NotifyEvent, at: number, incident: Incident | null = null, awayMs?: number): void {
    const n: Notification = { event, device: this.#config.device, at, incident, awayMs };
    const text = describe(n, this.#config.timing.offSeconds);
    this.#print(text);
    const sending = this.#notify(n, text)
      .catch((err: Error) => this.#print(`notification failed: ${err.message}`))
      .finally(() => this.#pending.delete(sending));
    this.#pending.add(sending);
  }

  #save(state: MachineState, incidents: Incident[], sample: Sample): boolean {
    try {
      this.#store.save(state, [...this.#unsaved, ...incidents], sample);
      this.#unsaved = [];
      this.#saving = true;
      return true;
    } catch (err) {
      if (this.#saving) {
        this.#print(`cannot write the database: ${(err as Error).message}`);
        this.#tell('not_saving', sample.at);
      }
      this.#saving = false;
      return false;
    }
  }

  #checkTimer(running: boolean): void {
    if (running && !this.#warnedAboutTimer) {
      this.#print('WARNING: the plug is on with a timer running and may switch itself off.');
    }
    this.#warnedAboutTimer = running;
  }
}

function incidentsIn(effects: Effect[]) {
  return effects.flatMap((e) => (e.type === 'incident' ? [e.incident] : []));
}

function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done);
  });
}
