/** Writes the synthetic traces. Run: node test/traces/generate.ts */
import { writeFileSync } from 'node:fs';

const POLL = 15;
let seed = 1;
const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;

type Segment = [minutes: number, watts: number, jitter: number];

function write(name: string, segments: Segment[]): void {
  const rows = ['# SYNTHETIC: made by generate.ts, not measured', 'seconds,output,watts'];
  let t = 0;
  for (const [minutes, watts, jitter] of segments) {
    for (let i = 0; i < (minutes * 60) / POLL; i++, t += POLL) {
      rows.push(`${t},1,${Math.max(0, watts + (random() - 0.5) * 2 * jitter).toFixed(1)}`);
    }
  }
  writeFileSync(new URL(`${name}.csv`, import.meta.url), rows.join('\n') + '\n');
}

write('synthetic-standby-death', [
  [40, 2, 0.3],
  [60, 86, 15],
  [120, 2, 0.3],
  [30, 0, 0],
]);
write('synthetic-normal-evening', [
  [40, 2, 0.3],
  [10, 86, 15],
  [40, 2, 0.3],
  [30, 86, 15],
  [0.5, 30, 5], // input switch, dark screen
  [30, 86, 15],
  [8, 9, 3], // panel maintenance after switch-off
  [30, 2, 0.3],
  [1, 0, 0], // short dip
  [20, 2, 0.3],
  [0.5, 25, 3], // short wake-up
  [20, 2, 0.3],
  [5, 28, 3], // update
  [30, 2, 0.3],
]);
// Panel maintenance long enough to pass for standby, three evenings in a row.
const zeroStandbyEvening: Segment[] = [
  [60, 86, 15],
  [35, 9, 3],
  [120, 0, 0],
];
write('synthetic-zero-standby', [
  ...zeroStandbyEvening,
  ...zeroStandbyEvening,
  ...zeroStandbyEvening,
]);
