import { parseConfig } from '../src/config.ts';
import { Daemon } from '../src/daemon.ts';
import { Store } from '../src/log.ts';
import { formatLog, localTime } from '../src/report.ts';
import { ShellyPlug } from '../src/shelly.ts';
import { FakePlug } from '../test/fake-plug.ts';

// The real daemon against a simulated plug on a fast clock: a TV dies in standby and is revived.
// `npm run demo -- --dry-run` shows the same death without switching. No hardware is touched.
const fake = new FakePlug();
const config = parseConfig(`plug: { host: "${await fake.listen()}" }\ndevice: Simulated TV\n`, '/');
const store = new Store(':memory:', config.device);
const daemon = new Daemon({
  plug: new ShellyPlug(config.plug),
  store,
  config,
  dryRun: process.argv.includes('--dry-run'),
  now: () => fake.now,
  print: (line) => console.log(`${localTime(fake.now)}  ${line}`),
  notify: async (n) => console.log(`${localTime(fake.now)}  [notification] ${n.event}`),
});

async function run(minutes: number): Promise<void> {
  for (let i = 0; i < minutes * 4; i++) {
    await daemon.tick();
    fake.advance(15_000);
  }
}

// It acts only once the TV has proven that its healthy standby draws power.
await run(60);
fake.aliveWatts = 86;
await run(60);
fake.aliveWatts = 2;
await run(60);
console.log(`${localTime(fake.now)}  [simulation] the TV dies`);
fake.dead = true;
await run(15);
console.log(`\n${formatLog(store.incidents(), fake.now, 20)}`);
console.log(`\nSwitch commands sent: ${fake.switchCalls.length}. TV alive: ${!fake.dead}`);
store.close();
await fake.close();
