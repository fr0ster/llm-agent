import { z } from 'zod';
import {
  matchesRagIdentity,
  ragIdentityFilter,
} from '../rag/identity-filter.js';
import { decodeListCursor, encodeListCursor } from '../rag/list-support.js';
import {
  assertScanFilter,
  matchesScanFilter,
  type RagScanFilter,
  type RagScanRecord,
} from './rag-scan.js';
import {
  type CallOptions,
  RagError,
  type RagMetadata,
  type Result,
} from './types.js';

/** Ordering uses canonical UTC ISO timestamps (Date.toISOString()). Missing values
 * follow dated records in both directions. Equal values use id in the requested
 * direction. Reads include expired records, like scan, and never return vectors.
 * Cursors are opaque and bound to the store, direction and effective scope.
 * Pages are not snapshots: concurrent writes can change subsequent pages. */
export interface RagOrderedReadParams {
  field: 'createdAt';
  direction: 'asc' | 'desc';
  /** Required positive integer; no library-defined default or cap. */
  limit: number;
  cursor?: string;
  filter?: RagScanFilter;
}

export interface RagOrderedReadPage {
  records: RagScanRecord[];
  /** Absent when complete; a full last page can have a cursor to an empty page. */
  nextCursor?: string;
}

/** Optional ordered read capability; caller identity and namespace always narrow the filter. */
export interface IRagOrderedReader {
  readOrdered(
    params: RagOrderedReadParams,
    options?: CallOptions,
  ): Promise<Result<RagOrderedReadPage, RagError>>;
}

export function isRagOrderedReader<T>(
  value: T,
): value is T & IRagOrderedReader {
  return (
    typeof value === 'object' &&
    value !== null &&
    'readOrdered' in value &&
    typeof value.readOrdered === 'function'
  );
}

export interface RagOrderedKey {
  date: string | null;
  id: string;
}

export function orderedKey(record: RagScanRecord): RagOrderedKey {
  return {
    date:
      typeof record.metadata.createdAt === 'string'
        ? record.metadata.createdAt
        : null,
    id: record.id,
  };
}

export function compareOrderedKeys(
  a: RagOrderedKey,
  b: RagOrderedKey,
  direction: RagOrderedReadParams['direction'],
): number {
  if (a.date === null && b.date !== null) return 1;
  if (a.date !== null && b.date === null) return -1;
  const cmp =
    a.date !== b.date
      ? Buffer.compare(Buffer.from(a.date ?? ''), Buffer.from(b.date ?? ''))
      : Buffer.compare(Buffer.from(a.id), Buffer.from(b.id));
  return direction === 'asc' ? cmp : -cmp;
}

const keySchema = z.object({ date: z.string().nullable(), id: z.string() });
const invalid = () =>
  new RagError('Invalid ordered read parameters or cursor', 'INVALID_ARGUMENT');

export function prepareOrderedRead(
  store: string,
  params: RagOrderedReadParams,
  options?: CallOptions,
) {
  if (options?.signal?.aborted) throw new RagError('Aborted', 'ABORTED');
  if (
    params?.field !== 'createdAt' ||
    !['asc', 'desc'].includes(params.direction) ||
    !Number.isSafeInteger(params.limit) ||
    params.limit <= 0 ||
    (params.cursor !== undefined && typeof params.cursor !== 'string')
  )
    throw invalid();
  const valid = assertScanFilter(params.filter);
  if (!valid.ok) throw valid.error;
  const scopeValid = assertScanFilter(options?.ragFilter);
  if (!scopeValid.ok) throw scopeValid.error;
  const identity = ragIdentityFilter(options);
  const filter: RagScanFilter = {};
  let conflict = false;
  for (const key of ['sessionId', 'userId', 'namespace'] as const) {
    const requested = params.filter?.[key];
    const bound =
      key === 'namespace' ? options?.ragFilter?.namespace : identity?.[key];
    if (requested !== undefined && bound !== undefined && requested !== bound)
      conflict = true;
    filter[key] = bound ?? requested;
  }
  const scope = `${JSON.stringify([
    'ordered:v1',
    store,
    params.direction,
    filter,
    identity?.ownerScope,
    conflict,
  ])}:`;
  let after: RagOrderedKey | undefined;
  if (params.cursor !== undefined) {
    try {
      const parsed = keySchema.safeParse(
        JSON.parse(decodeListCursor(scope, params.cursor)),
      );
      if (!parsed.success) throw invalid();
      after = parsed.data;
    } catch {
      throw invalid();
    }
  }
  return {
    filter,
    identity,
    conflict,
    after,
    matches: (metadata: RagMetadata) =>
      matchesScanFilter(metadata, filter) &&
      matchesRagIdentity(metadata, identity),
    cursor: (key: RagOrderedKey) =>
      encodeListCursor(scope, JSON.stringify(key)),
  };
}
