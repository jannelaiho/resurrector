import type { Incident, Sample } from './state-machine.ts';
import type { StoredIncident } from './log.ts';

const DAY_MS = 24 * 60 * 60 * 1000;

export function duration(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ${m % 60}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

/** Local time, "2026-12-26 21:04". */
export function localTime(at: number): string {
  const d = new Date(at);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function standbyBeforeDeath(i: Incident): number | null {
  return i.stateBefore === 'STANDBY' && i.stateBeforeSince !== null
    ? i.deadSince - i.stateBeforeSince
    : null;
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const v = values.toSorted((a, b) => a - b);
  const mid = Math.floor(v.length / 2);
  return v.length % 2 ? v[mid]! : (v[mid - 1]! + v[mid]!) / 2;
}

export function formatLog(incidents: StoredIncident[], now: number, limit: number): string {
  if (incidents.length === 0) return 'No deaths recorded.';

  const rows = [
    ['ID', 'DIED', 'BEFORE', 'IN STANDBY', 'OUTCOME', 'TRIES', 'DEAD FOR'],
    ...incidents.slice(0, limit).map((i) => {
      const standby = standbyBeforeDeath(i);
      return [
        String(i.id),
        localTime(i.deadSince),
        i.stateBefore?.toLowerCase() ?? '?',
        standby === null ? '-' : duration(standby),
        i.outcome.replace('_', ' '),
        String(i.attempts),
        i.revivedAt === null ? '-' : duration(i.revivedAt - i.deadSince),
      ];
    }),
  ];
  const widths = rows[0]!.map((_, c) => Math.max(...rows.map((r) => r[c]!.length)));
  const table = rows.map((r) =>
    r
      .map((cell, c) => cell.padEnd(widths[c]!))
      .join('  ')
      .trimEnd(),
  );

  const recent = incidents.filter((i) => now - i.deadSince < 30 * DAY_MS);
  const earlier = incidents.filter(
    (i) => now - i.deadSince >= 30 * DAY_MS && now - i.deadSince < 60 * DAY_MS,
  );
  const standby = (list: StoredIncident[]) => {
    const m = median(list.map(standbyBeforeDeath).filter((v) => v !== null));
    return m === null ? '' : `, median ${duration(m)} in standby first`;
  };
  const deaths = (n: number) => `${n} ${n === 1 ? 'death' : 'deaths'}`;
  return [
    ...table,
    '',
    `Last 30 days:    ${deaths(recent.length)}${standby(recent)}`,
    `30 days before:  ${deaths(earlier.length)}${standby(earlier)}`,
  ].join('\n');
}

export function formatTrace(samples: Sample[]): string {
  const start = samples[0]?.at ?? 0;
  return [
    'seconds,output,watts',
    ...samples.map((s) => `${Math.round((s.at - start) / 1000)},${s.output ? 1 : 0},${s.watts}`),
  ].join('\n');
}
