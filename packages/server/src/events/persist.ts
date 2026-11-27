/**
 * Derived activity events per commit sha are immutable, so they are kept in a small SQLite file next to the search
 * index (`<index path>.activity.sqlite`): after a restart `list()` reads them back instead of re-decoding the before /
 * after documents of every commit. Bump DERIVE_VERSION when `deriveCommitEvents` output changes.
 */
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import type { ActivityEvent } from '@mandate/shared';

export const DERIVE_VERSION = 1;

export interface EventStore {
  get(sha: string): ActivityEvent[] | undefined;
  set(sha: string, events: ActivityEvent[]): void;
  close?(): void;
}

export class SqliteEventStore implements EventStore {
  private readonly db: Database.Database;
  private readonly sel: Database.Statement;
  private readonly ins: Database.Statement;

  constructor(file: string, private readonly maxRows = 20_000, private readonly version = DERIVE_VERSION) {
    if (file !== ':memory:') mkdirSync(path.dirname(file), { recursive: true });
    this.db = new Database(file);
    this.db.pragma('journal_mode = WAL');
    this.db.exec('CREATE TABLE IF NOT EXISTS commit_events (sha TEXT PRIMARY KEY, version INTEGER NOT NULL, events TEXT NOT NULL)');
    this.sel = this.db.prepare('SELECT events FROM commit_events WHERE sha = ? AND version = ?');
    this.ins = this.db.prepare('INSERT OR REPLACE INTO commit_events (sha, version, events) VALUES (?, ?, ?)');
    const n = (this.db.prepare('SELECT COUNT(*) AS n FROM commit_events').get() as { n: number }).n;
    if (n > maxRows * 1.25) this.db.prepare('DELETE FROM commit_events WHERE rowid IN (SELECT rowid FROM commit_events ORDER BY rowid LIMIT ?)').run(n - maxRows);
  }

  get(sha: string): ActivityEvent[] | undefined {
    const r = this.sel.get(sha, this.version) as { events: string } | undefined;
    if (!r) return undefined;
    try {
      return JSON.parse(r.events) as ActivityEvent[];
    } catch {
      return undefined;
    }
  }

  set(sha: string, events: ActivityEvent[]): void {
    this.ins.run(sha, this.version, JSON.stringify(events));
  }

  /** Several entries in one transaction (one disk sync instead of one per entry). */
  setMany(entries: [sha: string, events: unknown[]][]): void {
    this.db.transaction(() => {
      for (const [sha, events] of entries) this.ins.run(sha, this.version, JSON.stringify(events));
    })();
  }

  close(): void {
    this.db.close();
  }
}
