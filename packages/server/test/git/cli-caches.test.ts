/** The git CLI store without a git process per read: HEAD from the ref files, log per HEAD, file history from one `git log`. */
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { CliGitStore } from '../../src/git/CliGitStore.js';
import { EsGitStore } from '../../src/git/EsGitStore.js';
import { cleanupTempDirs, tempDir } from '../helpers.js';

afterAll(cleanupTempDirs);

const AUTHOR = { name: 'Test', email: 'test@example.com' };
const git = (dir: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=Outside', '-c', 'user.email=outside@example.com', '-c', 'commit.gpgSign=false', ...args], { cwd: dir, encoding: 'utf8' }).trim();
const put = (dir: string, file: string, text: string) => {
  mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  writeFileSync(path.join(dir, file), text);
};

async function cliRepo(): Promise<{ dir: string; store: CliGitStore }> {
  const dir = path.join(await tempDir(), 'repo');
  const store = new CliGitStore({ dir, author: AUTHOR });
  await store.openOrCreate();
  return { dir, store };
}

describe('CliGitStore: HEAD without a git process per call', () => {
  it('follows our commits, outside commits, a reset and a branch switch', async () => {
    const { dir, store } = await cliRepo();
    expect(await store.head()).toBeNull();
    put(dir, 'specs/a.md', 'one');
    const c1 = await store.commit(['specs/a.md'], 'one');
    expect(await store.head()).toBe(c1);
    expect(await store.resolveCommit('HEAD')).toBe(c1);
    // An outside commit (another process in the same clone).
    put(dir, 'specs/a.md', 'two');
    git(dir, 'commit', '-qam', 'outside');
    const c2 = git(dir, 'rev-parse', 'HEAD');
    expect(c2).not.toBe(c1);
    expect(await store.head()).toBe(c2);
    // Packing the refs moves the branch into packed-refs: same HEAD.
    git(dir, 'pack-refs', '--all');
    expect(await store.head()).toBe(c2);
    git(dir, 'reset', '-q', '--hard', c1!);
    expect(await store.head()).toBe(c1);
    git(dir, 'checkout', '-q', '-b', 'side');
    put(dir, 'specs/b.md', 'side');
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'side');
    expect(await store.head()).toBe(git(dir, 'rev-parse', 'HEAD'));
    git(dir, 'checkout', '-q', '--detach', c1!);
    expect(await store.head()).toBe(c1);
  });

  it('answers repeated calls from memory', async () => {
    const { dir, store } = await cliRepo();
    put(dir, 'specs/a.md', 'one');
    await store.commit(['specs/a.md'], 'one');
    const run = vi.spyOn(store as unknown as { git: (...a: unknown[]) => Promise<unknown> }, 'git');
    await store.head();
    const n = run.mock.calls.length;
    for (let i = 0; i < 20; i++) await store.head();
    expect(run.mock.calls.length).toBe(n);
    run.mockRestore();
  });

  it('log is cached per HEAD, handed out as copies, and follows new commits', async () => {
    const { dir, store } = await cliRepo();
    put(dir, 'specs/a.md', 'one');
    await store.commit(['specs/a.md'], 'one');
    const first = await store.log(10);
    first[0]!.message = 'mutated';
    first.pop();
    expect((await store.log(10)).map((c) => c.message)).toEqual(['one']);
    put(dir, 'specs/a.md', 'two');
    await store.commit(['specs/a.md'], 'two');
    expect((await store.log(10)).map((c) => c.message)).toEqual(['two', 'one']);
    put(dir, 'specs/a.md', 'three');
    git(dir, 'commit', '-qam', 'outside');
    expect((await store.log(10)).map((c) => c.message.trim())).toEqual(['outside', 'two', 'one']);
    expect((await store.log(1)).length).toBe(1);
  });
});

describe('CliGitStore: fileHistory from one git log', () => {
  /** A history with adds, edits, deletes, a subdirectory, a mode-only change, a merge and files outside the directories. */
  async function history(): Promise<{ dir: string; store: CliGitStore }> {
    const { dir, store } = await cliRepo();
    const commit = async (files: Record<string, string | null>, message: string) => {
      for (const [f, text] of Object.entries(files)) {
        if (text === null) git(dir, 'rm', '-q', '--cached', f);
        else put(dir, f, text);
      }
      if (Object.values(files).includes(null)) for (const [f, t] of Object.entries(files)) if (t === null) execFileSync('rm', [path.join(dir, f)]);
      return store.commit(Object.keys(files), message);
    };
    await commit({ 'specs/a.md': 'a1', 'specs/b.md': 'b1', 'standards/s.md': 's1', 'README.md': 'r' }, 'c1');
    await commit({ 'specs/a.md': 'a2', 'specs/img/x.png': 'png1' }, 'c2');
    await commit({ 'README.md': 'r2' }, 'c3: nothing in the directories');
    await commit({ 'specs/b.md': null, 'specs/img/x.png': 'png2' }, 'c4');
    git(dir, 'update-index', '--chmod=+x', 'specs/a.md');
    git(dir, 'commit', '-qm', 'c5: mode only');
    // A side branch merged with a merge commit: the first-parent diff of the merge carries its changes.
    const main = git(dir, 'rev-parse', '--abbrev-ref', 'HEAD');
    git(dir, 'checkout', '-q', '-b', 'side');
    put(dir, 'standards/t.md', 't1');
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'side: t');
    git(dir, 'checkout', '-q', main);
    await commit({ 'specs/c.md': 'c1' }, 'c6');
    git(dir, 'merge', '-q', '--no-ff', '-m', 'merge side', 'side');
    await commit({ 'specs/b.md': 'b again' }, 'c8');
    return { dir, store };
  }
  const dump = (m: Map<string, { id: string }[]>) => [...m].map(([p, l]) => [p, l.map((c) => c.id)]);

  it('gives the same history as the tree walk of the embedded backend', async () => {
    const { dir, store } = await history();
    const es = new EsGitStore({ dir, author: AUTHOR });
    await es.open();
    for (const dirs of [['specs', 'standards'], ['specs'], ['standards'], ['audits'], ['standards', 'specs']]) {
      const fresh = new CliGitStore({ dir, author: AUTHOR });
      await fresh.open();
      expect(dump(await fresh.fileHistory(dirs)), dirs.join(',')).toEqual(dump(await es.fileHistory(dirs)));
      // A subset of a cached set at the same HEAD is derived from it.
      expect(dump(await store.fileHistory(dirs)), dirs.join(',')).toEqual(dump(await es.fileHistory(dirs)));
    }
    const h = await store.fileHistory(['specs', 'standards']);
    expect(h.get('specs/a.md')!.map((c) => c.message)).toEqual(['c2', 'c1']); // not the mode-only commit
    expect(h.get('specs/img')!.map((c) => c.message)).toEqual(['c4', 'c2']);
    expect(h.get('specs/b.md')!.map((c) => c.message)).toEqual(['c8', 'c4', 'c1']);
    expect(h.get('standards/t.md')!.map((c) => c.message.trim())).toEqual(['merge side']);
  });

  it('extends a cached history by the new commits only, and walks again after a reset', async () => {
    const { dir, store } = await history();
    const dirs = ['specs', 'standards'];
    await store.fileHistory(dirs);
    const run = vi.spyOn(store as unknown as { git: (a: string[]) => Promise<unknown> }, 'git');
    put(dir, 'specs/a.md', 'a3');
    const c = await store.commit(['specs/a.md'], 'c9');
    const h = await store.fileHistory(dirs);
    expect(h.get('specs/a.md')!.map((x) => x.id)[0]).toBe(c);
    expect(run.mock.calls.some((a) => a[0][0] === 'log')).toBe(false);
    // An outside commit is seen as well.
    put(dir, 'standards/s.md', 's2');
    git(dir, 'commit', '-qam', 'outside');
    expect((await store.fileHistory(dirs)).get('standards/s.md')!.map((x) => x.message.trim())).toEqual(['outside', 'c1']);
    git(dir, 'reset', '-q', '--hard', 'HEAD~2');
    const es = new EsGitStore({ dir, author: AUTHOR });
    await es.open();
    expect(dump(await store.fileHistory(dirs))).toEqual(dump(await es.fileHistory(dirs)));
    run.mockRestore();
  });

  it('concurrent first calls share one walk', async () => {
    const { store } = await history();
    const fresh = new CliGitStore({ dir: store.dir, author: AUTHOR });
    await fresh.open();
    const run = vi.spyOn(fresh as unknown as { git: (a: string[]) => Promise<unknown> }, 'git');
    const all = await Promise.all(Array.from({ length: 8 }, () => fresh.fileHistory(['specs'])));
    expect(new Set(all).size).toBe(1);
    expect(run.mock.calls.filter((a) => a[0][0] === 'log').length).toBe(1);
    run.mockRestore();
  });
});

describe('CliGitStore: a push does not hold up commits', () => {
  it('commits complete while a push is on the network; a pull still merges with commits excluded', async () => {
    const root = await tempDir();
    const bare = path.join(root, 'remote.git');
    execFileSync('git', ['init', '--quiet', '--bare', '--initial-branch=main', bare]);
    const dir = path.join(root, 'repo');
    const store = new CliGitStore({ dir, author: AUTHOR, remote: { url: bare, branch: 'main' } as never });
    await store.openOrCreate();
    put(dir, 'specs/a.md', 'one');
    const c1 = await store.commit(['specs/a.md'], 'one');
    // A slow network: the push process starts only when released.
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const real = (store as unknown as { git: (a: string[], o?: unknown) => Promise<unknown> }).git.bind(store);
    const run = vi.spyOn(store as unknown as { git: (a: string[], o?: unknown) => Promise<unknown> }, 'git').mockImplementation(async (a, o) => {
      if (a[0] === 'push') await gate;
      return real(a, o);
    });
    let pushed = false;
    const push = store.push().then(() => (pushed = true));
    put(dir, 'specs/a.md', 'two');
    const c2 = await store.commit(['specs/a.md'], 'two');
    expect(c2).toBeTruthy();
    expect(pushed).toBe(false);
    expect(await store.head()).toBe(c2);
    release();
    await push;
    run.mockRestore();
    const remoteHead = () => git(bare, 'rev-parse', 'refs/heads/main');
    expect([c1, c2]).toContain(remoteHead());
    await store.push();
    expect(remoteHead()).toBe(c2);
    // Someone else pushes; our pull merges it.
    const other = path.join(root, 'other');
    execFileSync('git', ['clone', '--quiet', bare, other]);
    put(other, 'specs/b.md', 'theirs');
    git(other, 'add', '.');
    git(other, 'commit', '-qm', 'theirs');
    git(other, 'push', '-q', 'origin', 'HEAD:main');
    expect(await store.pull()).toBe(true);
    expect(await store.head()).toBe(remoteHead());
    expect(await store.pull()).toBe(false);
  });
});
