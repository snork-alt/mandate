/**
 * The generation of a project's stored state, and values memoized per generation.
 *
 * Everything the storage layer serves derives from the data repository (HEAD and the files of its working tree) plus
 * a little runtime state (claim heartbeats, ...). `generation()` is a number that changes whenever any of those
 * change: HEAD (the git store resolves it from the ref files), the stamp of every stored file (inode, size, times: a
 * commit, a pull, a write in progress or a hand edit all change one), and `touch()` for state that lives elsewhere.
 * A value memoized with `memo()` is computed once per generation, shared by concurrent callers (single flight) and
 * deep-frozen: callers must copy before changing anything.
 *
 * Checking the generation stats every stored file (about a millisecond for a few hundred). Inside `readScope` (one
 * tool call) the check runs once and is reused until this process writes (`touch()`), so a derived view asks many
 * times for the price of one; a write of the same call is always seen by its next read.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import type { GitStore } from '../git/GitStore.js';
import type { Mutex } from './Mutex.js';

type Pin = { gen: number; epoch: number };
const scopes = new AsyncLocalStorage<Map<StorageState, Pin>>();

/** Run `fn` as one read scope: generation checks inside it are shared (see the file comment). Nested calls join the outer scope. */
export function readScope<T>(fn: () => T): T {
  return scopes.getStore() ? fn() : scopes.run(new Map(), fn);
}

/** Freeze a value and everything it references (plain data). Already-frozen parts are assumed deep-frozen. */
export function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value;
  if (value instanceof Map || value instanceof Set) {
    // Collections cannot be frozen; their members are.
    for (const v of value.values()) deepFreeze(v);
    return value;
  }
  if (ArrayBuffer.isView(value) || value instanceof Promise) return value;
  Object.freeze(value);
  for (const k of Object.keys(value)) deepFreeze((value as Record<string, unknown>)[k]);
  return value;
}

export class StorageState {
  private epoch = 0;
  private gen = 0;
  private signature = '';
  private values = new Map<string, { p: Promise<unknown>; at: number }>();
  private valuesGen = 0;

  constructor(
    private readonly git: GitStore,
    /** The project's write lock: a caller holding it (a write in progress) never reads or fills the memo. */
    private readonly lock?: Mutex,
  ) {}

  private readonly extras: (() => string)[] = [];

  /** More state the generation depends on: `stamp()` is compared at every check (it must be cheap). */
  also(stamp: () => string): void {
    this.extras.push(stamp);
  }

  /** Something outside the data repository changed (runtime state), or this process is writing: a new generation. */
  touch(): void {
    this.epoch++;
  }

  /** Stamps of the files directly in the repository root and in its first-level directories (`.git` excluded). */
  private stamps(): string {
    const root = this.git.dir;
    let out = '';
    const stamp = (abs: string, name: string) => {
      try {
        const st = statSync(abs, { bigint: true });
        out += `${name}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs};`;
      } catch {
        // removed meanwhile: its absence is the stamp
      }
    };
    try {
      for (const e of readdirSync(root, { withFileTypes: true })) {
        if (e.name === '.git') continue;
        if (e.isFile()) stamp(path.join(root, e.name), e.name);
        else if (e.isDirectory()) {
          out += `${e.name}/;`;
          for (const f of readdirSync(path.join(root, e.name), { withFileTypes: true })) if (f.isFile()) stamp(path.join(root, e.name, f.name), `${e.name}/${f.name}`);
        }
      }
    } catch {
      // no working tree yet
    }
    return out;
  }

  /** The current generation (see the file comment). */
  async generation(): Promise<number> {
    const scope = scopes.getStore();
    const pin = scope?.get(this);
    if (pin && pin.epoch === this.epoch && pin.gen === this.gen) return pin.gen;
    const epoch = this.epoch;
    const head = await this.git.head().catch(() => null);
    const signature = `${epoch}|${head}|${this.extras.map((f) => f()).join('|')}|${this.stamps()}`;
    if (signature !== this.signature) {
      this.signature = signature;
      this.gen++;
    }
    scope?.set(this, { gen: this.gen, epoch });
    return this.gen;
  }

  /**
   * `fn()` once per generation and `key`: concurrent and later callers of the same generation share the (deep-frozen)
   * result. A failed computation is not kept. `fn` must only read, and must not take the write lock. `ttlMs`: results
   * that also depend on the clock or on state the generation does not cover are recomputed after that long.
   */
  async memo<T>(key: string, fn: () => Promise<T>, ttlMs?: number): Promise<T> {
    if (this.lock?.holds()) return fn();
    const gen = await this.generation();
    if (gen !== this.valuesGen) {
      if (gen < this.valuesGen) return fn(); // a caller that checked before a newer generation was seen
      this.values = new Map();
      this.valuesGen = gen;
    }
    const values = this.values;
    const hit = values.get(key) as { p: Promise<T>; at: number } | undefined;
    if (hit && (ttlMs === undefined || Date.now() - hit.at <= ttlMs)) return hit.p;
    const entry = { p: fn().then(deepFreeze), at: Date.now() };
    values.set(key, entry);
    entry.p.catch(() => {
      if (values.get(key) === entry) values.delete(key);
    });
    return entry.p;
  }
}
