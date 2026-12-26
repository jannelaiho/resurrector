import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Incident, MachineState, Sample } from './state-machine.ts';

export type StoredIncident = Incident & { id: number };

/** SQLite store: incidents, recent samples, and the detector's saved state. */
export class Store {
  #db: DatabaseSync;
  #device: string;

  constructor(path: string, device: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.#device = device;
    this.#db = new DatabaseSync(path);
    this.#db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS incidents (
        id INTEGER PRIMARY KEY,
        device TEXT NOT NULL,
        detected_at INTEGER NOT NULL,
        dead_since INTEGER NOT NULL,
        state_before TEXT,
        state_before_since INTEGER,
        attempts INTEGER NOT NULL,
        outcome TEXT NOT NULL,
        revived_at INTEGER,
        UNIQUE (device, detected_at)
      );
      CREATE TABLE IF NOT EXISTS samples (
        device TEXT NOT NULL,
        at INTEGER NOT NULL,
        output INTEGER NOT NULL,
        watts REAL NOT NULL,
        PRIMARY KEY (device, at)
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS machine (
        device TEXT PRIMARY KEY,
        state TEXT NOT NULL
      );
    `);
  }

  close(): void {
    this.#db.close();
  }

  loadState(): MachineState | null {
    const row = this.#db.prepare('SELECT state FROM machine WHERE device = ?').get(this.#device);
    return row ? (JSON.parse(row.state as string) as MachineState) : null;
  }

  /** Everything one step produced, all or nothing. */
  save(state: MachineState, incidents: Incident[], sample: Sample | null): void {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      this.#db
        .prepare(
          'INSERT INTO machine VALUES (?, ?) ON CONFLICT (device) DO UPDATE SET state = excluded.state',
        )
        .run(this.#device, JSON.stringify(state));
      if (sample) {
        this.#db
          .prepare('INSERT OR REPLACE INTO samples VALUES (?, ?, ?, ?)')
          .run(this.#device, sample.at, sample.output ? 1 : 0, sample.watts);
      }
      for (const i of incidents) {
        this.#db
          .prepare(
            `INSERT INTO incidents
               (device, detected_at, dead_since, state_before, state_before_since, attempts, outcome, revived_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT (device, detected_at) DO UPDATE SET
               attempts = excluded.attempts, outcome = excluded.outcome, revived_at = excluded.revived_at`,
          )
          .run(
            this.#device,
            i.detectedAt,
            i.deadSince,
            i.stateBefore,
            i.stateBeforeSince,
            i.attempts,
            i.outcome,
            i.revivedAt,
          );
      }
      this.#db.exec('COMMIT');
    } catch (err) {
      this.#db.exec('ROLLBACK');
      throw err;
    }
  }

  /** Newest first. */
  incidents(limit = -1): StoredIncident[] {
    return this.#db
      .prepare('SELECT * FROM incidents WHERE device = ? ORDER BY detected_at DESC LIMIT ?')
      .all(this.#device, limit)
      .map(toIncident);
  }

  incident(id: number): StoredIncident | null {
    const row = this.#db
      .prepare('SELECT * FROM incidents WHERE device = ? AND id = ?')
      .get(this.#device, id);
    return row ? toIncident(row) : null;
  }

  samples(from: number, to: number): Sample[] {
    return this.#db
      .prepare(
        'SELECT at, output, watts FROM samples WHERE device = ? AND at BETWEEN ? AND ? ORDER BY at',
      )
      .all(this.#device, from, to)
      .map((r) => ({ at: r.at as number, output: r.output === 1, watts: r.watts as number }));
  }

  pruneSamples(before: number): void {
    this.#db.prepare('DELETE FROM samples WHERE device = ? AND at < ?').run(this.#device, before);
  }
}

function toIncident(r: Record<string, unknown>): StoredIncident {
  return {
    id: r.id as number,
    detectedAt: r.detected_at as number,
    deadSince: r.dead_since as number,
    stateBefore: r.state_before as Incident['stateBefore'],
    stateBeforeSince: r.state_before_since as number | null,
    attempts: r.attempts as number,
    outcome: r.outcome as Incident['outcome'],
    revivedAt: r.revived_at as number | null,
  };
}
