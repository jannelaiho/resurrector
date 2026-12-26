import { setTimeout as sleep } from 'node:timers/promises';
import type { Config } from './config.ts';
import { duration, standbyBeforeDeath } from './report.ts';
import type { Incident, NotifyEvent as DetectorEvent } from './state-machine.ts';

export type NotifyEvent = DetectorEvent | 'unreachable' | 'reachable' | 'not_saving' | 'test';

export interface Notification {
  event: NotifyEvent;
  device: string;
  at: number;
  incident: Incident | null;
  /** How long the plug could not be read. Only for `unreachable` and `reachable`. */
  awayMs?: number | undefined;
}

const UNTIL_PROVEN =
  'Nothing will be switched until it has proven that its standby is normally above 0 W.';

export function describe(n: Notification, offSeconds: number): string {
  const { device, incident } = n;
  switch (n.event) {
    case 'death': {
      const standby = incident && standbyBeforeDeath(incident);
      const died = `${device} died${standby ? ` after ${duration(standby)} in standby` : ''}.`;
      if (incident?.outcome === 'dry_run') return `${died} Dry run, so the plug was left alone.`;
      if (incident?.outcome === 'left_off') {
        return (
          `${died} Switching the plug off, and it stays off. Switch the plug on when you want to use ${device}, ` +
          `after ${duration(offSeconds * 1000)} at the earliest.`
        );
      }
      if (incident?.outcome === 'waiting') {
        return `${died} The last power cut was only a short while ago, so the next one has to wait.`;
      }
      if (incident?.outcome === 'too_soon') {
        return (
          `${device} is at 0 W again, too soon after a recovery to be sure that it is dead. If it is healthy, that is its normal standby. ` +
          `If it is dead, it needs a person. ${UNTIL_PROVEN}`
        );
      }
      return `${died} Cutting power for ${duration(offSeconds * 1000)}.`;
    }
    case 'recovered':
      return `${device} is alive again.`;
    case 'failed':
      return `${device} is still dead after ${incident?.attempts ?? 0} power-cycle(s). It needs a person.`;
    case 'switched_on_early':
      return (
        `${device} is still dead. Its plug was seen off for less than ${duration(offSeconds * 1000)}, ` +
        `so it may have been switched on too soon. ` +
        `Switch the plug off, wait ${duration(offSeconds * 1000)}, and switch it on again.`
      );
    case 'cut_failed':
      return `Could not confirm that the power to ${device} was cut: the plug refuses, is switched back on, or keeps losing contact. ${device} is still dead and needs a person.`;
    case 'self_recovered':
      return `${device} is alive again. It came back before the plug was seen off.`;
    case 'interrupted':
      return `The plug for ${device} was switched off during recovery. Leaving it off.`;
    case 'not_armed':
      return `${device} draws 0 W. That may be its normal standby. ` + UNTIL_PROVEN;
    case 'abandoned':
      return `A recovery of ${device} was under way, but this is a dry run. The plug may be off; switch it on yourself.`;
    case 'unreachable':
      return `The plug for ${device} has given no reading for ${duration(n.awayMs ?? 0)}, so nobody is watching it.`;
    case 'reachable':
      return `The plug for ${device} is answering again after ${duration(n.awayMs ?? 0)}.`;
    case 'test':
      return `Test message from TV Resurrector for ${device}. Nothing has happened to it.`;
    case 'not_saving':
      return `Cannot write the database, so no power will be cut for ${device} until that is fixed.`;
  }
}

export function buildRequest(
  target: NonNullable<Config['notify']>,
  n: Notification,
  text: string,
): { headers: Record<string, string>; body: string } {
  if (target.format === 'text')
    return { headers: { 'content-type': 'text/plain; charset=utf-8' }, body: text };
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

/** Why `send` failed. Leaves out the host name that Node puts in the cause, as the address is secret. */
export function failureReason(err: unknown): string {
  const { message, cause } = err as Error & { cause?: { code?: unknown } };
  return typeof cause?.code === 'string' ? `${message} (${cause.code})` : message;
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
      const res = await fetch(target.url, {
        method: 'POST',
        ...request,
        // After a 301, 302 or 303, fetch sends a GET without the message, and that looks fine.
        // 307 and 308 would work, but one rule for all is easier to explain.
        redirect: 'manual',
        signal: AbortSignal.timeout(10_000),
      });
      await res.body?.cancel();
      if (res.status >= 300 && res.status < 400)
        throw new Error(
          `HTTP ${res.status}, a redirect: set notify.url to the address it leads to`,
        );
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return;
    } catch (err) {
      const delay = retryDelaysMs[attempt];
      if (delay === undefined) throw err;
      await sleep(delay);
    }
  }
}
