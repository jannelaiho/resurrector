import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { machineConfig, parseConfig } from '../src/config.ts';
import {
  initialState,
  resume,
  step,
  type Effect,
  type MachineState,
} from '../src/state-machine.ts';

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

  sample(watts: number, output = true, timerRunning = false): Effect[] {
    const r = step(this.state, { at: this.at, output, watts, timerRunning }, this.cfg);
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

/** A long standby followed by ON arms it. Then 40 minutes of standby. */
const armed = (cfg: Partial<typeof base> = {}) => new Rig(cfg).feed(40, 2).feed(5, 86).feed(40, 2);
/** ... and 0 W until the detector acts. */
const died = (cfg: Partial<typeof base> = {}) => armed(cfg).feed(2.25, 0);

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
  assert.equal(i.deadSince, 220 * MIN);
  assert.equal(i.detectedAt, 222 * MIN);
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
  const rig = died()
    .feed(5.25, 0, false)
    .feed(24 * 60, 0);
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
  rig.sample(0);
  rig.feed(0.75, 20);
  assert.equal(rig.state.phase, 'RECOVERING');
  rig.feed(10, 0);
  assert.deepEqual(rig.events, ['death', 'failed']);
});

test('plug switched off by someone is left alone', () => {
  const rig = armed().feed(600, 0, false);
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
  const rig = armed();
  rig.sample(0);
  rig.at += 30 * MIN;
  rig.sample(0);
  assert.equal(rig.state.phase, 'DEAD_SUSPECT');
  assert.deepEqual(rig.effects, []);
  rig.feed(2, 0);
  assert.deepEqual(rig.switches, [false]);
});

test('short bumps do not reset the time in standby', () => {
  const rig = armed().feed(0.5, 25).feed(20, 2).feed(1, 0).feed(20, 2).feed(2.25, 0);
  assert.equal(rig.lastIncident!.stateBeforeSince, 45 * MIN);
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
  assert.deepEqual(
    dry.effects.map((e) => e.type),
    ['incident', 'notify'],
  );
});

test('resume: a death only seen in a dry run gets a real attempt', () => {
  const rig = died({ dryRun: true });
  assert.deepEqual(rig.switches, []);
  rig.cfg = base;
  rig.state = resume(rig.state, false, rig.at).state;
  const seen = rig.lastIncident!;
  rig.feed(2.25, 0);
  assert.deepEqual(rig.switches, [false]);
  assert.deepEqual(
    rig.lastIncident,
    { ...seen, attempts: 1, outcome: 'recovering' },
    'still the same death',
  );
});

test('a death only seen in a dry run is closed if the device wakes up instead', () => {
  const rig = died({ dryRun: true });
  rig.cfg = base;
  rig.state = resume(rig.state, false, rig.at).state;
  rig.feed(2, 2);
  assert.equal(rig.lastIncident!.outcome, 'dry_run');
  assert.notEqual(rig.lastIncident!.revivedAt, null);
  assert.equal(rig.state.retry, null);
});

test('0 W that follows the first standby proves nothing', () => {
  const rig = new Rig().feed(40, 2).feed(60, 0);
  assert.deepEqual(rig.switches, []);
  assert.deepEqual(rig.events, ['not_armed']);
});

test('a short bump out of standby does not arm', () => {
  const rig = new Rig().feed(40, 2).feed(0.5, 25).feed(5, 2).feed(60, 0);
  assert.equal(rig.state.armedAt, null);
  assert.deepEqual(rig.switches, []);
});

test('a gap interrupts the standby that arms', () => {
  const rig = new Rig().feed(20, 2);
  rig.at += 30 * MIN;
  rig.feed(20, 2).feed(5, 86);
  assert.equal(rig.state.armedAt, null);
});

test('raising the dead threshold disarms', () => {
  const rig = armed();
  rig.cfg = { ...base, deadBelowWatts: 3 };
  rig.feed(60, 2);
  assert.deepEqual(rig.switches, []);
  assert.equal(rig.state.armedAt, null);
});

test('a cut that never reached the plug needs new proof after a gap', () => {
  const rig = died();
  rig.at += 600 * MIN;
  rig.sample(0);
  assert.deepEqual(rig.switches, [false]);
  rig.feed(2, 0);
  assert.deepEqual(rig.switches, [false, false]);
});

test('verification starts over after a gap', () => {
  const rig = died({ maxAttempts: 2 }).feed(5.25, 0, false);
  rig.sample(0);
  rig.at += 60 * MIN;
  rig.feed(2, 0);
  assert.deepEqual(rig.switches, [false, true]);
  rig.feed(1.25, 0);
  assert.deepEqual(rig.switches, [false, true, false]);
});

test('two 0 W readings are not enough, however far apart', () => {
  const rig = armed({ maxGapMs: 120_000 });
  rig.sample(0);
  rig.at += 105_000;
  rig.sample(0);
  assert.deepEqual(rig.switches, []);
  rig.sample(0);
  assert.deepEqual(rig.switches, [false]);
});

test('time in standby is unknown if its start was not seen', () => {
  const rig = armed();
  rig.at += 5 * 24 * 60 * MIN;
  rig.feed(40, 2).feed(2.25, 0);
  assert.equal(rig.lastIncident!.stateBefore, 'STANDBY');
  assert.equal(rig.lastIncident!.stateBeforeSince, null);
});

/** Recovered, with the plug's failsafe timer due at `due`. */
function recoveredWithTimer(timerRunning: boolean) {
  const rig = died();
  const due = rig.at - 15_000 + 600_000;
  rig.feed(5.25, 0, false);
  while (rig.at < due) rig.sample(2, true, timerRunning);
  assert.equal(rig.state.phase, 'STANDBY');
  return rig;
}

test('an "off" by the failsafe timer is undone once', () => {
  const rig = recoveredWithTimer(true);
  rig.sample(0, false);
  assert.deepEqual(rig.switches, [false, true, true]);
  rig.sample(2);
  rig.feed(60, 0, false);
  assert.deepEqual(rig.switches, [false, true, true]);
  assert.equal(rig.state.phase, 'PLUG_OFF');
});

test('an "off" by the failsafe timer is undone even if noticed late', () => {
  const rig = recoveredWithTimer(true);
  rig.at += 30 * MIN;
  rig.sample(0, false);
  assert.deepEqual(rig.switches, [false, true, true]);
});

test('an "off" by a person at the same moment is respected', () => {
  const rig = recoveredWithTimer(false).feed(5, 0, false);
  assert.deepEqual(rig.switches, [false, true]);
  assert.equal(rig.state.phase, 'PLUG_OFF');
});

test('a dry run never undoes a failsafe "off"', () => {
  const rig = recoveredWithTimer(true);
  rig.state = resume(rig.state, true, rig.at).state;
  rig.sample(0, false);
  assert.deepEqual(rig.switches, [false, true]);
});

test('a gap or a switched-off plug between standby and ON does not arm', () => {
  const gap = new Rig().feed(40, 2);
  gap.at += 30 * MIN;
  gap.feed(5, 86);
  assert.equal(gap.state.armedAt, null);
  assert.equal(new Rig().feed(40, 2).feed(1, 0, false).feed(5, 86).state.armedAt, null);
});

test('a gap interrupts the proof that a recovery worked', () => {
  const rig = died().feed(5.25, 0, false).feed(0.75, 2);
  rig.at += 5 * MIN;
  rig.sample(2);
  assert.equal(rig.state.phase, 'RECOVERING');
});

test('state saved by an older version: its arming does not count', () => {
  const { probation, ...old } = armed().state;
  const rig = armed();
  rig.state = resume(old, false, rig.at).state;
  assert.equal(rig.state.armedAt, null);
  rig.feed(60, 0);
  assert.deepEqual(rig.switches, []);
  rig.feed(40, 2).feed(5, 86);
  assert.equal(rig.state.armedAt, null, 'needs 48 powered hours too');
  rig
    .feed(48 * 60, 2)
    .feed(5, 86)
    .feed(40, 2)
    .feed(2.25, 0);
  assert.deepEqual(rig.switches, [false]);
});

test('state saved by an older version: missing counters are filled in', () => {
  const { zeroCount, ...old } = armed().state;
  assert.equal(resume(old, false, 0).state.zeroCount, 0);
});

test('state saved by an older version: a cut it ordered is not repeated, but is finished', () => {
  const { probation, ...old } = died().state;
  const ignored = died();
  ignored.state = resume(old, false, ignored.at).state;
  ignored.feed(60, 0);
  assert.deepEqual(ignored.switches, [false], 'only the one from before');
  const obeyed = died();
  obeyed.state = resume(old, false, obeyed.at).state;
  obeyed.feed(5.25, 0, false);
  assert.deepEqual(obeyed.switches, [false, true]);
});

test('a TV that dies every week is revived every week', () => {
  const rig = armed();
  for (let week = 0; week < 4; week++) {
    rig.feed(2.25, 0).feed(5.25, 0, false);
    for (let day = 0; day < 7; day++) rig.feed(20 * 60, 2).feed(4 * 60, 86);
    rig.feed(60, 2);
  }
  assert.equal(rig.switches.length, 8);
  assert.equal(rig.events.filter((e) => e === 'recovered').length, 4);
});

test('a second death within two days is left to a person', () => {
  const rig = died()
    .feed(5.25, 0, false)
    .feed(24 * 60, 2)
    .feed(10, 0);
  assert.deepEqual(rig.switches, [false, true]);
  assert.equal(rig.lastIncident!.outcome, 'too_soon');
  assert.equal(rig.state.phase, 'DEAD_CONFIRMED');
});

// Healthy devices that sink to 0 W some time after being switched off, and draw
// something for a while after a power cut. Each is armed, so one cut is
// expected. None may be cut again and again.
for (const [warmMinutes, bootMinutes, everyDays] of [
  [35, 0, 1],
  [35, 0, 3],
  [35, 1.5, 1],
  [120, 0, 7],
  [120, 5, 1],
  [120, 120, 1],
  [120, 120, 3],
  [600, 600, 1],
] as const) {
  test(`healthy 0 W standby after ${warmMinutes} min, ${bootMinutes} min of draw after a cut, used every ${everyDays} days: one cut`, () => {
    const rig = armed();
    let warm = warmMinutes * 4;
    let output = true;
    for (let i = 0; i < 28 * 24 * 60 * 4; i++) {
      const hour = (i / 240) % 24;
      const on: boolean =
        output &&
        Math.floor(i / 5760) % everyDays === 0 &&
        ((hour >= 1 && hour < 2) || (hour >= 3 && hour < 4));
      if (on) warm = warmMinutes * 4;
      else if (output) warm -= 1;
      // Lost polls every night must not reset what was learned.
      if (i % 5760 === 5000) rig.at += 75_000;
      for (const e of rig.sample(!output ? 0 : on ? 86 : warm > 0 ? 2 : 0, output)) {
        if (e.type !== 'switch') continue;
        if (e.on && !output) warm = bootMinutes * 4;
        output = e.on;
      }
    }
    assert.deepEqual(rig.switches, [false, true]);
    assert.ok(rig.events.length <= 5, `nagged: ${rig.events}`);
    assert.equal(output, true);
  });
}

for (const [name, pause] of [
  ['the plug is off every night', (rig: Rig) => rig.feed(8 * 60, 0, false)],
  ['the plug is unreachable every night', (rig: Rig) => void (rig.at += 90 * MIN)],
] as const) {
  test(`a TV that dies every week is revived every week although ${name}`, () => {
    const rig = armed();
    for (let week = 0; week < 4; week++) {
      rig.feed(2.25, 0).feed(5.25, 0, false);
      for (let day = 0; day < 7; day++) {
        rig.feed(12 * 60, 2).feed(3 * 60, 86);
        pause(rig);
      }
      rig.feed(60, 2);
    }
    assert.equal(rig.switches.length, 8);
  });
}

test('trust is not regained during a dry run at 0 W', () => {
  const rig = died().feed(5.25, 0, false).feed(5, 2);
  rig.cfg = { ...base, dryRun: true };
  for (let day = 0; day < 4; day++) rig.feed(12 * 60, 2).feed(12 * 60, 0);
  rig.cfg = base;
  rig.state = resume(rig.state, false, rig.at).state;
  rig.feed(5, 2).feed(5, 0);
  assert.deepEqual(rig.switches, [false, true]);
});

test('a plug that is always switched back on: gives up', () => {
  const rig = died().feed(24 * 60, 0);
  assert.equal(rig.switches.length, 40);
  assert.deepEqual(rig.events, ['death', 'cut_failed']);
});

test('a plug that refuses for a minute is not given up on, however fast we poll', () => {
  const rig = armed();
  for (let i = 0; i < 200; i++) {
    rig.sample(0);
    rig.at -= 14_000;
  }
  assert.equal(rig.state.phase, 'RECOVERING');
});

test('a plug that ignores commands and keeps dropping out is given up on', () => {
  const rig = died();
  for (let i = 0; i < 12; i++) {
    rig.feed(5, 0);
    rig.at += 2 * MIN;
  }
  assert.deepEqual(rig.events, ['death', 'cut_failed']);
});

test('a plug that comes back after refusing for long is asked again before giving up', () => {
  const rig = died().feed(9.5, 0);
  const before = rig.switches.length;
  rig.at += 60 * MIN;
  rig.feed(2.25, 0);
  assert.ok(rig.switches.length > before);
  assert.equal(rig.state.phase, 'RECOVERING');
  rig.feed(5.25, 0, false);
  assert.equal(rig.switches.at(-1), true);
});

test('a plug that vanishes after every "off" is not switched forever', () => {
  const rig = armed();
  for (let i = 0; i < 100; i++) {
    const sent = rig.switches.length;
    for (let j = 0; j < 20 && rig.switches.length === sent; j++) rig.sample(0);
    rig.at += 11 * MIN;
  }
  assert.deepEqual(rig.switches, [false, false, false, false]);
  assert.deepEqual(rig.events, ['death', 'cut_failed']);
});

test('slow polling still gets three tries', () => {
  const rig = armed({ maxGapMs: 30 * MIN });
  for (let i = 0; i < 20; i++) {
    rig.sample(0);
    rig.at += 11 * MIN;
  }
  assert.equal(rig.switches.length, 3);
  assert.deepEqual(rig.events, ['death', 'cut_failed']);
});

test('a clock set back does not postpone trust', () => {
  const rig = died().feed(5.25, 0, false).feed(5, 2);
  rig.at -= 365 * 24 * 60 * MIN;
  rig.feed(50 * 60, 2).feed(2.25, 0);
  assert.deepEqual(rig.switches, [false, true, false]);
});

test('trust is not regained while nobody is watching or the plug is off', () => {
  const gap = died().feed(5.25, 0, false).feed(40, 2);
  gap.at += 72 * 60 * MIN;
  gap.feed(60, 2).feed(3, 0);
  assert.equal(gap.lastIncident!.outcome, 'too_soon');
  const off = died()
    .feed(5.25, 0, false)
    .feed(40, 2)
    .feed(72 * 60, 0, false)
    .feed(60, 2)
    .feed(3, 0);
  assert.equal(off.lastIncident!.outcome, 'too_soon');
});

test("a person's own timer is respected after a recovery", () => {
  const rig = recoveredWithTimer(false).feed(24 * 60, 2);
  for (let i = 0; i < 40; i++) rig.sample(2, true, true);
  rig.feed(5, 0, false);
  assert.deepEqual(rig.switches, [false, true]);
});

test('auto-off on the plug is not fought over', () => {
  const rig = recoveredWithTimer(true);
  rig.sample(0, false);
  for (let i = 0; i < 40; i++) rig.sample(2, true, true);
  rig.feed(60, 0, false);
  assert.deepEqual(rig.switches, [false, true, true]);
});

test('switched off by a person before the failsafe timer is due: stays off', () => {
  const rig = died().feed(5.25, 0, false);
  for (let i = 0; i < 8; i++) rig.sample(2, true, true);
  rig.feed(60, 0, false);
  assert.deepEqual(rig.switches, [false, true]);
  assert.equal(rig.state.phase, 'PLUG_OFF');
});

/** Two weeks of a TV that is watched every evening and dies `afterMinutes` into every standby. */
function diesInEveryStandby(afterMinutes: number, cfg: Partial<typeof base>) {
  const rig = new Rig(cfg);
  let output = true;
  let dead = false;
  let standby = 0;
  let deadSamples = 0;
  const cutAt: number[] = [];
  for (let i = 0; i < 14 * 24 * 60 * 4; i++) {
    const hour = (i / 240) % 24;
    const on: boolean = output && !dead && hour >= 18 && hour < 22;
    if (on) standby = 0;
    else if (output && !dead && ++standby > afterMinutes * 4) dead = true;
    if (dead) deadSamples += 1;
    for (const e of rig.sample(!output || dead ? 0 : on ? 86 : 2, output)) {
      if (e.type !== 'switch') continue;
      if (!e.on) cutAt.push(rig.at);
      if (e.on && !output) {
        dead = false;
        standby = 0;
      }
      output = e.on;
    }
  }
  return { rig, cutAt, deadSamples };
}

for (const minutes of [5, 45, 115, 300, 600]) {
  test(`a TV that dies ${minutes} min into every standby is revived every time`, () => {
    const { rig, cutAt, deadSamples } = diesInEveryStandby(minutes, { standbyNeverZero: true });
    const count = (event: string) => rig.events.filter((e) => e === event).length;
    assert.ok(cutAt.length >= 14);
    assert.ok(count('death') - count('recovered') <= 1);
    assert.ok(!rig.events.includes('failed'));
    for (let i = 1; i < cutAt.length; i++) assert.ok(cutAt[i]! - cutAt[i - 1]! >= 120 * MIN);
    // Dead for two hours at most, and for only minutes if it lasts longer than that.
    const perDeath = deadSamples / 4 / count('death');
    assert.ok(perDeath <= (minutes >= 115 ? 10 : 125), `dead for ${perDeath} min on average`);
  });
}

test('standbyNeverZero: a TV that stays dead after a cut is not cut again', () => {
  const rig = new Rig({ standbyNeverZero: true })
    .feed(2.25, 0)
    .feed(5.25, 0, false)
    .feed(7 * 24 * 60, 0);
  assert.deepEqual(rig.switches, [false, true]);
  assert.deepEqual(rig.events, ['death', 'failed']);
});

test('standbyNeverZero: a death that waits is one incident, and a TV that wakes meanwhile is not cut', () => {
  const again = () =>
    new Rig({ standbyNeverZero: true }).feed(2.25, 0).feed(5.25, 0, false).feed(10, 2).feed(10, 0);
  const waiting = again();
  assert.equal(waiting.lastIncident!.outcome, 'waiting');
  const { detectedAt } = waiting.lastIncident!;
  waiting.feed(100, 0);
  assert.equal(waiting.lastIncident!.outcome, 'recovering');
  assert.equal(waiting.lastIncident!.detectedAt, detectedAt);
  const woken = again().feed(10, 86).feed(180, 2);
  assert.deepEqual(woken.switches, [false, true]);
  assert.notEqual(woken.lastIncident!.revivedAt, null);
});

test('standbyNeverZero: a waiting death needs fresh proof after a gap', () => {
  const rig = new Rig({ standbyNeverZero: true })
    .feed(2.25, 0)
    .feed(5.25, 0, false)
    .feed(10, 2)
    .feed(10, 0);
  rig.at += 180 * MIN;
  rig.sample(0);
  assert.deepEqual(rig.switches, [false, true]);
  rig.feed(2, 0);
  assert.deepEqual(rig.switches, [false, true, false]);
});

test('standbyNeverZero: a clock set back delays a cut by the minimum time at most', () => {
  const rig = new Rig({ standbyNeverZero: true }).feed(2.25, 0).feed(5.25, 0, false).feed(10, 2);
  rig.at -= 365 * 24 * 60 * MIN;
  rig.feed(115, 0);
  assert.deepEqual(rig.switches, [false, true]);
  rig.feed(10, 0);
  assert.deepEqual(rig.switches.slice(0, 3), [false, true, false]);
});

test('standbyNeverZero: a dry run logs every death and never switches', () => {
  const rig = new Rig({ standbyNeverZero: true, dryRun: true });
  for (let i = 0; i < 5; i++) rig.feed(60, 2).feed(300, 0);
  assert.deepEqual(rig.switches, []);
  assert.deepEqual(rig.events, ['death', 'death', 'death', 'death', 'death']);
});

test('turning standbyNeverZero on revives a TV that was left dead', () => {
  const rig = died()
    .feed(5.25, 0, false)
    .feed(24 * 60, 2)
    .feed(10, 0);
  assert.equal(rig.lastIncident!.outcome, 'too_soon');
  rig.cfg = { ...base, standbyNeverZero: true };
  rig.feed(3, 0);
  assert.equal(rig.state.phase, 'RECOVERING');
  assert.deepEqual(rig.events, ['death', 'recovered', 'death', 'death'], 'and says so');
});

const manual = { standbyNeverZero: true, manualPowerBack: true, failsafeMs: null };

test('manual: the plug stays off until a person switches it on', () => {
  const rig = new Rig(manual)
    .feed(20, 2)
    .feed(2.25, 0)
    .feed(20 * 60, 0, false);
  assert.deepEqual(rig.switches, [false]);
  assert.equal(rig.lastIncident!.outcome, 'left_off');
  rig.feed(5, 2);
  assert.deepEqual(rig.switches, [false]);
  assert.deepEqual(rig.events, ['death', 'recovered']);
  assert.equal(rig.state.phase, 'STANDBY');
});

test('manual: it dies again soon after being switched on, and is switched off again', () => {
  const rig = new Rig(manual);
  for (let i = 0; i < 5; i++) rig.feed(20, 2).feed(2.25, 0).feed(30, 0, false);
  assert.deepEqual(rig.switches, [false, false, false, false, false]);
  assert.equal(rig.events.filter((e) => e === 'death').length, 5);
});

test('manual: switched on too soon and still dead says so once, and is not cut again', () => {
  const rig = new Rig(manual)
    .feed(20, 2)
    .feed(2.25, 0)
    .feed(2, 0, false)
    .feed(24 * 60, 0);
  assert.deepEqual(rig.switches, [false]);
  assert.deepEqual(rig.events, ['death', 'switched_on_early']);
  // The person switches it off for long enough, and on again.
  rig.feed(6, 0, false).feed(5, 2);
  assert.equal(rig.state.phase, 'STANDBY');
  assert.notEqual(rig.lastIncident!.revivedAt, null);
  assert.deepEqual(rig.switches, [false]);
});

test('manual: switched on too soon but alive is a recovery', () => {
  const rig = new Rig(manual).feed(20, 2).feed(2.25, 0).feed(1, 0, false).feed(5, 86);
  assert.deepEqual(rig.events, ['death', 'recovered']);
});

test('manual: still dead after a full cut is a failure, whatever maxAttempts says', () => {
  const rig = new Rig({ ...manual, maxAttempts: 3 }).feed(2.25, 0).feed(60, 0, false).feed(60, 0);
  assert.deepEqual(rig.switches, [false]);
  assert.deepEqual(rig.events, ['death', 'failed']);
});

test('manual: a gap or restart while the plug is off does not switch it on', () => {
  const rig = new Rig(manual).feed(2.25, 0).feed(10, 0, false);
  rig.at += 8 * 60 * MIN;
  rig.state = resume(JSON.parse(JSON.stringify(rig.state)), false, rig.at).state;
  rig.feed(60, 0, false);
  assert.deepEqual(rig.switches, [false]);
  rig.feed(5, 2);
  assert.equal(rig.state.phase, 'STANDBY');
});

test('manual: "off" is still repeated until the plug obeys', () => {
  assert.deepEqual(new Rig(manual).feed(2.5, 0).switches, [false, false]);
});

test('turning standbyNeverZero on in a dry run switches nothing', () => {
  const rig = died()
    .feed(5.25, 0, false)
    .feed(24 * 60, 2)
    .feed(10, 0);
  rig.cfg = { ...base, standbyNeverZero: true, dryRun: true };
  rig.feed(300, 0);
  assert.deepEqual(rig.switches, [false, true]);
});

test('manual: a death that was waiting is switched off with a message', () => {
  const rig = new Rig({ standbyNeverZero: true })
    .feed(2.25, 0)
    .feed(5.25, 0, false)
    .feed(10, 2)
    .feed(10, 0);
  rig.cfg = { ...base, ...manual };
  rig.feed(2.25, 0);
  assert.equal(rig.lastIncident!.outcome, 'left_off');
  assert.deepEqual(rig.events, ['death', 'recovered', 'death', 'death']);
});

test('manual: a failsafe left over from auto is never acted on by the daemon', () => {
  const rig = recoveredWithTimer(true);
  rig.cfg = { ...base, ...manual };
  rig.feed(60, 0, false);
  assert.deepEqual(rig.switches, [false, true]);
});

test('state saved by an older version: a cut may have been just now', () => {
  const { lastCutAt, ...old } = died().state;
  assert.equal(resume(old, false, 1000).state.lastCutAt, 1000);
  const { lastCutAt: _, ...neverCut } = armed().state;
  assert.equal(resume(neverCut, false, 1000).state.lastCutAt, null);
});
