import { machineConfig, type Config } from './config.ts';
import type { Store } from './log.ts';
import { describe, send, type Notification } from './notify.ts';
import type { Plug } from './shelly.ts';
import { initialState, resume, step, type Effect, type MachineState, type Sample } from './state-machine.ts';

/** How long after the planned switch-on the plug should do it by itself. */
export const FAILSAFE_MARGIN_SECONDS = 300;
const PRUNE_EVERY_MS = 60 * 60 * 1000;

export interface DaemonDeps {
  plug: Plug;
  store: Store;
  config: Config;
  dryRun: boolean;
  now?: () => number;
  print?: (line: string) => void;
  notify?: (n: Notification, text: string) => Promise<void>;
}

export class Daemon {
  #plug: Plug;
  #store: Store;
  #config: Config;
  #dryRun: boolean;
  #now: () => number;
  #print: (line: string) => void;
  #notify: (n: Notification, text: string) => Promise<void>;
  #state: MachineState;
  #failedPolls = 0;
  #warnedAboutTimer = false;
  #prunedAt = -Infinity;
  #pending = new Set<Promise<void>>();

  constructor(deps: DaemonDeps) {
    this.#plug = deps.plug;
    this.#store = deps.store;
    this.#config = deps.config;
    this.#dryRun = deps.dryRun;
    this.#now = deps.now ?? Date.now;
    this.#print = deps.print ?? console.log;
    const target = deps.config.notify;
    this.#notify = deps.notify ?? (async (n, text) => target ? send(target, n, text) : undefined);

    const saved = this.#store.loadState();
    if (saved) {
      const { state, effects } = resume(saved, this.#dryRun, this.#now());
      this.#state = state;
      this.#store.save(state, incidentsIn(effects), null);
      if (state.recovery) this.#print('continuing a recovery that was under way when the last run stopped');
      if (saved.recovery && !state.recovery) {
        this.#print('WARNING: a recovery was under way and this is a dry run. The plug may be off; switch it on yourself.');
      }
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
    if (this.#state.armedAt === null) {
      this.#print('not armed yet: waiting to see a non-zero standby before trusting 0 W to mean dead');
    }
    while (!signal.aborted) {
      await this.tick();
      await wait(config.timing.pollSeconds * 1000, signal);
    }
    if (this.#state.recovery && !this.#dryRun) {
      this.#print(
        'WARNING: stopped during a recovery, so the plug may be off. ' +
          (config.recovery.failsafe ? 'It should switch itself back on. ' : '') +
          'Starting again also finishes the recovery.',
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
    let sample: Sample;
    try {
      const status = await this.#plug.getStatus();
      sample = { at: this.#now(), output: status.output, watts: status.watts };
      this.#checkTimer(status.output && status.timerRunning);
    } catch (err) {
      this.#failedPolls += 1;
      if (this.#failedPolls === 1 || this.#failedPolls % 100 === 0) {
        this.#print(`poll failed (${this.#failedPolls} in a row): ${(err as Error).message}`);
      }
      return;
    }
    if (this.#failedPolls > 0) {
      this.#print(`plug is answering again after ${this.#failedPolls} failed polls`);
      this.#failedPolls = 0;
    }

    const before = this.#state;
    const { state, effects } = step(before, sample, machineConfig(this.#config, this.#dryRun));
    // Saved before the plug is touched: a crash after "off" must not forget it.
    this.#store.save(state, incidentsIn(effects), sample);
    this.#state = state;

    if (state.phase !== before.phase) this.#print(`${before.phase} -> ${state.phase} (${sample.watts} W)`);
    if (state.armedAt !== before.armedAt) this.#print('armed: this device has a non-zero standby');

    for (const effect of effects) await this.#perform(effect, sample.at);

    if (sample.at - this.#prunedAt >= PRUNE_EVERY_MS) {
      this.#prunedAt = sample.at;
      this.#store.pruneSamples(sample.at - this.#config.traceDays * 24 * 60 * 60 * 1000);
    }
  }

  async #perform(effect: Effect, at: number): Promise<void> {
    if (effect.type === 'switch') {
      if (this.#dryRun) return; // The detector never asks for this in a dry run. Belt and braces.
      const { failsafe } = this.#config.recovery;
      const revert =
        !effect.on && failsafe ? this.#config.timing.offSeconds + FAILSAFE_MARGIN_SECONDS : undefined;
      try {
        await this.#plug.setOutput(effect.on, revert);
        this.#print(`switched plug ${effect.on ? 'on' : 'off'}`);
      } catch (err) {
        this.#print(`could not switch plug ${effect.on ? 'on' : 'off'}, will retry: ${(err as Error).message}`);
      }
    } else if (effect.type === 'notify') {
      const n: Notification = { event: effect.event, device: this.#config.device, at, incident: effect.incident };
      const text = describe(n, this.#config.timing.offSeconds);
      this.#print(text);
      // Not awaited: a slow webhook must not delay the recovery.
      const sending = this.#notify(n, text)
        .catch((err: Error) => this.#print(`notification failed: ${err.message}`))
        .finally(() => this.#pending.delete(sending));
      this.#pending.add(sending);
    }
  }

  #checkTimer(running: boolean): void {
    if (running && !this.#warnedAboutTimer) {
      this.#print('WARNING: the plug is on with a timer running and may switch itself off. Check its timers in the Shelly app.');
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
