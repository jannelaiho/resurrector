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
  | 'left_off' // the plug was switched off, and stays off until a person switches it on
  | 'waiting' // dead, and to be revived when enough time has passed since the last cut
  | 'too_soon'; // at 0 W again too soon after a power cut to be sure that it is dead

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
  /** We lost sight of the device before the cut, so its death must be proven again. */
  needsProof: boolean;
  /** "Off" commands sent in this step, and for how long we have watched them do nothing. */
  cuts?: number;
  ignoredMs?: number;
  /** Times we lost sight of the plug and started over. It may have cut the power meanwhile. */
  restarts?: number;
  offSince: number | null;
  onSince: number | null;
  aliveSince: number | null;
}

export interface MachineState {
  phase: Phase;
  since: number;
  lastSampleAt: number | null;
  /** Last settled live state, kept through DEAD_SUSPECT. `since` is null if we did not see it start. */
  alive: { state: AliveState; since: number | null } | null;
  candidate: { state: AliveState; since: number } | null;
  zeroSince: number | null;
  zeroCount: number;
  /** Start of the current unbroken run of standby samples. */
  standbyRunSince: number | null;
  /** A long enough standby run was seen, and it has not dropped to 0 W since. */
  standbyProven: boolean;
  /**
   * Set once the device has gone from a long non-zero standby back to ON. Until
   * then a device that sinks from a warm standby to 0 W could be healthy.
   */
  armedAt: number | null;
  /** The dead threshold that arming was proven against. */
  armedWatts: number;
  unarmedNotified: boolean;
  recovery: Recovery | null;
  /** Open until the device draws power again. */
  incident: Incident | null;
  /** A death seen in a dry run, waiting for a live attempt. */
  retry: Incident | null;
  /**
   * How long the device has been seen drawing power since the last power cut or
   * the last lasting 0 W, or null if it is trusted. Power is not cut again until
   * this reaches `trustAfterMs`. That stops a healthy device with a 0 W standby
   * from being cut over and over, however it got armed.
   */
  probation: number | null;
  /** When "off" was last sent. */
  lastCutAt: number | null;
  /** When the plug's failsafe timer from our last "off" is due, while it may still be running. */
  failsafeAt: number | null;
}

export interface Sample {
  at: number;
  output: boolean;
  watts: number;
  timerRunning?: boolean;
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
  /** Delay of the plug's own switch-on timer after "off", or null if not used. */
  failsafeMs: number | null;
  maxAttempts: number;
  /** How long a device must stay above 0 W after a cut before it may be cut again. */
  trustAfterMs: number;
  /**
   * The owner says that healthy standby is never 0 W. Then 0 W is proof enough by
   * itself, and only the time between cuts is limited. Without it, a device that
   * dies in every standby can't be told apart from one whose standby is 0 W.
   */
  standbyNeverZero: boolean;
  minBetweenCutsMs: number;
  /** After a cut, leave it to a person to switch the plug back on. */
  manualPowerBack: boolean;
  dryRun: boolean;
}

export type NotifyEvent =
  | 'death'
  | 'recovered'
  | 'failed'
  | 'self_recovered'
  | 'interrupted'
  | 'not_armed'
  | 'abandoned'
  | 'cut_failed'
  | 'switched_on_early';

export type Effect =
  | { type: 'switch'; on: boolean }
  | { type: 'incident'; incident: Incident }
  | { type: 'notify'; event: NotifyEvent; incident: Incident | null };

export interface StepResult {
  state: MachineState;
  effects: Effect[];
}

/** After this long without samples, the device may have been through anything. */
const LOST_TRACK_MS = 60 * 60 * 1000;
/** Two readings are too few to call something dead, however far apart they are. */
const MIN_ZERO_SAMPLES = 3;
const GIVE_UP_CUT_MS = 10 * 60 * 1000;
const MIN_CUTS = 3;
const MAX_CUT_RESTARTS = 3;
const FAILSAFE_GRACE_MS = 30_000;

export function initialState(at: number): MachineState {
  return {
    phase: 'UNKNOWN',
    since: at,
    lastSampleAt: null,
    alive: null,
    candidate: null,
    zeroSince: null,
    zeroCount: 0,
    standbyRunSince: null,
    standbyProven: false,
    armedAt: null,
    armedWatts: 0,
    unarmedNotified: false,
    recovery: null,
    incident: null,
    retry: null,
    probation: null,
    lastCutAt: null,
    failsafeAt: null,
  };
}

/**
 * Adapt a state saved by an earlier run to the current mode. A live recovery is
 * continued by a live run, but a dry run must not touch the plug, and a death
 * that was only watched in a dry run deserves a real attempt in a live one.
 */
export function resume(saved: Partial<MachineState>, dryRun: boolean, at: number): StepResult {
  // An older version may have saved fewer fields. Its arming was easier to fool,
  // so it does not count. A cut ordered because of it is not repeated, but if the
  // plug did obey, the power still has to come back.
  const s: MachineState = { ...initialState(at), ...structuredClone(saved) };
  const outdated = saved.probation === undefined;
  if (outdated) {
    disarm(s);
    s.probation = 0;
    if (s.recovery?.step === 'cut') s.recovery = { ...s.recovery, step: 'wait', offSince: at };
  }
  // An older version did not note when it last cut the power. It may have been just now.
  if (saved.lastCutAt === undefined && s.probation !== null) s.lastCutAt = at;
  const effects: Effect[] = [];
  const abandonRecovery = dryRun && s.recovery !== null;
  const retryDryRun = !dryRun && s.incident?.outcome === 'dry_run';
  if (abandonRecovery || retryDryRun) {
    if (abandonRecovery && s.incident) {
      s.incident.outcome = 'interrupted';
      emitIncident(s, effects);
      emitNotify(s, 'abandoned', effects);
    }
    if (retryDryRun) s.retry = s.incident;
    s.recovery = null;
    s.incident = null;
    clearZero(s);
    enter(s, 'UNKNOWN', at);
  }
  if (dryRun) s.failsafeAt = null;
  return { state: s, effects };
}

export function step(prev: MachineState, sample: Sample, cfg: MachineConfig): StepResult {
  const s = structuredClone(prev);
  const effects: Effect[] = [];

  const elapsed = s.lastSampleAt === null ? 0 : sample.at - s.lastSampleAt;
  if (elapsed < 0 || elapsed > cfg.maxGapMs) {
    // We did not see what happened in between, so no "continuously" timer survives.
    s.candidate = null;
    clearZero(s);
    s.standbyRunSince = null;
    s.standbyProven = false;
    if (s.recovery) {
      s.recovery.aliveSince = null;
      if (s.recovery.step === 'cut' && !s.recovery.needsProof) {
        s.recovery.needsProof = true;
        s.recovery.restarts = (s.recovery.restarts ?? 0) + 1;
      }
      if (s.recovery.step === 'verify') s.recovery.onSince = sample.at;
    }
  }
  if (elapsed > LOST_TRACK_MS && s.alive) {
    s.alive = null;
    enter(s, 'UNKNOWN', sample.at);
  }
  s.lastSampleAt = sample.at;
  const watched = elapsed > 0 && elapsed <= cfg.maxGapMs ? elapsed : 0;

  // Only time that we saw counts towards trust, and only with power flowing.
  if (s.probation !== null && sample.output && sample.watts >= cfg.deadBelowWatts) {
    s.probation += watched;
    if (s.probation >= cfg.trustAfterMs) s.probation = null;
  }

  // Proof against a lower threshold says nothing about readings above it.
  if (s.armedAt !== null && s.armedWatts < cfg.deadBelowWatts) disarm(s);

  forgetFailsafe(s, sample);
  if (cfg.manualPowerBack) s.failsafeAt = null;

  if (s.recovery?.step === 'cut' && !s.recovery.needsProof)
    s.recovery.ignoredMs = (s.recovery.ignoredMs ?? 0) + watched;

  if (failsafeMisfired(s, sample)) effects.push({ type: 'switch', on: true });
  else if (s.recovery) stepRecovery(s, s.recovery, sample, cfg, effects);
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

function clearZero(s: MachineState): void {
  s.zeroSince = null;
  s.zeroCount = 0;
}

function disarm(s: MachineState): void {
  s.armedAt = null;
  s.standbyRunSince = null;
  s.standbyProven = false;
  s.unarmedNotified = false;
}

/** Counts this 0 W sample, and says whether there is now enough proof of death. */
function provenDead(s: MachineState, at: number, cfg: MachineConfig): boolean {
  s.zeroSince ??= at;
  s.zeroCount += 1;
  return at - s.zeroSince >= cfg.deadForMs && s.zeroCount >= MIN_ZERO_SAMPLES;
}

/**
 * Shelly does not document whether switching on cancels the failsafe timer. If
 * it does not, the timer turns the plug off again when it is due. `failsafeAt`
 * is kept only for as long as that can still happen, so that switching off by a
 * person, or by a timer of theirs, is respected.
 */
function forgetFailsafe(s: MachineState, { at, output, timerRunning }: Sample): void {
  if (!output || s.failsafeAt === null || s.recovery?.step === 'cut') return;
  if (!timerRunning || at > s.failsafeAt + FAILSAFE_GRACE_MS) s.failsafeAt = null;
}

function failsafeMisfired(s: MachineState, { at, output }: Sample): boolean {
  // PLUG_OFF: it was already off before the timer was due, so that was a person.
  if (output || s.failsafeAt === null || s.phase === 'PLUG_OFF') return false;
  if (s.recovery && s.recovery.step !== 'verify') return false;
  // The plug counts from when it got the command, which is a moment later than we do.
  return at >= s.failsafeAt - 5_000;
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
  clearZero(s);
  s.standbyRunSince = null;
  s.standbyProven = false;
  enter(s, 'PLUG_OFF', at);
}

function stepAlive(
  s: MachineState,
  { at, watts }: Sample,
  cfg: MachineConfig,
  effects: Effect[],
): void {
  const kind = classify(watts, cfg);
  clearZero(s);

  // A dip that did not last: carry on where we were.
  if (s.phase === 'DEAD_SUSPECT') {
    if (s.alive) {
      s.phase = s.alive.state;
      s.since = s.alive.since ?? at;
    } else {
      enter(s, 'UNKNOWN', at);
    }
  }

  if (s.phase === kind) {
    s.candidate = null;
  } else {
    if (s.candidate?.state !== kind) s.candidate = { state: kind, since: at };
    if (at - s.candidate.since >= cfg.settleMs) {
      closeIncident(s, s.candidate.since, effects);
      s.alive = { state: kind, since: s.phase === 'UNKNOWN' ? null : s.candidate.since };
      s.phase = kind;
      s.since = s.candidate.since;
      s.candidate = null;
    }
  }

  if (kind === 'STANDBY') {
    s.standbyRunSince ??= at;
    if (at - s.standbyRunSince >= cfg.armAfterMs) s.standbyProven = true;
  } else {
    s.standbyRunSince = null;
    if (s.phase === 'ON' && s.standbyProven && s.armedAt === null && s.probation === null) {
      s.armedAt = at;
      s.armedWatts = cfg.deadBelowWatts;
    }
  }
}

/** The device draws power again after a death we could not fix, or did not try to. */
function closeIncident(s: MachineState, revivedAt: number, effects: Effect[]): void {
  s.incident ??= s.retry;
  s.retry = null;
  if (!s.incident) return;
  s.incident.revivedAt = revivedAt;
  emitIncident(s, effects);
  s.incident = null;
}

function stepZero(s: MachineState, { at }: Sample, cfg: MachineConfig, effects: Effect[]): void {
  s.candidate = null;
  s.standbyRunSince = null;
  s.standbyProven = false;

  // This death has already been dealt with. Do not start over.
  if (s.incident) {
    enter(s, 'DEAD_CONFIRMED', at);
    if (s.probation !== null) s.probation = 0;
    const { outcome } = s.incident;
    const mayRetry =
      cfg.standbyNeverZero && !cfg.dryRun && (outcome === 'waiting' || outcome === 'too_soon');
    if (mayRetry && provenDead(s, at, cfg) && (cfg.manualPowerBack || cutAllowed(s, at, cfg))) {
      clearZero(s);
      s.incident.outcome = 'recovering';
      startAttempt(s, at, cfg, effects);
      // The last message promised something else.
      if (cfg.manualPowerBack || outcome === 'too_soon') emitNotify(s, 'death', effects);
    }
    return;
  }

  enter(s, 'DEAD_SUSPECT', at);
  if (!provenDead(s, at, cfg)) return;

  // A device whose healthy standby is 0 W looks exactly like a dead one. Until
  // this one has shown a non-zero standby, 0 W proves nothing.
  const trusted = s.probation === null || cfg.standbyNeverZero;
  if (s.probation !== null) s.probation = 0;
  if (s.armedAt === null && !cfg.standbyNeverZero) {
    if (!s.unarmedNotified) {
      s.unarmedNotified = true;
      emitNotify(s, 'not_armed', effects);
    }
    return;
  }

  s.incident = {
    detectedAt: at,
    deadSince: s.zeroSince ?? at,
    stateBefore: s.alive?.state ?? null,
    stateBeforeSince: s.alive?.since ?? null,
    attempts: 0,
    outcome: 'recovering',
    revivedAt: null,
    // The same death, now with a real attempt.
    ...(s.retry && { ...s.retry, outcome: 'recovering' }),
  };
  s.retry = null;
  clearZero(s);
  s.alive = null;

  if (cfg.dryRun || !trusted) {
    s.incident.outcome = cfg.dryRun ? 'dry_run' : 'too_soon';
    if (!cfg.dryRun) disarm(s);
    enter(s, 'DEAD_CONFIRMED', at);
    emitIncident(s, effects);
  } else if (cfg.standbyNeverZero && !cfg.manualPowerBack && !cutAllowed(s, at, cfg)) {
    s.incident.outcome = 'waiting';
    enter(s, 'DEAD_CONFIRMED', at);
    emitIncident(s, effects);
  } else {
    s.probation = 0;
    startAttempt(s, at, cfg, effects);
  }
  emitNotify(s, 'death', effects);
}

function cutAllowed(s: MachineState, at: number, cfg: MachineConfig): boolean {
  // A cut in the future means that the clock was set back.
  if (s.lastCutAt !== null && s.lastCutAt > at) s.lastCutAt = at;
  return s.lastCutAt === null || at - s.lastCutAt >= cfg.minBetweenCutsMs;
}

function startAttempt(s: MachineState, at: number, cfg: MachineConfig, effects: Effect[]): void {
  if (s.incident) {
    s.incident.attempts += 1;
    if (cfg.manualPowerBack) s.incident.outcome = 'left_off';
  }
  s.recovery = { step: 'cut', needsProof: false, offSince: null, onSince: null, aliveSince: null };
  enter(s, 'RECOVERING', at);
  emitIncident(s, effects);
  cut(s, at, cfg, effects);
}

function cut(s: MachineState, at: number, cfg: MachineConfig, effects: Effect[]): void {
  if (s.recovery) s.recovery.cuts = (s.recovery.cuts ?? 0) + 1;
  s.lastCutAt = at;
  s.failsafeAt = cfg.failsafeMs === null ? null : at + cfg.failsafeMs;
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
      } else if (
        (r.restarts ?? 0) > MAX_CUT_RESTARTS ||
        (!r.needsProof && (r.cuts ?? 0) >= MIN_CUTS && (r.ignoredMs ?? 0) >= GIVE_UP_CUT_MS)
      ) {
        // The plug refuses, something else keeps switching it back on, or it keeps
        // vanishing and may have obeyed unseen.
        finish(s, 'failed', 'cut_failed', effects);
        enter(s, 'DEAD_CONFIRMED', at);
      } else if (!r.needsProof || provenDead(s, at, cfg)) {
        r.needsProof = false;
        clearZero(s);
        cut(s, at, cfg, effects);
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
      if (!cfg.manualPowerBack && at - r.offSince >= cfg.offMs)
        effects.push({ type: 'switch', on: true });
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
      if (cfg.manualPowerBack) {
        const early = r.offSince !== null && r.onSince - r.offSince < cfg.offMs;
        finish(s, 'failed', early ? 'switched_on_early' : 'failed', effects);
        enter(s, 'DEAD_CONFIRMED', at);
        return;
      }
      if (s.incident && s.incident.attempts < cfg.maxAttempts) {
        startAttempt(s, at, cfg, effects);
        return;
      }
      finish(s, 'failed', 'failed', effects);
      enter(s, 'DEAD_CONFIRMED', at);
  }
}
