/** Stored files are read again only when their stamp changed: every write, hand edit and removal is seen by the next read. */
import { execFileSync } from 'node:child_process';
import { readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { createSpecSchema } from '@mandate/shared';
import { createStorage } from '../src/storage/index.js';
import { cleanupTempDirs, newStore, tempDir } from './helpers.js';

afterAll(cleanupTempDirs);

const spec = (title: string, body = 'x') => createSpecSchema.parse({ title, sections: [{ id: 's1', title: 'One', body }] });

/** Make a file look old (its stamp is trusted only when it was not modified in the last seconds). */
const age = (file: string) => {
  const t = new Date(Date.now() - 60_000);
  utimesSync(file, t, t);
};

describe('stored files by stamp', () => {
  async function fixture() {
    const root = await tempDir();
    const g = await newStore(path.join(root, 'repo'));
    return { g, storage: createStorage(g) };
  }

  it('a document: our write, a hand edit and a same-size hand edit of an old file are each seen by the next read', async () => {
    const { g, storage } = await fixture();
    const a = await storage.specs.create(spec('Alpha'));
    const file = path.join(g.dir, 'specs', `${a.id}.md`);
    expect((await storage.specs.get(a.id)).title).toBe('Alpha');
    await storage.specs.update(a.id, { title: 'Beta' });
    expect((await storage.specs.get(a.id)).title).toBe('Beta');
    expect((await storage.specs.list()).map((s) => s.title)).toEqual(['Beta']);
    // Hand edit right after a read.
    writeFileSync(file, readFileSync(file, 'utf8').replace('Beta', 'Gamma'));
    expect((await storage.specs.get(a.id)).title).toBe('Gamma');
    // An old file is served from memory (no read) ...
    age(file);
    expect((await storage.specs.get(a.id)).title).toBe('Gamma');
    const raw1 = await storage.specs.raw(a.id);
    expect(await storage.specs.raw(a.id)).toBe(raw1);
    // ... until it changes: same size, and the modification time put back.
    const before = statSync(file);
    writeFileSync(file, readFileSync(file, 'utf8').replace('Gamma', 'Delta'));
    utimesSync(file, before.atime, before.mtime);
    expect(statSync(file).size).toBe(before.size);
    expect((await storage.specs.get(a.id)).title).toBe('Delta');
    expect((await storage.specs.list()).map((s) => s.title)).toEqual(['Delta']);
  });

  it('a document read is a private copy', async () => {
    const { g, storage } = await fixture();
    const a = await storage.specs.create(spec('Alpha'));
    age(path.join(g.dir, 'specs', `${a.id}.md`));
    const one = await storage.specs.get(a.id);
    one.title = 'mutated';
    one.sections[0]!.body = 'mutated';
    const two = await storage.specs.get(a.id);
    expect(two.title).toBe('Alpha');
    expect(two.sections[0]!.body).toBe('x');
    // Listed entities are shared per generation and frozen (storage/index.ts); the array is the caller's own.
    const listed = await storage.specs.list();
    expect(() => (listed[0]!.sections.length = 0)).toThrow(TypeError);
    listed.length = 0;
    expect((await storage.specs.list())[0]!.sections.length).toBe(1);
  });

  it('a new and a removed file show in the next list', async () => {
    const { g, storage } = await fixture();
    const a = await storage.specs.create(spec('Alpha'));
    const file = path.join(g.dir, 'specs', `${a.id}.md`);
    writeFileSync(path.join(g.dir, 'specs', 'copy.md'), readFileSync(file, 'utf8').replace('Alpha', 'Copy'));
    expect((await storage.specs.list()).map((s) => s.id).sort()).toEqual([a.id, 'copy'].sort());
    execFileSync('rm', [path.join(g.dir, 'specs', 'copy.md')]);
    expect((await storage.specs.list()).map((s) => s.id)).toEqual([a.id]);
    await expect(storage.specs.get('copy')).rejects.toThrow(/not found/);
  });

  it('a jsonl store: writes, hand edits and unparsable lines', async () => {
    const { g, storage } = await fixture();
    const s = await storage.specs.create(spec('Alpha'));
    const fb = await storage.feedbackService.create({ targets: [`mandate://specs/${s.id}/sections/s1`], kind: 'question', body: 'First request' } as never, { agent: 'tester' });
    const file = path.join(g.dir, 'feedback.jsonl');
    expect((await storage.feedback.list()).map((f) => f.id)).toEqual([fb.id]);
    const got = await storage.feedback.get(fb.id);
    (got as { body: string }).body = 'mutated';
    expect((await storage.feedback.list())[0]!.body).toBe('First request');
    // A hand edit, also of an old file whose size and modification time do not change.
    age(file);
    expect((await storage.feedback.list())[0]!.body).toBe('First request');
    const before = statSync(file);
    writeFileSync(file, readFileSync(file, 'utf8').replace('First request', 'Other request'));
    utimesSync(file, before.atime, before.mtime);
    expect((await storage.feedback.list())[0]!.body).toBe('Other request');
    // An unparsable line is kept verbatim by the next write.
    writeFileSync(file, `${readFileSync(file, 'utf8')}{not json\n`);
    expect((await storage.feedback.list()).length).toBe(1);
    await storage.feedbackService.create({ targets: [`mandate://specs/${s.id}/sections/s1`], kind: 'question', body: 'Second request' } as never, { agent: 'tester' });
    expect(readFileSync(file, 'utf8')).toContain('{not json');
    expect((await storage.feedback.list()).map((f) => f.body)).toEqual(['Other request', 'Second request']);
  });
});

