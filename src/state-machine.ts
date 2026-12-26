/**
 * The detector. Pure: a state and a power sample go in, a new state and a list
 * of effects come out. No clock, no network, no disk.
 *
 * Commands are level-triggered. If the plug misses "switch off" or "switch
 * on", the next sample shows it and the command is emitted again.
 */

export type Phase =
  | 'UNKNOWN' // just started, nothing settled yet
  | 'PLUG_OFF' // someone else switched the plug off; not our business
  | 'ON'
  | 'STANDBY'
  | 'DEAD_SUSPECT'
  | 'RECOVERING'
  | 'DEAD_CONFIRMED'; // dead, and we will not (or no longer) switch the plug

export type AliveState = 'ON' | 'STANDBY';

export type Outcome =
  | 'recovering'
  | 'recovered'
  | 'failed' // still dead after every attempt
  | 'self_recovered' // came back before we managed to cut the power
  | 'interrupted' // the plug was switched off while we were checking the result
  | 'dry_run'
  | 'rate_limited';

/** All times are epoch milliseconds. */
export interface Incident {
  detectedAt: number;
  /** First sample at ~0 W. */
  deadSince: number;
  stateBefore: AliveState | null;
  stateBeforeSince: number | null;
  attempts: number;
  outcome: Outcome;
  /** When the device drew power again, whoever brought it back. */
  revivedAt: number | null;
}

export interface Recovery {
  step: 'cut' | 'wait' | 'verify';
  offSince: number | null;
  onSince: number | null;
  aliveSince: number | null;
}

export interface MachineState {
  phase: Phase;
  since: number;
  lastSampleAt: number | null;
  /** Last settled live state, kept through DEAD_SUSPECT. */
  alive: { state: AliveState; since: number } | null;
  candidate: { state: AliveState; since: number } | null;
  zeroSince: number | null;
  /** Start of the current unbroken run of standby samples. */
  standbyRunSince: number | null;
  /** Set once the device has proven that its healthy standby is above 0 W. */
  armedAt: number | null;
  unarmedNotified: boolean;
  recovery: Recovery | null;
  /** Open until the device draws power again. */
  incident: Incident | null;
  /** Start times of recent recoveries, for the daily limit. */
  recoveries: number[];
}

export interface Sample {
  at: number;
  output: boolean;
  watts: number;
}

export interface MachineConfig {
  deadBelowWatts: number;
  onAboveWatts: number;
  deadForMs: number;
  offMs: number;
  verifyMs: number;
  settleMs: number;
  armAfterMs: number;
  /** A longer hole than this between samples breaks "continuously". */
  maxGapMs: number;
  maxAttempts: number;
  maxPerDay: number;
  dryRun: boolean;
}

export type NotifyEvent = 'death' | 'recovered' | 'failed' | 'self_recovered' | 'interrupted' | 'not_armed';

export type Effect =
  | { type: 'switch'; on: boolean }
  | { type: 'incident'; incident: Incident }
  | { type: 'notify'; event: NotifyEvent; incident: Incident | null };

export interface StepResult {
  state: MachineState;
  effects: Effect[];
}

const DAY_MS = 24 * 60 * 60 * 1000;

export function initialState(at: number): MachineState {
  return {
    phase: 'UNKNOWN',
    since: at,
    lastSampleAt: null,
    alive: null,
    candidate: null,
    zeroSince: null,
    standbyRunSince: null,
    armedAt: null,
    unarmedNotified: false,
    recovery: null,
    incident: null,
    recoveries: [],
  };
}

/**
 * Adapt a state saved by an earlier run to the current mode. A live recovery is
 * continued by a live run, but a dry run must not touch the plug, and a death
 * that was only watched in a dry run deserves a real attempt in a live one.
 */
export function resume(saved: MachineState, dryRun: boolean, at: number): StepResult {
  const s = structuredClone(saved);
  const effects: Effect[] = [];
  const abandonRecovery = dryRun && s.recovery !== null;
  const retryDryRun = !dryRun && s.incident?.outcome === 'dry_run';
  if (abandonRecovery || retryDryRun) {
    if (abandonRecovery && s.incident) {
      s.incident.outcome = 'interrupted';
      effects.push({ type: 'incident', incident: { ...s.incident } });
    }
    s.recovery = null;
    s.incident = null;
    s.zeroSince = null;
    enter(s, 'UNKNOWN', at);
  }
  return { state: s, effects };
}

export function step(prev: MachineState, sample: Sample, cfg: MachineConfig): StepResult {
  const s = structuredClone(prev);
  const effects: Effect[] = [];

  const elapsed = s.lastSampleAt === null ? 0 : sample.at - s.lastSampleAt;
  if (elapsed < 0 || elapsed > cfg.maxGapMs) {
    // We did not see what happened in between, so no "continuously" timer survives.
    s.candidate = null;
    s.zeroSince = null;
    s.standbyRunSince = null;
    if (s.recovery) s.recovery.aliveSince = null;
  }
  s.lastSampleAt = sample.at;

  if (s.recovery) stepRecovery(s, s.recovery, sample, cfg, effects);
  else if (!sample.output) stepPlugOff(s, sample);
  else if (sample.watts >= cfg.deadBelowWatts) stepAlive(s, sample, cfg, effects);
  else stepZero(s, sample, cfg, effects);

  return { state: s, effects };
}

function enter(s: MachineState, phase: Phase, at: number): void {
  if (s.phase === phase) return;
  s.phase = phase;
  s.since = at;
}

function emitIncident(s: MachineState, effects: Effect[]): void {
  if (s.incident) effects.push({ type: 'incident', incident: { ...s.incident } });
}

function emitNotify(s: MachineState, event: NotifyEvent, effects: Effect[]): void {
  effects.push({ type: 'notify', event, incident: s.incident && { ...s.incident } });
}

function classify(watts: number, cfg: MachineConfig): AliveState {
  return watts >= cfg.onAboveWatts ? 'ON' : 'STANDBY';
}

function stepPlugOff(s: MachineState, { at }: Sample): void {
  s.alive = null;
  s.candidate = null;
  s.zeroSince = null;
  s.standbyRunSince = null;
  enter(s, 'PLUG_OFF', at);
}

function stepAlive(s: MachineState, { at, watts }: Sample, cfg: MachineConfig, effects: Effect[]): void {
  const kind = classify(watts, cfg);
  s.zeroSince = null;

  // A dip that did not last: carry on where we were.
  if (s.phase === 'DEAD_SUSPECT') {
    if (s.alive) {
      s.phase = s.alive.state;
      s.since = s.alive.since;
    } else {
      enter(s, 'UNKNOWN', at);
    }
  }

  if (s.phase === kind) {
    s.candidate = null;
  } else {
    if (s.candidate?.state !== kind) s.candidate = { state: kind, since: at };
    if (at - s.candidate.since >= cfg.settleMs) {
      if (s.incident) {
        s.incident.revivedAt = s.candidate.since;
        emitIncident(s, effects);
        s.incident = null;
      }
      s.alive = s.candidate;
      s.phase = kind;
      s.since = s.candidate.since;
      s.candidate = null;
    }
  }

  if (kind === 'STANDBY') {
    s.standbyRunSince ??= at;
    if (s.armedAt === null && at - s.standbyRunSince >= cfg.armAfterMs) s.armedAt = at;
  } else {
    s.standbyRunSince = null;
  }
}

function stepZero(s: MachineState, { at }: Sample, cfg: MachineConfig, effects: Effect[]): void {
  s.candidate = null;
  s.standbyRunSince = null;

  // This death has already been dealt with. Do not start over.
  if (s.incident) {
    enter(s, 'DEAD_CONFIRMED', at);
    return;
  }

  s.zeroSince ??= at;
  enter(s, 'DEAD_SUSPECT', at);
  if (at - s.zeroSince < cfg.deadForMs) return;

  // A device whose healthy standby is 0 W looks exactly like a dead one. Until
  // this one has shown a non-zero standby, 0 W proves nothing.
  if (s.armedAt === null) {
    if (!s.unarmedNotified) {
      s.unarmedNotified = true;
      emitNotify(s, 'not_armed', effects);
    }
    return;
  }

  s.recoveries = s.recoveries.filter((t) => at - t < DAY_MS);
  s.incident = {
    detectedAt: at,
    deadSince: s.zeroSince,
    stateBefore: s.alive?.state ?? null,
    stateBeforeSince: s.alive?.since ?? null,
    attempts: 0,
    outcome: 'recovering',
    revivedAt: null,
  };
  s.zeroSince = null;
  s.alive = null;

  if (cfg.dryRun || s.recoveries.length >= cfg.maxPerDay) {
    s.incident.outcome = cfg.dryRun ? 'dry_run' : 'rate_limited';
    enter(s, 'DEAD_CONFIRMED', at);
    emitIncident(s, effects);
  } else {
    s.recoveries.push(at);
    startAttempt(s, at, effects);
  }
  emitNotify(s, 'death', effects);
}

function startAttempt(s: MachineState, at: number, effects: Effect[]): void {
  if (s.incident) s.incident.attempts += 1;
  s.recovery = { step: 'cut', offSince: null, onSince: null, aliveSince: null };
  enter(s, 'RECOVERING', at);
  emitIncident(s, effects);
  effects.push({ type: 'switch', on: false });
}

function finish(s: MachineState, outcome: Outcome, event: NotifyEvent, effects: Effect[]): void {
  s.recovery = null;
  if (s.incident) s.incident.outcome = outcome;
  emitIncident(s, effects);
  emitNotify(s, event, effects);
}

function stepRecovery(
  s: MachineState,
  r: Recovery,
  sample: Sample,
  cfg: MachineConfig,
  effects: Effect[],
): void {
  const { at, output, watts } = sample;
  const alive = output && watts >= cfg.deadBelowWatts;

  switch (r.step) {
    case 'cut':
      if (!output) {
        r.step = 'wait';
        r.offSince = at;
      } else if (alive) {
        if (s.incident) s.incident.revivedAt = at;
        finish(s, 'self_recovered', 'self_recovered', effects);
        s.incident = null;
        enter(s, 'UNKNOWN', at);
        stepAlive(s, sample, cfg, effects);
      } else {
        effects.push({ type: 'switch', on: false });
      }
      return;

    case 'wait':
      if (output) {
        // Our own command, the plug's failsafe timer, or a person. Same next step.
        r.step = 'verify';
        r.onSince = at;
        if (alive) r.aliveSince = at;
        return;
      }
      // Guard against the clock having been set back.
      if (r.offSince === null || r.offSince > at) r.offSince = at;
      if (at - r.offSince >= cfg.offMs) effects.push({ type: 'switch', on: true });
      return;

    case 'verify':
      if (!output) {
        finish(s, 'interrupted', 'interrupted', effects);
        stepPlugOff(s, sample);
        return;
      }
      if (alive) {
        r.aliveSince ??= at;
        if (at - r.aliveSince < cfg.settleMs) return;
        const kind = classify(watts, cfg);
        if (s.incident) s.incident.revivedAt = r.aliveSince;
        s.alive = { state: kind, since: r.aliveSince };
        s.standbyRunSince = null;
        finish(s, 'recovered', 'recovered', effects);
        s.incident = null;
        enter(s, kind, r.aliveSince);
        return;
      }
      r.aliveSince = null;
      if (r.onSince === null || r.onSince > at) r.onSince = at;
      if (at - r.onSince < cfg.verifyMs) return;
      if (s.incident && s.incident.attempts < cfg.maxAttempts) {
        startAttempt(s, at, effects);
        return;
      }
      finish(s, 'failed', 'failed', effects);
      enter(s, 'DEAD_CONFIRMED', at);
  }
}
