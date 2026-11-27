/**
 * Reads under a continuous stream of writes: what a write to one document does not invalidate (a spec's implementation
 * state, the cause coverage of old commits), listings shared per generation, and node lookups without a sort over
 * every version. Each cache is compared with the uncached answer after every kind of change.
 */
import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { createSpecSchema } from '@mandate/shared';
import { FakeProvider } from '../src/index/embed/index.js';
import { lineageCoverage, lineageCoverageSince } from '../src/index/lineage-backfill.js';
import { nodeRow } from '../src/index/resolve.js';
import { IndexService } from '../src/index/service.js';
import { createStorage } from '../src/storage/index.js';
import { cleanupTempDirs, newStore, tempDir } from './helpers.js';

afterAll(cleanupTempDirs);

const embedding = {
  provider: 'openai-compatible' as const,
  baseUrl: 'http://localhost:1/v1',
  model: 'fake',
  apiKeyEnv: null,
  dimensions: 64,
  maxInputTokens: 2048,
  batchSize: 16,
  documentPrefix: 'search_document: ',
  queryPrefix: 'search_query: ',
};
const spec = (title: string, body = 'x') => createSpecSchema.parse({ title, sections: [{ id: 's1', title: 'One', body }] });

async function fixture() {
  const dir = await tempDir();
  const git = await newStore(path.join(dir, 'repo'));
  const storage = createStorage(git);
  const a = await storage.specs.create(spec('Alpha'));
  const b = await storage.specs.create(spec('Beta'));
  return { dir, git, storage, a, b };
}

describe('listings shared per generation', () => {
  it('entities are shared and frozen, the array is the caller\'s own, and a write is in the next listing', async () => {
    const { storage, a } = await fixture();
    const one = await storage.specs.list();
    const two = await storage.specs.list();
    expect(two).not.toBe(one);
    expect(two[0]).toBe(one[0]);
    one.reverse();
    one.pop();
    expect((await storage.specs.list()).map((s) => s.id)).toEqual(['alpha', 'beta']);
    expect(() => ((one[0] as { title: string }).title = 'mutated')).toThrow(TypeError);
    await storage.specs.update(a.id, { title: 'Alpha 2' });
    expect((await storage.specs.list()).map((s) => s.title)).toEqual(['Alpha 2', 'Beta']);
    expect((await storage.workOrders.list()).length).toBe(0);
    const wo = await storage.workOrderService.create({ spec: a.id, kind: 'implement', status: 'pending', sections: [{ id: 's1' }], plan: 'the plan' } as never);
    expect((await storage.workOrders.list()).map((w) => w.id)).toEqual([wo.id]);
    expect((await storage.workOrderService.list()).map((w) => w.id)).toEqual([wo.id]);
    // get() stays a private, changeable copy.
    const mine = await storage.specs.get(a.id);
    mine.title = 'local';
    expect((await storage.specs.get(a.id)).title).toBe('Alpha 2');
  });

  it('a write in progress (holding the lock) lists private, current copies', async () => {
    const { storage } = await fixture();
    await storage.lock.run(async () => {
      const l = await storage.specs.list();
      (l[0] as { title: string }).title = 'changed inside the write';
      expect((await storage.specs.list())[0]!.title).toBe('Alpha');
    });
  });
});

describe('implementation state of a spec', () => {
  it('is kept while the spec file and its history are unchanged, also across writes to other documents', async () => {
    const { git, storage, a, b } = await fixture();
    const head = (await git.head())!;
    await storage.specs.update(a.id, { sections: [{ id: 's1', title: 'One', body: 'x', implementedCommit: head }] as never });
    const wos = storage.workOrderService;
    const at = vi.spyOn(wos, 'specAtShared');
    const first = await wos.implementation(a.id);
    expect(first.s1).toMatchObject({ implementedCommit: head, outdated: false });
    const n = at.mock.calls.length;
    expect(n).toBeGreaterThan(0);
    // The result is the caller's own.
    (first.s1 as { outdated: boolean }).outdated = true;
    expect((await wos.implementation(a.id)).s1!.outdated).toBe(false);
    // Another document changes: nothing is walked again.
    await storage.specs.update(b.id, { title: 'Beta 2' });
    expect((await wos.implementation(a.id)).s1!.outdated).toBe(false);
    expect(at.mock.calls.length).toBe(n);
    // The spec itself changes: recomputed, and the section is outdated.
    await storage.specs.update(a.id, { sections: [{ id: 's1', title: 'One', body: 'changed', implementedCommit: head }] as never });
    expect((await wos.implementation(a.id)).s1!.outdated).toBe(true);
    expect(at.mock.calls.length).toBeGreaterThan(n);
    at.mockRestore();
  });
});

describe('index reads', () => {
  async function indexed() {
    const f = await fixture();
    const index = new IndexService({ git: f.git, storage: f.storage, index: { path: path.join(f.dir, 'index.sqlite'), chunkTargetTokens: 350, chunkOverlapTokens: 50, sectionSoftLimitTokens: 600 }, embedding, provider: new FakeProvider(32, 'fake:32') });
    await index.start();
    await index.idle();
    return { ...f, index };
  }

  it('cause coverage extended by the new commits equals the full report, also after an index rebuild', async () => {
    const { storage, index, a, b } = await indexed();
    let kept = lineageCoverageSince(index.db, undefined);
    expect(kept.report).toEqual(lineageCoverage(index.db));
    const edits: (() => Promise<unknown>)[] = [
      () => storage.specs.update(a.id, { sections: [{ id: 's1', title: 'One', body: 'new text' }] as never }),
      () => storage.specs.update(b.id, { status: 'approved' } as never).catch(() => storage.specs.update(b.id, { title: 'Beta 2' })),
      () => storage.specs.update(b.id, { sections: [{ id: 's1', title: 'One', body: 'more text' }] as never }, { trailers: { 'Caused-By': 'mandate://specs/alpha' } }),
      () => storage.specs.create(spec('Gamma')),
    ];
    for (const edit of edits) {
      await edit();
      await index.ensureFresh();
      const next = lineageCoverageSince(index.db, kept);
      expect(next.report).toEqual(lineageCoverage(index.db));
      expect(next.seq).toBeGreaterThan(kept.seq);
      expect(lineageCoverageSince(index.db, next)).toBe(next);
      kept = next;
    }
    await index.rebuild();
    expect(lineageCoverageSince(index.db, kept).report).toEqual(lineageCoverage(index.db));
    expect(lineageCoverageSince(index.db, { seq: kept.seq + 100, report: kept.report }).report).toEqual(lineageCoverage(index.db));
    index.close();
  });

  it('nodeRow gives the open row, else the newest closed one, and the row as of a point in history', async () => {
    const { storage, index, a } = await indexed();
    for (const body of ['one', 'two', 'three']) await storage.specs.update(a.id, { sections: [{ id: 's1', title: 'One', body }] as never });
    await index.ensureFresh();
    const db = index.db;
    const uris = (db.prepare('SELECT DISTINCT uri FROM nodes').all() as { uri: string }[]).map((r) => r.uri);
    expect(uris.length).toBeGreaterThan(5);
    const maxSeq = (db.prepare('SELECT max(seq) AS s FROM commits').get() as { s: number }).s;
    for (const uri of uris) {
      expect(nodeRow(db, uri, null)).toEqual(db.prepare('SELECT * FROM nodes WHERE uri = ? ORDER BY valid_to IS NULL DESC, valid_from DESC LIMIT 1').get(uri) ?? null);
      for (const seq of [1, 2, maxSeq]) expect(nodeRow(db, uri, seq)).toEqual(db.prepare('SELECT * FROM nodes WHERE uri = ? AND valid_from <= ? ORDER BY valid_from DESC LIMIT 1').get(uri, seq) ?? null);
    }
    expect(nodeRow(db, 'mandate://specs/none', null)).toBeNull();
    index.close();
  });
});
