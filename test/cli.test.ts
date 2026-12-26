import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';

const CLI = join(import.meta.dirname, '../src/cli.ts');

function cli(t: TestContext, yaml: string, ...args: string[]) {
  const dir = mkdtempSync(join(tmpdir(), 'resurrector-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const file = join(dir, 'config.yaml');
  writeFileSync(file, yaml);
  return new Promise<{ code: unknown; out: string }>((resolve) => {
    execFile(process.execPath, [CLI, ...args, '-c', file], (err, stdout, stderr) =>
      resolve({ code: err ? err.code : 0, out: stdout + stderr }),
    );
  });
}

/** A webhook that answers with `status`, and a plug address that counts who calls it. */
async function webhook(t: TestContext, status: number) {
  const seen: { method: string | undefined; url: string | undefined; body: string }[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, body });
      const redirect = req.url === '/secret-path' && status >= 300 && status < 400;
      res.writeHead(redirect || status >= 400 ? status : 200, redirect ? { location: '/' } : {});
      res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  const yaml = (format: string) =>
    `plug: { host: "${host}" }\ndevice: TV\nnotify: { url: "http://${host}/secret-path", format: ${format} }\n`;
  return { seen, yaml };
}

test('test-notify: sends one marked message in the configured format', async (t) => {
  const { seen, yaml } = await webhook(t, 200);
  for (const format of ['json', 'text', 'discord']) {
    const { code, out } = await cli(t, yaml(format), 'test-notify');
    assert.equal(code, 0, out);
    assert.match(out, /accepted the test message/);
    assert.doesNotMatch(out, /secret-path|127\.0\.0\.1/);
  }
  // Exactly one request each, all to the webhook: the plug is at the same address.
  assert.deepEqual(
    seen.map((r) => `${r.method} ${r.url}`),
    Array(3).fill('POST /secret-path'),
  );
  const [json, text, discord] = seen.map((r) => r.body);
  assert.equal(JSON.parse(json!).event, 'test');
  assert.match(JSON.parse(json!).text, /^Test message .* TV/);
  assert.match(text!, /^Test message .* TV/);
  assert.match(JSON.parse(discord!).content, /^Test message .* TV/);
});

for (const status of [404, 301]) {
  test(`test-notify: HTTP ${status} is an error, tried once, without the address`, async (t) => {
    const { seen, yaml } = await webhook(t, status);
    const { code, out } = await cli(t, yaml('json'), 'test-notify');
    assert.equal(code, 1);
    assert.match(out, new RegExp(`did not accept .*HTTP ${status}`));
    assert.doesNotMatch(out, /secret-path|127\.0\.0\.1/);
    assert.equal(seen.length, 1);
  });
}

test('test-notify: no answer is an error, without the address', async (t) => {
  const yaml = 'plug: { host: x }\nnotify: { url: "http://secret-host.invalid/secret-path" }';
  const { code, out } = await cli(t, yaml, 'test-notify');
  assert.equal(code, 1);
  assert.match(out, /did not accept .*\([A-Z_]+\)/);
  assert.doesNotMatch(out, /secret/);
});

test('test-notify: says so when there is no webhook, or the config is broken', async (t) => {
  const none = await cli(t, 'plug: { host: x }', 'test-notify');
  assert.equal(none.code, 2);
  assert.match(none.out, /no "notify" section/);
  for (const yaml of [
    'notify: { url: "http://secret-host/x" ',
    '[a]\nsecret-word',
    'plug: { host: x, password: *secret }',
    'plug: { host: x, password: !secret }',
    'plug: { host: x }\nnotify:\n  url: !tag http://secret-host/x',
    '%secret\n---\nplug: { host: x }',
    'plug: { host: x, password: {{secret}} }',
  ]) {
    const broken = await cli(t, yaml, 'test-notify');
    assert.equal(broken.code, 2);
    assert.match(broken.out, /not valid YAML( at line \d|: an alias)|must be a non-empty string/);
    assert.doesNotMatch(broken.out, /secret/);
  }
});
