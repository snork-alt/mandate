/** Change tags of history entries are kept per commit and file across restarts (they never change), in one batch. */
import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { createSpecSchema } from '@mandate/shared';
import { SqliteEventStore } from '../src/events/persist.js';
import { scanFormats } from '../src/storage/codecs.js';
import { HISTORY_TAGS_VERSION } from '../src/storage/history.js';
import { createStorage } from '../src/storage/index.js';
import { cleanupTempDirs, newStore, tempDir } from './helpers.js';

afterAll(cleanupTempDirs);

describe('history change tags', () => {
  it('are computed once, stored, and read back by a new process instead of parsing the history again', async () => {
    const root = await tempDir();
    const git = await newStore(path.join(root, 'repo'));
    const file = path.join(root, 'tags.sqlite');
    const open = () => {
      const storage = createStorage(git);
      const store = new SqliteEventStore(file, 1000, HISTORY_TAGS_VERSION);
      storage.history.tagStore = store as never;
      return { storage, store };
    };
    const a = open();
    const spec = await a.storage.specs.create(createSpecSchema.parse({ title: 'Alpha', sections: [{ id: 's1', title: 'One', body: 'x' }] }));
    await a.storage.specs.update(spec.id, { sections: [{ id: 's1', title: 'One', body: 'changed text' }] as never });
    await a.storage.specs.update(spec.id, { category: 'payments' } as never);
    const p = a.storage.specs.pathOf(spec.id);
    const first = await a.storage.history.log(p);
    expect(first.map((e) => e.changes)).toEqual([['metadata'], ['text'], ['text']]);
    a.storage.history.flushTags();
    a.store.close();

    // A restart: same tags, nothing parsed.
    const b = open();
    const parse = vi.spyOn(scanFormats.specs, 'parse');
    const again = await b.storage.history.log(p);
    expect(again.map((e) => e.changes)).toEqual(first.map((e) => e.changes));
    expect(parse).not.toHaveBeenCalled();
    // A new commit is classified (and only that one).
    await b.storage.specs.update(spec.id, { sections: [{ id: 's1', title: 'One', body: 'changed again' }] as never });
    const more = await b.storage.history.log(p);
    expect(more.map((e) => e.changes)).toEqual([['text'], ['metadata'], ['text'], ['text']]);
    parse.mockRestore();
    b.storage.history.flushTags();
    b.store.close();

    // Tags of another version of the classifier are ignored.
    const storage = createStorage(git);
    const old = new SqliteEventStore(file, 1000, HISTORY_TAGS_VERSION + 1);
    storage.history.tagStore = old as never;
    expect((await storage.history.log(p)).map((e) => e.changes)).toEqual(more.map((e) => e.changes));
    storage.history.flushTags();
    old.close();
  });

  it('a store that fails never fails a read', async () => {
    const root = await tempDir();
    const git = await newStore(path.join(root, 'repo'));
    const storage = createStorage(git);
    storage.history.tagStore = {
      get() {
        throw new Error('closed');
      },
      set() {
        throw new Error('closed');
      },
    };
    const spec = await storage.specs.create(createSpecSchema.parse({ title: 'Alpha', sections: [{ id: 's1', title: 'One', body: 'x' }] }));
    expect((await storage.history.log(storage.specs.pathOf(spec.id))).map((e) => e.changes)).toEqual([['text']]);
    storage.history.flushTags();
  });
});
