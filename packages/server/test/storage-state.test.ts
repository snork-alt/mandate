/** The generation of the stored state and its memo (storage/state.ts): what changes it, sharing, freezing, scopes. */
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { createSpecSchema } from '@mandate/shared';
import { createStorage } from '../src/storage/index.js';
import { deepFreeze, readScope, StorageState } from '../src/storage/state.js';
import { cleanupTempDirs, newStore, tempDir } from './helpers.js';

afterAll(cleanupTempDirs);

const git = (dir: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=Outside', '-c', 'user.email=outside@example.com', '-c', 'commit.gpgSign=false', ...args], { cwd: dir, encoding: 'utf8' }).trim();
const spec = (title: string, body = 'x') => createSpecSchema.parse({ title, sections: [{ id: 's1', title: 'One', body }] });

describe('StorageState: generation and memo', () => {
  async function fixture() {
    const root = await tempDir();
    const g = await newStore(path.join(root, 'repo'));
    const storage = createStorage(g);
    return { g, storage, state: storage.state };
  }

  it('the generation changes with a commit, an outside commit, a hand edit and a heartbeat, and only then', async () => {
    const { g, storage, state } = await fixture();
    const a = await storage.specs.create(spec('Alpha'));
    const g1 = await state.generation();
    expect(await state.generation()).toBe(g1);
    await storage.specs.update(a.id, { title: 'Beta' });
    const g2 = await state.generation();
    expect(g2).toBeGreaterThan(g1);
    const file = path.join(g.dir, 'specs', `${a.id}.md`);
    writeFileSync(file, readFileSync(file, 'utf8').replace('Beta', 'Gamma'));
    const g3 = await state.generation();
    expect(g3).toBeGreaterThan(g2);
    git(g.dir, 'commit', '-qam', 'outside');
    const g4 = await state.generation();
    expect(g4).toBeGreaterThan(g3);
    storage.heartbeats.set('q-0001', 'agent', new Date().toISOString());
    const g5 = await state.generation();
    expect(g5).toBeGreaterThan(g4);
    writeFileSync(path.join(g.dir, 'notes.txt'), 'a new file in the repository');
    const g6 = await state.generation();
    expect(g6).toBeGreaterThan(g5);
    expect(await state.generation()).toBe(g6);
  });

  it('memo: one computation per generation shared by concurrent callers, frozen, recomputed after a write', async () => {
    const { storage, state } = await fixture();
    const a = await storage.specs.create(spec('Alpha'));
    let runs = 0;
    const titles = () =>
      state.memo('titles', async () => {
        runs++;
        return { titles: (await storage.specs.list()).map((s) => s.title), nested: { list: [1, 2] } };
      });
    const all = await Promise.all(Array.from({ length: 10 }, titles));
    expect(runs).toBe(1);
    expect(new Set(all).size).toBe(1);
    expect(all[0]!.titles).toEqual(['Alpha']);
    expect(() => all[0]!.titles.push('x')).toThrow(TypeError);
    expect(() => all[0]!.nested.list.push(3)).toThrow(TypeError);
    expect(() => ((all[0] as { titles: string[] }).titles = [])).toThrow(TypeError);
    await storage.specs.update(a.id, { title: 'Beta' });
    expect((await titles()).titles).toEqual(['Beta']);
    expect(runs).toBe(2);
    await titles();
    expect(runs).toBe(2);
  });

  it('memo: a failure is not kept, and ttl bounds how long a result is served', async () => {
    const { state } = await fixture();
    let runs = 0;
    const flaky = () =>
      state.memo('flaky', async () => {
        if (++runs === 1) throw new Error('first fails');
        return runs;
      });
    await expect(flaky()).rejects.toThrow('first fails');
    expect(await flaky()).toBe(2);
    expect(await flaky()).toBe(2);
    let n = 0;
    const timed = () => state.memo('timed', async () => ++n, 30);
    expect(await timed()).toBe(1);
    expect(await timed()).toBe(1);
    await new Promise((r) => setTimeout(r, 60));
    expect(await timed()).toBe(2);
  });

  it('inside a read scope the check is shared, and a write of the same scope is still seen at once', async () => {
    const { g, storage, state } = await fixture();
    const a = await storage.specs.create(spec('Alpha'));
    const head = vi.spyOn(g, 'head');
    await readScope(async () => {
      const g1 = await state.generation();
      const n = head.mock.calls.length;
      for (let i = 0; i < 5; i++) expect(await state.generation()).toBe(g1);
      expect(head.mock.calls.length).toBe(n);
      expect((await storage.model()).specs.map((s) => s.title)).toEqual(['Alpha']);
      await storage.specs.update(a.id, { title: 'Beta' });
      expect(await state.generation()).toBeGreaterThan(g1);
      expect((await storage.model()).specs.map((s) => s.title)).toEqual(['Beta']);
      storage.heartbeats.set('q-0001', 'agent', new Date().toISOString());
      expect(await state.generation()).toBeGreaterThan(g1 + 1);
    });
    head.mockRestore();
  });

  it('a caller holding the write lock never reads or fills the memo', async () => {
    const { storage, state } = await fixture();
    let runs = 0;
    const f = () => state.memo('k', async () => ++runs);
    expect(await f()).toBe(1);
    await storage.lock.run(async () => {
      expect(await f()).toBe(2);
      expect(await f()).toBe(3);
    });
    expect(await f()).toBe(1);
  });

  it('the model snapshot is shared per generation and frozen', async () => {
    const { storage } = await fixture();
    const a = await storage.specs.create(spec('Alpha'));
    const m1 = await storage.model();
    expect(await storage.model()).toBe(m1);
    expect(() => ((m1.specs[0] as { title: string }).title = 'x')).toThrow(TypeError);
    await storage.specs.update(a.id, { title: 'Beta' });
    const m2 = await storage.model();
    expect(m2).not.toBe(m1);
    expect(m2.specs[0]!.title).toBe('Beta');
    expect(m1.specs[0]!.title).toBe('Alpha');
  });

  it('deepFreeze freezes nested data and the members of maps', () => {
    const v = deepFreeze({ a: [{ b: 1 }], m: new Map([['k', { c: 1 }]]) });
    expect(() => (v.a[0]!.b = 2)).toThrow(TypeError);
    expect(() => (v.m.get('k')!.c = 2)).toThrow(TypeError);
    expect(new StorageState({ dir: '/nonexistent', head: async () => null } as never)).toBeTruthy();
  });
});

