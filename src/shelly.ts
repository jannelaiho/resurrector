import { createHash, randomBytes } from 'node:crypto';

/** Client for the local RPC API of Shelly Gen2 and newer devices. */

export interface PlugStatus {
  output: boolean;
  watts: number;
  /** The plug has a timer running that may flip the output by itself. */
  timerRunning: boolean;
}

export interface Plug {
  getStatus(): Promise<PlugStatus>;
  /** revertAfterSeconds asks the plug to flip back by itself after that time. */
  setOutput(on: boolean, revertAfterSeconds?: number): Promise<void>;
}

export interface DeviceInfo {
  id: string;
  model: string;
  gen: number;
  firmware: string;
}

export const REQUEST_TIMEOUT_SECONDS = 5;

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

/** RFC 7616 digest with qop=auth, the only scheme Shelly devices use. */
export function digestHeader(
  challenge: string,
  request: { method: string; uri: string; password: string; cnonce: string },
): string {
  const field = (name: string) =>
    new RegExp(`\\b${name}=(?:"([^"]*)"|([^\\s,]+))`, 'i').exec(challenge);
  const get = (name: string) => {
    const m = field(name);
    return m?.[1] ?? m?.[2];
  };
  const realm = get('realm');
  const nonce = get('nonce');
  const algorithm = get('algorithm');
  if (!/^digest /i.test(challenge) || !realm || !nonce || algorithm?.toUpperCase() !== 'SHA-256') {
    throw new Error('plug asked for a kind of authentication this tool does not support');
  }
  const nc = '00000001';
  const ha1 = sha256(`admin:${realm}:${request.password}`);
  const ha2 = sha256(`${request.method}:${request.uri}`);
  const response = sha256(`${ha1}:${nonce}:${nc}:${request.cnonce}:auth:${ha2}`);
  return (
    `Digest username="admin", realm="${realm}", nonce="${nonce}", uri="${request.uri}", ` +
    `algorithm=SHA-256, qop=auth, nc=${nc}, cnonce="${request.cnonce}", response="${response}"`
  );
}

export class ShellyPlug implements Plug {
  #host: string;
  #switchId: number;
  #password: string | null;
  #timeoutMs: number;
  #nextId = 1;

  constructor(opts: {
    host: string;
    switchId: number;
    password: string | null;
    timeoutMs?: number;
  }) {
    this.#host = opts.host;
    this.#switchId = opts.switchId;
    this.#password = opts.password;
    this.#timeoutMs = opts.timeoutMs ?? REQUEST_TIMEOUT_SECONDS * 1000;
  }

  async getStatus(): Promise<PlugStatus> {
    const r = await this.#call('Switch.GetStatus', { id: this.#switchId });
    if (typeof r.output !== 'boolean')
      throw new Error('plug did not report whether its output is on');
    if (typeof r.apower !== 'number')
      throw new Error('plug does not report power, so it cannot be used here');
    return {
      output: r.output,
      watts: Math.abs(r.apower),
      timerRunning: r.timer_started_at !== undefined,
    };
  }

  async setOutput(on: boolean, revertAfterSeconds?: number): Promise<void> {
    await this.#call('Switch.Set', {
      id: this.#switchId,
      on,
      ...(revertAfterSeconds === undefined ? {} : { toggle_after: revertAfterSeconds }),
    });
  }

  async getDeviceInfo(): Promise<DeviceInfo> {
    const r = await this.#call('Shelly.GetDeviceInfo', {});
    return {
      id: String(r.id),
      model: String(r.model),
      gen: Number(r.gen),
      firmware: String(r.ver),
    };
  }

  async getSwitchConfig(): Promise<Record<string, unknown>> {
    return this.#call('Switch.GetConfig', { id: this.#switchId });
  }

  async #call(method: string, params: object): Promise<Record<string, unknown>> {
    const id = this.#nextId++;
    const body = JSON.stringify({ id, src: 'resurrector', method, params });
    let res = await this.#post(body);
    if (res.status === 401) {
      const challenge = res.headers.get('www-authenticate') ?? '';
      await res.body?.cancel();
      if (this.#password === null) throw new Error('plug is password protected; set plug.password');
      const cnonce = randomBytes(8).toString('hex');
      res = await this.#post(
        body,
        digestHeader(challenge, { method: 'POST', uri: '/rpc', password: this.#password, cnonce }),
      );
      if (res.status === 401) {
        await res.body?.cancel();
        throw new Error('plug rejected the password');
      }
    }
    const text = await res.text();
    let frame: { result?: unknown; error?: { code?: number; message?: string } };
    try {
      frame = JSON.parse(text);
    } catch {
      throw new Error(`${method}: unexpected answer from plug (HTTP ${res.status})`);
    }
    if (frame?.error)
      throw new Error(`${method}: ${frame.error.message ?? 'error'} (${frame.error.code ?? '?'})`);
    if (!res.ok || typeof frame?.result !== 'object' || frame.result === null) {
      throw new Error(`${method}: unexpected answer from plug (HTTP ${res.status})`);
    }
    return frame.result as Record<string, unknown>;
  }

  async #post(body: string, authorization?: string): Promise<Response> {
    try {
      return await fetch(`http://${this.#host}/rpc`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(authorization ? { authorization } : {}),
        },
        body,
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
    } catch (err) {
      const e = err as Error & { cause?: { code?: string; message?: string } };
      const why =
        e.name === 'TimeoutError' ? 'timed out' : (e.cause?.code ?? e.cause?.message ?? e.message);
      throw new Error(`cannot reach plug at ${this.#host}: ${why}`);
    }
  }
}
