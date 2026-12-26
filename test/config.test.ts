import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { machineConfig, parseConfig } from '../src/config.ts';

test('defaults', () => {
  const c = parseConfig('plug: { host: 192.168.1.50 }', '/etc/r');
  assert.equal(c.timing.offSeconds, 300);
  assert.equal(c.thresholds.deadBelowWatts, 0.5);
  assert.equal(c.recovery.maxAttempts, 1);
  assert.equal(c.database, '/etc/r/resurrector.db');
  assert.equal(c.notify, null);
});

test('JSON works too, and the environment wins for the password', () => {
  const c = parseConfig('{"plug":{"host":"p","password":"a"}}', '/', {
    RESURRECTOR_PLUG_PASSWORD: 'b',
  });
  assert.equal(c.plug.password, 'b');
});

test('manual power-back turns the failsafe off, so the plug stays off', () => {
  const c = parseConfig(
    'plug: { host: p }\nthresholds: { standbyNeverZero: true }\nrecovery: { powerBack: manual }',
    '/',
  );
  assert.equal(c.recovery.failsafe, false);
  assert.equal(machineConfig(c, false).failsafeMs, null);
  assert.equal(machineConfig(c, false).manualPowerBack, true);
});

test('the allowed gap covers two timed-out polls, but is never longer than the proof', () => {
  const gap = (yaml: string) =>
    machineConfig(parseConfig(`plug: { host: p }\n${yaml}`, '/'), false).maxGapMs;
  assert.ok(gap('') >= 55_000);
  assert.equal(gap('timing: { pollSeconds: 60 }'), 120_000);
});

test('the example config is valid', () => {
  const url = new URL('../examples/lg-oled-cx.yaml', import.meta.url);
  assert.equal(parseConfig(readFileSync(url, 'utf8'), '/').timing.offSeconds, 300);
});

for (const [yaml, message] of [
  ['', /plug.host/],
  ['plug: { host: "http://1.2.3.4" }', /without http/],
  ['plug: { host: p }\ntiming: { offSecond: 5 }', /unknown setting: timing.offSecond/],
  ['plug: { host: p }\ntiming: { offSeconds: "300" }', /timing.offSeconds must be a number/],
  ['plug: { host: p }\ntiming: { offSeconds: -1 }', /timing.offSeconds/],
  ['plug: { host: p }\ntiming: { pollSeconds: 50, deadForSeconds: 90 }', /at least twice/],
  ['plug: { host: p }\ntiming: { pollSeconds: 61, deadForSeconds: 600 }', /at most 60/],
  ['plug: { host: p }\nthresholds: { onAboveWatts: 0.2 }', /must be higher/],
  ['plug: { host: p }\nnotify: { url: nope }', /notify.url/],
  ['plug: { host: p }\nnotify: { url: "http://x", format: xml }', /notify.format/],
  ['plug: { host: p }\nnotify: { url: "http://me:pw@x/" }', /username or password/],
  ['plug: { host: p }\nrecovery: { powerBack: manual }', /needs thresholds.standbyNeverZero/],
  ['plug: { host: p }\nrecovery: { powerBack: never }', /auto or manual/],
  ['plug: [1]', /plug must be a mapping/],
  ['plug: {', /not valid YAML/],
] as const) {
  test(`rejects ${JSON.stringify(yaml)}`, () =>
    assert.throws(() => parseConfig(yaml, '/'), message));
}
