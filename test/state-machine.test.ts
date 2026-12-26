import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { machineConfig, parseConfig } from '../src/config.ts';
import { initialState, resume, step, type Effect, type MachineState } from '../src/state-machine.ts';

const base = machineConfig(parseConfig('plug: { host: plug }', '/'), false);
const MIN = 60_000;

class Rig {
  state: MachineState = initialState(0);
  effects: Effect[] = [];
  at = 0;
  cfg = base;

  constructor(cfg: Partial<typeof base> = {}) {
    this.cfg = { ...base, ...cfg };
  }

  sample(watts: number, output = true): Effect[] {
    const r = step(this.state, { at: this.at, output, watts }, this.cfg);
    this.state = r.state;
    this.effects.push(...r.effects);
    this.at += 15_000;
    return r.effects;
  }

  feed(minutes: number, watts: number, output = true): this {
    for (let i = 0; i < minutes * 4; i++) this.sample(watts, output);
    return this;
  }

  get switches(): boolean[] {
    return this.effects.flatMap((e) => (e.type === 'switch' ? [e.on] : []));
  }

  get events(): string[] {
    return this.effects.flatMap((e) => (e.type === 'notify' ? [e.event] : []));
  }

  get lastIncident() {
    return this.effects.flatMap((e) => (e.type === 'incident' ? [e.incident] : [])).at(-1);
  }
}

/** 40 minutes of standby arms it, then 0 W until the detector acts. */
const died = (cfg: Partial<typeof base> = {}) => new Rig(cfg).feed(40, 2).feed(2.25, 0);

function replay(file: string, cfg: Partial<typeof base>): Rig {
  const rig = new Rig(cfg);
  for (const line of readFileSync(new URL(`traces/${file}`, import.meta.url), 'utf8').split('\n')) {
    if (!/^\d/.test(line)) continue;
    const [seconds, output, watts] = line.split(',').map(Number);
    rig.at = seconds! * 1000;
    rig.sample(watts!, output === 1);
  }
  return rig;
}

test('synthetic trace: a standby death is found once, with its standby time', () => {
  const rig = replay('synthetic-standby-death.csv', { dryRun: true });
  assert.deepEqual(rig.events, ['death']);
  assert.deepEqual(rig.switches, []);
  const i = rig.lastIncident!;
  assert.equal(i.outcome, 'dry_run');
  assert.equal(i.deadSince, 180 * MIN);
  assert.equal(i.detectedAt, 182 * MIN);
  assert.equal(i.stateBefore, 'STANDBY');
  assert.equal(i.deadSince - i.stateBeforeSince!, 120 * MIN);
});

test('synthetic trace: a normal evening triggers nothing', () => {
  const rig = replay('synthetic-normal-evening.csv', {});
  assert.deepEqual(rig.effects, []);
  assert.equal(rig.state.phase, 'STANDBY');
});

test('synthetic trace: a device with 0 W standby is never switched, and is reported once', () => {
  const rig = replay('synthetic-zero-standby.csv', {});
  assert.deepEqual(rig.switches, []);
  assert.deepEqual(rig.events, ['not_armed']);
});

test('recovery: off, full delay, on, verified', () => {
  const rig = died();
  assert.equal(rig.state.phase, 'RECOVERING');
  assert.deepEqual(rig.switches, [false]);
  rig.feed(5, 0, false);
  assert.deepEqual(rig.switches, [false], 'must stay off for the whole delay');
  rig.sample(0, false);
  assert.deepEqual(rig.switches, [false, true]);
  rig.feed(2, 2);
  assert.equal(rig.state.phase, 'STANDBY');
  assert.equal(rig.state.incident, null);
  assert.deepEqual(rig.events, ['death', 'recovered']);
  assert.equal(rig.lastIncident!.outcome, 'recovered');
});

test('commands are repeated until the plug obeys', () => {
  const rig = died().feed(1, 0);
  assert.deepEqual(rig.switches, [false, false, false, false, false]);
  rig.feed(5.25, 0, false).feed(0.5, 0, false);
  assert.deepEqual(rig.switches.slice(5), [true, true, true]);
});

test('still dead after recovery: gives up and does not loop', () => {
  const rig = died().feed(5.25, 0, false).feed(24 * 60, 0);
  assert.equal(rig.state.phase, 'DEAD_CONFIRMED');
  assert.deepEqual(rig.switches, [false, true]);
  assert.deepEqual(rig.events, ['death', 'failed']);
});

test('a manual power-cycle of a device we gave up on does not start another recovery', () => {
  const rig = died().feed(5.25, 0, false).feed(10, 0).feed(10, 0, false).feed(60, 0);
  assert.deepEqual(rig.switches, [false, true]);
  assert.equal(rig.state.phase, 'DEAD_CONFIRMED');
  rig.feed(2, 2);
  assert.equal(rig.state.phase, 'STANDBY');
  assert.equal(rig.lastIncident!.outcome, 'failed');
  assert.notEqual(rig.lastIncident!.revivedAt, null);
});

test('maxAttempts allows a second cycle', () => {
  const rig = died({ maxAttempts: 2 }).feed(5.25, 0, false).feed(3.25, 0);
  assert.deepEqual(rig.switches, [false, true, false]);
  assert.equal(rig.lastIncident!.attempts, 2);
});

test('a power blip during verification is not a recovery', () => {
  const rig = died().feed(5.25, 0, false);
  rig.sample(20);
  rig.feed(10, 0);
  assert.deepEqual(rig.events, ['death', 'failed']);
});

test('daily limit', () => {
  const rig = died({ maxPerDay: 2 });
  for (let i = 0; i < 2; i++) rig.feed(5.25, 0, false).feed(5, 2).feed(2.25, 0);
  assert.equal(rig.state.phase, 'DEAD_CONFIRMED');
  assert.equal(rig.lastIncident!.outcome, 'rate_limited');
  assert.deepEqual(rig.switches, [false, true, false, true]);
});

test('plug switched off by someone is left alone', () => {
  const rig = new Rig().feed(40, 2).feed(600, 0, false);
  assert.equal(rig.state.phase, 'PLUG_OFF');
  assert.deepEqual(rig.effects, []);
});

test('plug switched off by someone during verification is left alone', () => {
  const rig = died().feed(5.25, 0, false);
  rig.sample(0);
  rig.feed(60, 0, false);
  assert.deepEqual(rig.switches, [false, true]);
  assert.deepEqual(rig.events, ['death', 'interrupted']);
});

test('device that wakes up before the cut is not cut', () => {
  const rig = died();
  rig.sample(2);
  assert.deepEqual(rig.switches, [false]);
  assert.deepEqual(rig.events, ['death', 'self_recovered']);
  assert.equal(rig.state.recovery, null);
});

test('time without samples does not count towards death', () => {
  const rig = new Rig().feed(40, 2);
  rig.sample(0);
  rig.at += 30 * MIN;
  rig.sample(0);
  assert.equal(rig.state.phase, 'DEAD_SUSPECT');
  assert.deepEqual(rig.effects, []);
  rig.feed(2, 0);
  assert.deepEqual(rig.switches, [false]);
});

test('short bumps do not reset the time in standby', () => {
  const rig = new Rig().feed(40, 2).feed(0.5, 25).feed(20, 2).feed(1, 0).feed(20, 2).feed(2.25, 0);
  assert.equal(rig.lastIncident!.stateBeforeSince, 0);
});

test('clock set back while the plug is off: waits the full delay again, not longer', () => {
  const rig = died().feed(2, 0, false);
  rig.at -= 24 * 60 * MIN;
  rig.feed(5, 0, false);
  assert.deepEqual(rig.switches, [false]);
  rig.sample(0, false);
  assert.deepEqual(rig.switches, [false, true]);
});

test('resume: live continues a recovery, dry run drops it', () => {
  const { state } = died();
  assert.ok(resume(state, false, 1).state.recovery);
  const dry = resume(state, true, 1);
  assert.equal(dry.state.recovery, null);
  assert.equal(dry.effects.length, 1);
});

test('resume: a death only seen in a dry run gets a real attempt', () => {
  const rig = died({ dryRun: true });
  assert.deepEqual(rig.switches, []);
  rig.cfg = base;
  rig.state = resume(rig.state, false, rig.at).state;
  rig.feed(2.25, 0);
  assert.deepEqual(rig.switches, [false]);
});
