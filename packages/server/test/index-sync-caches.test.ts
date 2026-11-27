/**
 * The background index sync after a commit: full-text rows of a changed file are replaced by rowid (the rowids are
 * kept in memory and reloaded when another connection wrote), the debounced sync is flushed by idle() and never
 * awaited by a read that needs the index, and documents keep the stamp of their last commit.
 */
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, describe, expect, it } from 'vitest';
import { createSpecSchema } from '@mandate/shared';
import { FakeProvider } from '../src/index/embed/index.js';
import { IndexService, watchCommits } from '../src/index/service.js';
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
const indexCfg = (file: string) => ({ path: file, chunkTargetTokens: 350, chunkOverlapTokens: 50, sectionSoftLimitTokens: 600 });
const spec = (title: string, body: string) => createSpecSchema.parse({ title, sections: [{ id: 'overview', title: 'Overview', body, summary: 'What it is.' }] });

async function fixture() {
  const dir = await tempDir();
  const git = await newStore(dir);
  const storage = createStorage(git);
  await storage.specs.create(spec('Payments', 'Card payments go through the gateway.'));
  await storage.specs.create(spec('Search', 'Full text search over specs.'));
  const file = path.join(dir, '..', `${path.basename(dir)}.sqlite`);
  const index = new IndexService({ git, storage, index: indexCfg(file), embedding, provider: new FakeProvider(32, 'fake:32') });
  watchCommits(git, () => index.schedule());
  await index.start();
  await index.idle();
  const body = (text: string) => storage.specs.update('payments', { sections: [{ id: 'overview', title: 'Overview', body: text, summary: 'What it is.' }] as never });
  const hits = async (q: string) => (await index.search({ q, mode: 'text' })).groups.flatMap((g) => g.hits.map((h) => h.uri));
  const ftsRows = (table: string) => (index.db.prepare(`SELECT count(*) AS n FROM ${table} WHERE source = 'specs/payments.md'`).get() as { n: number }).n;
  return { git, storage, index, file, body, hits, ftsRows };
}

describe('index sync after a commit', () => {
  it('replaces the full-text rows of a changed file on every edit (no stale and no duplicate rows)', async () => {
    const { index, body, hits, ftsRows } = await fixture();
    const before = { sections: ftsRows('fts_sections'), raw: ftsRows('fts_raw') };
    expect(before.sections).toBeGreaterThan(0);
    for (const word of ['zebras', 'quokkas', 'ocelots']) {
      await body(`Refunds are handled by ${word}.`);
      expect((await hits(word)).some((u) => u.startsWith('mandate://specs/payments'))).toBe(true);
      expect(ftsRows('fts_sections')).toBe(before.sections);
      expect(ftsRows('fts_raw')).toBe(before.raw);
    }
    expect(await hits('zebras')).toEqual([]);
    expect(await hits('quokkas')).toEqual([]);
    expect(await hits('gateway')).toEqual([]);
    expect((await hits('full text search')).some((u) => u.startsWith('mandate://specs/search'))).toBe(true);
    index.close();
  });

  it('reloads its rowids when another connection changed the index', async () => {
    const { index, file, body, hits, ftsRows } = await fixture();
    await body('Refunds are handled by zebras.');
    expect((await hits('zebras')).length).toBeGreaterThan(0);
    const n = ftsRows('fts_sections');
    // Another connection replaces the file's full-text rows (new rowids), as a second process indexing would.
    const other = new Database(file);
    other.exec("INSERT INTO fts_sections (uri, source, title, summary, body, symbols) SELECT uri, source, title, summary, 'walruses everywhere', symbols FROM fts_sections WHERE source = 'specs/payments.md'");
    other.close();
    expect(ftsRows('fts_sections')).toBe(n * 2);
    await body('Refunds are handled by ocelots.');
    expect((await hits('ocelots')).length).toBeGreaterThan(0);
    expect(ftsRows('fts_sections')).toBe(n);
    expect(await hits('walruses')).toEqual([]);
    expect(await hits('zebras')).toEqual([]);
    index.close();
  });

  it('a read that needs the index syncs at once; idle() flushes a sync still waiting for its debounce', async () => {
    const { git, index, body, hits } = await fixture();
    await body('Refunds are handled by zebras.');
    // Straight after the write (the debounced background sync has not run): the read syncs first.
    expect((await index.status()).upToDate).toBe(false);
    expect((await hits('zebras')).length).toBeGreaterThan(0);
    expect((await index.status()).upToDate).toBe(true);
    await body('Refunds are handled by quokkas.');
    await index.idle();
    const s = await index.status();
    expect(s.upToDate).toBe(true);
    expect(s.headCommit).toBe(await git.head());
    index.close();
  });

  it('documents carry the commit that last changed them, also the ones a later sync does not touch', async () => {
    const { git, index, body } = await fixture();
    const stamp = (id: string) => (index.db.prepare('SELECT updated_commit AS c FROM docs WHERE uri = ?').get(`mandate://specs/${id}`) as { c: string | null }).c;
    const searchCommit = stamp('search');
    expect(searchCommit).toBeTruthy();
    await body('Refunds are handled by zebras.');
    await index.idle();
    const c1 = await git.head();
    expect(stamp('payments')).toBe(c1);
    expect(stamp('search')).toBe(searchCommit);
    await body('Refunds are handled by quokkas.');
    await index.idle();
    expect(stamp('payments')).toBe(await git.head());
    expect(stamp('search')).toBe(searchCommit);
    index.close();
  });
});
