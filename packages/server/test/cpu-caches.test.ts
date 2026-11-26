import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { createSpecSchema } from '@mandate/shared';
import { ActivityBus } from '../src/events/bus.js';
import { SqliteEventStore } from '../src/events/persist.js';
import { Lru } from '../src/storage/lru.js';
import { specCodec } from '../src/storage/codecs.js';
import { createStorage } from '../src/storage/index.js';
import { cleanupTempDirs, newStore, tempDir } from './helpers.js';

afterAll(cleanupTempDirs);

describe('Lru', () => {
  it('evicts the least recently used entry', () => {
    const l = new Lru<string, number>(2);
    l.set('a', 1);
    l.set('b', 2);
    l.get('a');
    l.set('c', 3);
    expect(l.has('b')).toBe(false);
    expect(l.get('a')).toBe(1);
    expect(l.size).toBe(2);
  });
});

describe('decode caches', () => {
  it('MarkdownDirRepository decodes unchanged files once and hands out private copies', async () => {
    const root = await tempDir();
    const git = await newStore(path.join(root, 'repo'));
    const storage = createStorage(git);
    const spec = await storage.specs.create(createSpecSchema.parse({ title: 'A', sections: [{ id: 's1', title: 'One', body: 'x' }] }));
    const decode = vi.spyOn(specCodec, 'decode');
    const a = await storage.specs.get(spec.id);
    const n1 = decode.mock.calls.length;
    const b = await storage.specs.get(spec.id);
    expect(decode.mock.calls.length).toBe(n1); // second read: cache hit
    expect(b).toEqual(a);
    (a as { title: string }).title = 'mutated';
    expect((await storage.specs.get(spec.id))!.title).toBe('A');
    decode.mockRestore();
  });

  it('specAt memoizes per commit and shares decodes across commits with identical content', async () => {
    const root = await tempDir();
    const git = await newStore(path.join(root, 'repo'));
    const storage = createStorage(git);
    const spec = await storage.specs.create(createSpecSchema.parse({ title: 'A', sections: [{ id: 's1', title: 'One', body: 'x' }] }));
    const c1 = (await git.head())!;
    await storage.specs.create(createSpecSchema.parse({ title: 'B', sections: [{ id: 's1', title: 'One', body: 'y' }] })); // another file: spec A unchanged
    const c2 = (await git.head())!;
    expect(c2).not.toBe(c1);
    const wo = (storage as unknown as { workOrderService: { specAt(s: string, c: string): Promise<{ title: string } | null | undefined> } }).workOrderService;
    const decode = vi.spyOn(specCodec, 'decode');
    const r1 = await wo.specAt(spec.id, c1);
    const r2 = await wo.specAt(spec.id, c2);
    const r3 = await wo.specAt(spec.id, c1);
    expect(r1?.title).toBe('A');
    expect(r2).toEqual(r1);
    expect(r3).toEqual(r1);
    expect(decode).toHaveBeenCalledTimes(1);
    r1!.title = 'mutated';
    expect((await wo.specAt(spec.id, c1))!.title).toBe('A');
    decode.mockRestore();
  });
});

describe('persistent activity events', () => {
  it('a second bus on the same store serves list() without re-deriving', async () => {
    const root = await tempDir();
    const git = await newStore(path.join(root, 'repo'));
    const storage = createStorage(git);
    await storage.specs.create(createSpecSchema.parse({ title: 'A', sections: [{ id: 's1', title: 'One', body: 'x' }] }));
    const file = path.join(root, 'events.sqlite');
    const s1 = new SqliteEventStore(file);
    const first = await new ActivityBus(git, { store: s1, pollMs: 0 }).list({ limit: 50 } as never);
    s1.close();
    expect(first.events.length).toBeGreaterThan(0);
    const s2 = new SqliteEventStore(file);
    const getSpy = vi.spyOn(s2, 'get');
    const bus = new ActivityBus(git, { store: s2, pollMs: 0 });
    const derive = vi.spyOn(git, 'readFileAt');
    const second = await bus.list({ limit: 50 } as never);
    expect(second.events).toEqual(first.events);
    expect(getSpy).toHaveBeenCalled();
    expect(derive).not.toHaveBeenCalled();
    s2.close();
  });
});
