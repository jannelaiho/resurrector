import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

/**
 * A Shelly plug with a TV behind it, speaking real HTTP on a virtual clock.
 * The TV dies when told to, and comes back only after being unplugged for
 * `reviveAfterMs`.
 */
export class FakePlug {
  now = 1_800_000_000_000;
  output = true;
  dead = false;
  reviveAfterMs = 240_000;
  aliveWatts = 2;
  password: string | null = null;
  /** While true, every request gets HTTP 500. */
  broken = false;
  /** While true, status works but switching fails. */
  refuseSwitch = false;
  /** Shelly doesn't document whether a new command cancels a running timer. */
  keepsTimer = false;
  switchCalls: { at: number; on: boolean; toggle_after?: number }[] = [];
  /** Every switch command that arrived, also those that `broken` or `refuseSwitch` turned down. */
  switchAttempts = 0;
  requests = 0;
  #offAt = 0;
  #timer: { at: number; on: boolean } | null = null;
  #server: Server | null = null;

  set(on: boolean): void {
    if (on && !this.output && this.now - this.#offAt >= this.reviveAfterMs) this.dead = false;
    if (!on && this.output) this.#offAt = this.now;
    this.output = on;
  }

  advance(ms: number): void {
    const end = this.now + ms;
    if (this.#timer && this.#timer.at <= end) {
      this.now = this.#timer.at;
      this.set(this.#timer.on);
      this.#timer = null;
    }
    this.now = end;
  }

  async listen(): Promise<string> {
    this.#server = createServer((req, res) => {
      let body = '';
      req.on('data', (d) => (body += d));
      req.on('end', () => {
        this.requests += 1;
        if (body.includes('"Switch.Set"')) this.switchAttempts += 1;
        const reply = (status: number, value: unknown, headers = {}) => {
          res.writeHead(status, { 'content-type': 'application/json', ...headers });
          res.end(JSON.stringify(value));
        };
        if (this.broken) return reply(500, {});
        if (
          this.password !== null &&
          !this.#authorized(req.method!, req.url!, req.headers.authorization)
        ) {
          return reply(
            401,
            {},
            {
              'www-authenticate':
                'Digest qop="auth", realm="fake-plug", nonce="bm9uY2U=", algorithm=SHA-256',
            },
          );
        }
        const { id, method, params } = JSON.parse(body);
        const result = this.#rpc(method, params);
        if (result) reply(200, { id, src: 'fake-plug', result });
        else reply(500, { id, src: 'fake-plug', error: { code: -103, message: 'refused' } });
      });
    });
    await new Promise<void>((r) => this.#server!.listen(0, '127.0.0.1', r));
    return `127.0.0.1:${(this.#server.address() as AddressInfo).port}`;
  }

  async close(): Promise<void> {
    this.#server?.closeAllConnections();
    await new Promise((r) => this.#server?.close(r));
  }

  #authorized(method: string, uri: string, header = ''): boolean {
    const f = Object.fromEntries(
      [...header.matchAll(/(\w+)="?([^",]+)"?/g)].map((m) => [m[1], m[2]]),
    );
    const ha1 = sha256(`admin:fake-plug:${this.password}`);
    const expected = sha256(
      `${ha1}:bm9uY2U=:${f.nc}:${f.cnonce}:auth:${sha256(`${method}:${uri}`)}`,
    );
    return f.username === 'admin' && f.response === expected;
  }

  #rpc(method: string, params: { on: boolean; toggle_after?: number }): object | null {
    switch (method) {
      case 'Shelly.GetDeviceInfo':
        return { id: 'fake-plug', model: 'FAKE', gen: 3, ver: '1.0.0' };
      case 'Switch.GetConfig':
        return { id: 0, initial_state: 'on', auto_off: false };
      case 'Switch.GetStatus':
        return {
          id: 0,
          output: this.output,
          apower: this.output && !this.dead ? this.aliveWatts : 0,
          ...(this.#timer ? { timer_started_at: 1, timer_duration: 1 } : {}),
        };
      case 'Switch.Set': {
        if (this.refuseSwitch) return null;
        const was_on = this.output;
        this.switchCalls.push({
          at: this.now,
          on: params.on,
          ...(params.toggle_after === undefined ? {} : { toggle_after: params.toggle_after }),
        });
        if (params.toggle_after)
          this.#timer = { at: this.now + params.toggle_after * 1000, on: !params.on };
        // The worst case: the old timer lives on and flips whatever it finds.
        else if (this.keepsTimer && this.#timer) this.#timer.on = !params.on;
        else this.#timer = null;
        this.set(params.on);
        return { was_on };
      }
      default:
        return null;
    }
  }
}
