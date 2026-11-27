import { createDefaultRegistry, tldrWarnings, createDocFormat, type DocFormat } from '@mandate/doc';
import type { z } from 'zod';
import {
  specFrontmatterSchema,
  specSchema,
  standardFrontmatterSchema,
  standardSchema,
  componentFrontmatterSchema,
  componentSchema,
  auditFrontmatterSchema,
  auditSchema,
  workOrderFrontmatterSchema,
  workOrderDocSchema,
  type StoredWorkOrderDoc,
  type StoredAudit,
  type StoredComponent,
  type StoredSpec,
  type StoredStandard,
} from '@mandate/shared';
import { createHash } from 'node:crypto';
import type { FileCodec } from './MarkdownDirRepository.js';
import { deepFreeze } from './state.js';

/** Source text the parse memo of a format may hold (parsed documents are a few times that in memory). */
const PARSE_MEMO_CHARS = 12 * 1024 * 1024;
/** The same for a walk over a file's history: neighbouring versions only. */
const SCAN_MEMO_CHARS = 1024 * 1024;

/**
 * Parsing a document (YAML frontmatter, sections, fences) is the most expensive step of every read, and the same text
 * is parsed again and again: the stored file, the same file at every commit that did not change it, the index, diffs.
 * `parse` and `inspect` of a memoized format parse each distinct text once; the result is shared and deep-frozen
 * (read-only: copy before changing anything). Least recently used texts are dropped beyond the budget.
 */
export function memoizedFormat<F, FIn>(format: DocFormat<F, FIn>, budgetChars = PARSE_MEMO_CHARS): DocFormat<F, FIn> {
  type Entry = { size: number; doc?: ReturnType<DocFormat<F, FIn>['parse']>; inspected?: ReturnType<DocFormat<F, FIn>['inspect']> };
  const entries = new Map<string, Entry>();
  let chars = 0;
  const entry = (md: string): Entry => {
    const key = createHash('sha1').update(md).digest('base64');
    let e = entries.get(key);
    if (e) entries.delete(key);
    else {
      e = { size: md.length };
      chars += e.size;
    }
    entries.set(key, e);
    while (chars > budgetChars && entries.size > 1) {
      const [oldest, v] = entries.entries().next().value!;
      entries.delete(oldest);
      chars -= v.size;
    }
    return e;
  };
  const memo: DocFormat<F, FIn> = Object.create(format);
  memo.parse = (md) => {
    const e = entry(md);
    return (e.doc ??= deepFreeze(format.parse(md)));
  };
  memo.inspect = (md) => {
    const e = entry(md);
    return (e.inspected ??= deepFreeze(format.inspect(md)));
  };
  return memo;
}

/**
 * Section types the server accepts. Register additional types here
 * (see README, "Adding a section type").
 */
export const sectionTypes = createDefaultRegistry();

/** Structured documents (frontmatter + `<!-- @section -->` blocks) for specs and standards. */
const specRaw = createDocFormat(specFrontmatterSchema, { registry: sectionTypes, docWarnings: tldrWarnings });
export const specFormat = memoizedFormat(specRaw);
const standardRaw = createDocFormat(standardFrontmatterSchema, { registry: sectionTypes, docWarnings: tldrWarnings });
export const standardFormat = memoizedFormat(standardRaw);
const componentRaw = createDocFormat(componentFrontmatterSchema, { registry: sectionTypes, docWarnings: tldrWarnings });
export const componentFormat = memoizedFormat(componentRaw);
/** Audit reports (`audits/<id>.md`): an overview plus one `audit-item` section per checklist item. */
const auditRaw = createDocFormat(auditFrontmatterSchema, { registry: sectionTypes });
export const auditFormat = memoizedFormat(auditRaw);
/** Work orders (`work-orders/<id>.md`): plan, one `wo-section` per targeted spec section, reconciliation, outcome. */
const workOrderRaw = createDocFormat(workOrderFrontmatterSchema, { registry: sectionTypes });
export const workOrderFormat = memoizedFormat(workOrderRaw);

/**
 * The formats for a walk over every version of a file (history change tags, the changes of a commit): the walk parses
 * each version once (a small memo covers the neighbouring versions a diff compares) and its hundreds of old versions
 * stay out of the memo the live documents and the pinned versions are served from.
 */
export const scanFormats = {
  specs: memoizedFormat(specRaw, SCAN_MEMO_CHARS),
  standards: memoizedFormat(standardRaw, SCAN_MEMO_CHARS),
  components: memoizedFormat(componentRaw, SCAN_MEMO_CHARS),
  audits: memoizedFormat(auditRaw, SCAN_MEMO_CHARS),
  'work-orders': memoizedFormat(workOrderRaw, SCAN_MEMO_CHARS),
};

/** File codec for any sectioned document kind: frontmatter + sections, id from the file name. */
function docCodec<T extends { id: string; sections: unknown[] }, F, FIn>(
  format: DocFormat<F, FIn>,
  schema: z.ZodType<T>,
): FileCodec<T> {
  return {
    decode(raw, id) {
      const doc = format.parse(raw);
      return schema.parse({ ...doc.frontmatter, id, sections: doc.sections });
    },
    encode(entity) {
      const { id: _id, sections, ...frontmatter } = entity;
      return format.serialize({ frontmatter: frontmatter as unknown as FIn, sections: sections as never });
    },
  };
}

export const specCodec: FileCodec<StoredSpec> = docCodec(specFormat, specSchema);
export const standardCodec: FileCodec<StoredStandard> = docCodec(standardFormat, standardSchema);
export const componentCodec: FileCodec<StoredComponent> = docCodec(componentFormat, componentSchema);
export const auditCodec: FileCodec<StoredAudit> = docCodec(auditFormat, auditSchema);
export const workOrderCodec: FileCodec<StoredWorkOrderDoc> = docCodec(workOrderFormat, workOrderDocSchema as never);
