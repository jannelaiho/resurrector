import { setTimeout as sleep } from 'node:timers/promises';
import type { Config } from './config.ts';
import { duration, standbyBeforeDeath } from './report.ts';
import type { Incident, NotifyEvent as DetectorEvent } from './state-machine.ts';

export type NotifyEvent = DetectorEvent | 'unreachable' | 'reachable' | 'not_saving';

export interface Notification {
  event: NotifyEvent;
  device: string;
  at: number;
  incident: Incident | null;
}

const UNTIL_PROVEN = 'Nothing will be switched until it has woken from a long standby above 0 W.';

export function describe(n: Notification, offSeconds: number): string {
  const { device, incident } = n;
  switch (n.event) {
    case 'death': {
      const standby = incident && standbyBeforeDeath(incident);
      const died = `${device} died${standby ? ` after ${duration(standby)} in standby` : ''}.`;
      if (incident?.outcome === 'dry_run') return `${died} Dry run, so the plug was left alone.`;
      if (incident?.outcome === 'rate_limited') return `${died} It has died too often today, so I am leaving it alone.`;
      return `${died} Cutting power for ${duration(offSeconds * 1000)}.`;
    }
    case 'recovered':
      return `${device} is alive again.`;
    case 'failed':
      return `${device} is still dead after ${incident?.attempts ?? 0} power-cycle(s). It needs a person.`;
    case 'self_recovered':
      return `${device} came back by itself before the power was cut.`;
    case 'interrupted':
      return `The plug for ${device} was switched off during recovery. Leaving it off.`;
    case 'not_armed':
      return (
        `${device} draws 0 W. That may be its normal standby, because it has not proven otherwise yet. ` +
        UNTIL_PROVEN
      );
    case 'relapsed':
      return `${device} is back at 0 W soon after being revived, so that may be its normal standby. ${UNTIL_PROVEN}`;
    case 'false_alarm':
      return `${device} woke up, but not because of the plug. Unless you unplugged it, it may not have been dead. ${UNTIL_PROVEN}`;
    case 'abandoned':
      return `A recovery of ${device} was under way, but this is a dry run. The plug may be off; switch it on yourself.`;
    case 'unreachable':
      return `The plug for ${device} is not answering, so nobody is watching it.`;
    case 'reachable':
      return `The plug for ${device} is answering again.`;
    case 'not_saving':
      return `Cannot write the database, so no power will be cut for ${device} until that is fixed.`;
  }
}

export function buildRequest(
  target: NonNullable<Config['notify']>,
  n: Notification,
  text: string,
): { headers: Record<string, string>; body: string } {
  if (target.format === 'text') return { headers: { 'content-type': 'text/plain; charset=utf-8' }, body: text };
  const { incident } = n;
  const payload =
    target.format === 'discord'
      ? { content: text }
      : {
          event: n.event,
          device: n.device,
          time: new Date(n.at).toISOString(),
          text,
          incident: incident && {
            detectedAt: new Date(incident.detectedAt).toISOString(),
            deadSince: new Date(incident.deadSince).toISOString(),
            stateBefore: incident.stateBefore,
            standbySeconds: Math.round((standbyBeforeDeath(incident) ?? 0) / 1000) || null,
            attempts: incident.attempts,
            outcome: incident.outcome,
          },
        };
  return { headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) };
}

/** Rejects after the last attempt. The caller must not let that stop a recovery. */
export async function send(
  target: NonNullable<Config['notify']>,
  n: Notification,
  text: string,
  retryDelaysMs: number[] = [5_000, 30_000],
): Promise<void> {
  const request = buildRequest(target, n, text);
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetch(target.url, { method: 'POST', ...request, signal: AbortSignal.timeout(10_000) });
      await res.body?.cancel();
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return;
    } catch (err) {
      const delay = retryDelaysMs[attempt];
      if (delay === undefined) throw err;
      await sleep(delay);
    }
  }
}
