import { statSync } from 'node:fs';

/**
 * How long after its last modification a file's stamp is not trusted. Two writes inside one timestamp tick of the
 * file system (up to 1-2 s on coarse ones) can leave the same size and times; like git's "racily clean" rule, a file
 * modified this recently is read again instead.
 */
const RACY_MS = 2_500;

/**
 * Identity of a file's current content without reading it: inode, size, modification and change times. Null when the
 * file does not exist, or was modified too recently for the stamp to prove anything (callers then read the file).
 */
export function fileStamp(abs: string, now = Date.now()): string | null {
  try {
    const st = statSync(abs, { bigint: true });
    const mtimeMs = Number(st.mtimeNs / 1_000_000n);
    if (now - mtimeMs < RACY_MS) return null;
    return `${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
  } catch {
    return null;
  }
}
