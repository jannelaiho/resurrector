import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test, type TestContext } from 'node:test';
import { parseConfig } from '../src/config.ts';
import { Daemon } from '../src/daemon.ts';
import { Store } from '../src/log.ts';
import { buildRequest, send, type Notification } from '../src/notify.ts';
import { formatLog } from '../src/report.ts';
import { ShellyPlug } from '../src/shelly.ts';
import { FakePlug } from './fake-plug.ts';

const MIN = 60_000;

async function setup(t: TestContext, yaml = '') {
  const fake = new FakePlug();
  const host = await fake.listen();
  t.after(() => fake.close());
  const config = parseConfig(`plug: { host: "${host}" }\ndevice: TV\n${yaml}`, '/');
  const store = new Store(':memory:', 'TV');
  const events: string[] = [];
  const texts: string[] = [];
  const clock = { setForwardBy: 0 };
  const start = (dryRun = false) =>
    new Daemon({
      plug: new ShellyPlug(config.plug),
      store,
      config,
      dryRun,
      now: () => fake.now + clock.setForwardBy,
      uptime: () => fake.now,
      print: () => {},
      notify: async (n, text) => {
        events.push(n.event);
        texts.push(text);
      },
    });
  const run = async (daemon: Daemon, minutes: number) => {
    for (let i = 0; i < minutes * 4; i++) {
      await daemon.tick();
      fake.advance(15_000);
    }
  };
  /** A standby, some viewing, and an hour of standby: armed and idle. */
  const evening = async (daemon: Daemon) => {
    await run(daemon, 40);
    fake.aliveWatts = 86;
    await run(daemon, 5);
    fake.aliveWatts = 2;
    await run(daemon, 60);
  };
  return { fake, store, clock, events, texts, start, run, evening, config };
}

test('end to end: TV dies in standby and is brought back', async (t) => {
  const { fake, store, events, start, run, evening } = await setup(t);
  const daemon = start();
  await evening(daemon);
  fake.dead = true;
  await run(daemon, 15);

  assert.equal(fake.dead, false);
  assert.equal(fake.output, true);
  assert.deepEqual(events, ['death', 'recovered']);
  assert.equal(fake.switchCalls.length, 2);
  const [off, on] = fake.switchCalls;
  assert.deepEqual([off!.on, on!.on], [false, true]);
  assert.equal(off!.toggle_after, 600);
  assert.ok(on!.at - off!.at >= 5 * MIN);

  const [incident] = store.incidents();
  assert.equal(incident!.outcome, 'recovered');
  assert.equal(incident!.deadSince - incident!.stateBeforeSince!, 60 * MIN);
  assert.match(formatLog(store.incidents(), fake.now, 20), /standby +1h 0m +recovered +1/);
  assert.ok(store.samples(incident!.deadSince, incident!.detectedAt).length >= 8);
});

test('dry run: logs the death and never switches', async (t) => {
  const { fake, store, events, start, run, evening } = await setup(t);
  const daemon = start(true);
  await evening(daemon);
  fake.dead = true;
  await run(daemon, 60);
  assert.deepEqual(fake.switchCalls, []);
  assert.deepEqual(events, ['death']);
  assert.equal(store.incidents()[0]!.outcome, 'dry_run');
});

test('a restart while the plug is off finishes the recovery', async (t) => {
  const { fake, store, start, run, evening } = await setup(t, 'recovery: { failsafe: false }');
  const first = start();
  await evening(first);
  fake.dead = true;
  await run(first, 4);
  assert.equal(fake.output, false);
  assert.equal(fake.switchCalls[0]!.toggle_after, undefined);
  fake.advance(60 * MIN);
  await run(start(), 5);
  assert.equal(fake.output, true);
  assert.equal(store.incidents().length, 1);
  assert.equal(store.incidents()[0]!.outcome, 'recovered');
});

test('failsafe: the plug comes back on even if the daemon never does', async (t) => {
  const { fake, start, run, evening } = await setup(t);
  const daemon = start();
  await evening(daemon);
  fake.dead = true;
  await run(daemon, 4);
  assert.equal(fake.output, false);
  fake.advance(30 * MIN);
  assert.equal(fake.output, true);
});

test('an unreachable plug and refused commands are retried', async (t) => {
  const { fake, store, start, run, evening } = await setup(t);
  const daemon = start();
  await evening(daemon);
  fake.broken = true;
  await run(daemon, 10);
  fake.broken = false;
  fake.dead = true;
  fake.refuseSwitch = true;
  await run(daemon, 5);
  assert.equal(fake.output, true);
  fake.refuseSwitch = false;
  await run(daemon, 10);
  assert.equal(store.incidents()[0]!.outcome, 'recovered');
});

test('a dry run started during a live recovery never switches, and says so', async (t) => {
  const { fake, store, events, start, run, evening } = await setup(
    t,
    'recovery: { failsafe: false }',
  );
  const live = start();
  await evening(live);
  fake.dead = true;
  await run(live, 4);
  assert.equal(fake.switchCalls.length, 1);
  await run(start(true), 60);
  assert.equal(fake.switchCalls.length, 1);
  assert.deepEqual(events, ['death', 'abandoned']);
  assert.equal(store.incidents()[0]!.outcome, 'interrupted');
});

test('a plug that keeps its failsafe timer does not leave the TV off', async (t) => {
  const { fake, events, start, run, evening } = await setup(t);
  const daemon = start();
  await evening(daemon);
  fake.dead = true;
  fake.keepsTimer = true;
  await run(daemon, 30);
  assert.equal(fake.output, true);
  assert.deepEqual(events, ['death', 'recovered']);
  assert.deepEqual(
    fake.switchCalls.map((c) => c.on),
    [false, true, true],
  );
});

test('an unreachable plug is reported once, and again when it is back', async (t) => {
  const { fake, events, start, run } = await setup(t);
  const daemon = start();
  await run(daemon, 5);
  fake.broken = true;
  await run(daemon, 60);
  assert.deepEqual(events, ['unreachable']);
  fake.broken = false;
  await run(daemon, 5);
  assert.deepEqual(events, ['unreachable', 'reachable']);
});

test('an unreachable plug is reported after 30 minutes, with how long it was away', async (t) => {
  const { fake, events, texts, start, run, evening } = await setup(t);
  const daemon = start();
  await evening(daemon);
  fake.broken = true;
  await run(daemon, 30);
  assert.deepEqual(events, []);
  await run(daemon, 1);
  assert.deepEqual(events, ['unreachable']);
  assert.match(texts[0]!, /no reading for 30m/);
  await run(daemon, 59);
  fake.broken = false;
  await run(daemon, 30);
  assert.deepEqual(events, ['unreachable', 'reachable']);
  assert.match(texts[1]!, /answering again after 1h 30m/);
  assert.equal(fake.switchAttempts, 0);
});

test('short gaps send nothing, and are not added together', async (t) => {
  const { fake, events, start, run, evening } = await setup(t);
  const daemon = start();
  await evening(daemon);
  for (let i = 0; i < 3; i++) {
    fake.broken = true;
    await run(daemon, 29);
    fake.broken = false;
    await run(daemon, 1);
  }
  assert.deepEqual(events, []);
  assert.equal(fake.switchAttempts, 0);
});

test('a TV that dies while the plug is away is cut only after new proof', async (t) => {
  const { fake, events, start, run, evening } = await setup(t);
  const daemon = start();
  await evening(daemon);
  fake.broken = true;
  fake.dead = true;
  await run(daemon, 60);
  fake.broken = false;
  await run(daemon, 1);
  assert.deepEqual(events, ['unreachable', 'reachable']);
  assert.equal(fake.switchAttempts, 0);
  await run(daemon, 15);
  assert.deepEqual(events, ['unreachable', 'reachable', 'death', 'recovered']);
});

test('setting the clock does not change how long the plug was away', async (t) => {
  const { fake, clock, events, texts, start, run } = await setup(t);
  const daemon = start();
  await run(daemon, 5);
  fake.broken = true;
  await run(daemon, 1);
  clock.setForwardBy = 180 * MIN;
  await run(daemon, 1);
  fake.broken = false;
  await run(daemon, 1);
  assert.deepEqual(events, []);
  fake.broken = true;
  await run(daemon, 40);
  clock.setForwardBy = 0;
  fake.broken = false;
  await run(daemon, 1);
  assert.deepEqual(events, ['unreachable', 'reachable']);
  assert.match(texts[1]!, /again after 40m/);
});

test('a database that cannot be written: no power is cut', async (t) => {
  const { fake, store, events, start, run, evening } = await setup(t);
  const daemon = start();
  await evening(daemon);
  const save = store.save.bind(store);
  store.save = () => {
    throw new Error('disk full');
  };
  fake.dead = true;
  await run(daemon, 30);
  assert.deepEqual(fake.switchCalls, []);
  assert.deepEqual(events, ['not_saving']);
  store.save = save;
  await run(daemon, 15);
  assert.equal(store.incidents()[0]!.outcome, 'recovered');
});

test('a database that fails during the cut: the power still comes back', async (t) => {
  const { fake, store, start, run, evening } = await setup(t, 'recovery: { failsafe: false }');
  const daemon = start();
  await evening(daemon);
  fake.dead = true;
  await run(daemon, 4);
  assert.equal(fake.output, false);
  const save = store.save.bind(store);
  store.save = () => {
    throw new Error('disk full');
  };
  await run(daemon, 10);
  assert.equal(fake.output, true);
  store.save = save;
  await run(daemon, 1);
  assert.equal(store.incidents()[0]!.outcome, 'recovered');
});

test('an "off" that was refused before the database failed is tried again afterwards', async (t) => {
  const { fake, store, start, run, evening } = await setup(t);
  const daemon = start();
  await evening(daemon);
  fake.dead = true;
  fake.refuseSwitch = true;
  await run(daemon, 3);
  fake.refuseSwitch = false;
  const save = store.save.bind(store);
  store.save = () => {
    throw new Error('disk full');
  };
  await run(daemon, 20);
  assert.deepEqual(fake.switchCalls, []);
  store.save = save;
  await run(daemon, 15);
  assert.equal(store.incidents()[0]!.outcome, 'recovered');
});

test('manual power-back: the plug itself does not switch on, and a person can', async (t) => {
  const { fake, store, events, start, run } = await setup(
    t,
    'thresholds: { standbyNeverZero: true }\nrecovery: { powerBack: manual }',
  );
  const daemon = start();
  await run(daemon, 20);
  fake.dead = true;
  await run(daemon, 60);
  assert.equal(fake.output, false);
  assert.deepEqual(
    fake.switchCalls.map((c) => [c.on, c.toggle_after]),
    [[false, undefined]],
  );
  assert.equal(store.incidents()[0]!.outcome, 'left_off');
  await run(start(), 10);
  assert.equal(fake.output, false);
  fake.set(true);
  await run(start(), 5);
  assert.equal(fake.switchCalls.length, 1);
  assert.deepEqual(events, ['death', 'recovered']);
  assert.equal(store.incidents()[0]!.outcome, 'recovered');
});

test('digest authentication', async (t) => {
  const fake = new FakePlug();
  fake.password = 'secret';
  const host = await fake.listen();
  t.after(() => fake.close());
  const plug = (password: string | null) => new ShellyPlug({ host, switchId: 0, password });
  assert.equal((await plug('secret').getStatus()).watts, 2);
  await assert.rejects(plug('wrong').getStatus(), /rejected the password/);
  await assert.rejects(plug(null).getStatus(), /password protected/);
});

test('webhook: formats and retry', async (t) => {
  const seen: { type: string | undefined; body: string }[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      seen.push({ type: req.headers['content-type'], body });
      res.writeHead(seen.length === 1 ? 503 : 200).end();
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  const n: Notification = { event: 'recovered', device: 'TV', at: 0, incident: null };
  await send({ url, format: 'text' }, n, 'hello', [1]);
  assert.equal(seen.length, 2);
  assert.equal(seen[1]!.body, 'hello');
  assert.deepEqual(JSON.parse(buildRequest({ url, format: 'discord' }, n, 'hello').body), {
    content: 'hello',
  });
  assert.equal(
    JSON.parse(buildRequest({ url, format: 'json' }, n, 'hello').body).event,
    'recovered',
  );
  server.closeAllConnections();
  await assert.rejects(send({ url: 'http://127.0.0.1:1/', format: 'json' }, n, 'x', []));
});
