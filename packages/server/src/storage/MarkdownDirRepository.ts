import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { fileStamp } from './file-stamp.js';
import path from 'node:path';
import { Lru } from './lru.js';
import { GitBackedRepository, InvalidFileError, type BaseEntity, type RepositoryDeps } from './GitBackedRepository.js';

/** Converts between an entity and its file contents. `decode` throws on invalid files. */
export interface FileCodec<T> {
  decode(raw: string, id: string): T;
  encode(entity: T): string;
}

const DECODED_CACHE_SIZE = 2000;

/** One file per entity at `<dir>/<id>.md`; the codec decides the file format. */
export class MarkdownDirRepository<T extends BaseEntity> extends GitBackedRepository<T> {
  /** Decoded files by path + content hash: unchanged files are not re-parsed. Callers get a clone (they may mutate). */
  private readonly decoded = new Lru<string, T>(DECODED_CACHE_SIZE);
  /** File text (and its decoded entity) by id, valid while the file's stamp is unchanged (file-stamp.ts). */
  private readonly files = new Map<string, { stamp: string; raw: string; entity?: T }>();

  constructor(
    readonly dir: string,
    private readonly codec: FileCodec<T>,
    deps: RepositoryDeps<T>,
  ) {
    super(deps);
  }

  /** Repo-relative path of an entity's file. */
  pathOf(id: string): string {
    return `${this.dir}/${id}.md`;
  }

  private absPath(id: string): string {
    return path.join(this.git.dir, this.pathOf(id));
  }

  /** Every valid entity, sorted by id. Files that fail to parse are skipped (and logged). */
  async list(): Promise<T[]> {
    let files: string[];
    try {
      files = await readdir(path.join(this.git.dir, this.dir));
    } catch {
      return [];
    }
    const items: T[] = [];
    for (const f of files.sort()) {
      if (!f.endsWith('.md')) continue;
      try {
        const item = await this.read(f.slice(0, -3));
        if (item) items.push(item);
      } catch (err) {
        console.warn(`[mandate] skipping ${this.dir}/${f}: ${(err as Error).message}`);
      }
    }
    return items;
  }

  /** The stored file's text, or null when it does not exist. */
  async raw(id: string): Promise<string | null> {
    return (await this.file(id))?.raw ?? null;
  }

  /** The file as read now: from memory when its stamp says it did not change since the last read. */
  private async file(id: string): Promise<{ raw: string; entity?: T; stamp: string | null } | null> {
    const abs = this.absPath(id);
    const stamp = fileStamp(abs);
    const hit = this.files.get(id);
    if (stamp !== null && hit?.stamp === stamp) return hit;
    let raw: string;
    try {
      raw = await readFile(abs, 'utf8');
    } catch {
      this.files.delete(id);
      return null;
    }
    // Kept only when the file did not change while it was read (and is old enough for its stamp to be trusted).
    if (stamp !== null && fileStamp(abs) === stamp) {
      const entry = { stamp, raw };
      this.files.set(id, entry);
      return entry;
    }
    this.files.delete(id);
    return { raw, stamp: null };
  }

  protected override async exists(id: string): Promise<boolean> {
    return (await this.raw(id)) !== null;
  }

  protected async read(id: string): Promise<T | null> {
    const f = await this.file(id);
    if (f === null) return null;
    if (f.entity !== undefined) return structuredClone(f.entity);
    const raw = f.raw;
    const key = `${id}\0${createHash('sha1').update(raw).digest('base64')}`;
    let entity = this.decoded.get(key);
    if (entity === undefined) {
      try {
        entity = this.codec.decode(raw, id);
        this.decoded.set(key, entity);
      } catch (err) {
        const e = err as Error & { issues?: unknown };
        throw new InvalidFileError(`${this.pathOf(id)} is invalid: ${e.message}`, e.issues);
      }
    }
    if (f.stamp !== null) f.entity = entity;
    return structuredClone(entity);
  }

  protected async persist(entity: T): Promise<string[]> {
    await mkdir(path.join(this.git.dir, this.dir), { recursive: true });
    this.files.delete(entity.id);
    await writeFile(this.absPath(entity.id), this.codec.encode(entity), 'utf8');
    this.files.delete(entity.id);
    return [this.pathOf(entity.id)];
  }

  protected async erase(id: string): Promise<string[]> {
    this.files.delete(id);
    await rm(this.absPath(id));
    return [this.pathOf(id)];
  }
}
