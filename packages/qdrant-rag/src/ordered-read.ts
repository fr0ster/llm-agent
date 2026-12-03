import {
  type CallOptions,
  compareOrderedKeys,
  orderedKey,
  type prepareOrderedRead,
  RagError,
  type RagOrderedReadPage,
  type RagOrderedReadParams,
  type RagScanRecord,
} from '@mcp-abap-adt/llm-agent';
import type { QdrantCondition, QdrantFilter } from './query-filter.js';
import {
  type QdrantCall,
  scroll,
  scrollFilter,
  toRecord,
} from './scan-delete.js';

const DATE = 'createdAt';
const dateRange = (range: {
  gt?: string;
  gte?: string;
  lt?: string;
  lte?: string;
}): QdrantCondition => ({ key: DATE, range });

/** Qdrant secondary order is point id, not the logical record id. Resolve
 * only the boundary timestamp group (and the undated tail) with a filtered
 * point-id scroll, retaining at most the caller's remaining page size. */
export async function orderedPage(
  call: QdrantCall,
  collection: string,
  params: RagOrderedReadParams,
  prepared: ReturnType<typeof prepareOrderedRead>,
  options?: CallOptions,
): Promise<RagOrderedReadPage> {
  const records: RagScanRecord[] = [];
  const base = scrollFilter(prepared.filter);
  if (prepared.identity)
    base.must?.push({
      key: 'ownerScope',
      match: { value: prepared.identity.ownerScope },
    });
  const matches = (record: RagScanRecord) => prepared.matches(record.metadata);
  const compare = (a: RagScanRecord, b: RagScanRecord) =>
    compareOrderedKeys(orderedKey(a), orderedKey(b), params.direction);
  const request = async (
    filter: QdrantFilter,
    limit: number,
    extra: object = {},
  ) => {
    if (options?.signal?.aborted) throw new RagError('Aborted', 'ABORTED');
    const page = await scroll(
      call,
      collection,
      { filter, limit, with_payload: true, ...extra },
      options?.signal,
      'QUERY_ERROR',
      true,
    );
    if (options?.signal?.aborted) throw new RagError('Aborted', 'ABORTED');
    return page;
  };

  const group = async (date: string | null) => {
    const remaining = params.limit - records.length;
    if (remaining === 0) return;
    const filter: QdrantFilter =
      date === null
        ? {
            ...base,
            must_not: [
              dateRange({
                gte: '0000-01-01T00:00:00.000Z',
                lte: '9999-12-31T23:59:59.999Z',
              }),
            ],
          }
        : { must: [...(base.must ?? []), dateRange({ gte: date, lte: date })] };
    const best: RagScanRecord[] = [];
    let offset: string | number | undefined;
    do {
      const page = await request(
        filter,
        remaining,
        offset === undefined ? {} : { offset },
      );
      for (const point of page.points) {
        const record = toRecord(point);
        const key = orderedKey(record);
        if (
          key.date !== date ||
          !matches(record) ||
          (prepared.after &&
            compareOrderedKeys(key, prepared.after, params.direction) <= 0)
        )
          continue;
        // Keep only the best remaining records, even for very large tie groups.
        let lo = 0;
        let hi = best.length;
        while (lo < hi) {
          const mid = Math.floor((lo + hi) / 2);
          if (compare(best[mid], record) < 0) lo = mid + 1;
          else hi = mid;
        }
        if (lo < remaining) {
          best.splice(lo, 0, record);
          if (best.length > remaining) best.pop();
        }
      }
      if (page.next !== undefined && page.next === offset)
        throw new RagError(
          'Non-progressing Qdrant scroll offset',
          'QUERY_ERROR',
        );
      offset = page.next;
    } while (offset !== undefined);
    for (const record of best) records.push(record);
  };

  let date = prepared.after?.date;
  if (date !== undefined) await group(date);
  if (date !== null) {
    while (records.length < params.limit) {
      const remaining = params.limit - records.length;
      const filter =
        date === undefined
          ? base
          : {
              must: [
                ...(base.must ?? []),
                dateRange(
                  params.direction === 'asc' ? { gt: date } : { lt: date },
                ),
              ],
            };
      const page = await request(filter, remaining, {
        order_by: { key: DATE, direction: params.direction },
      });
      const candidates = page.points.map(toRecord);
      if (candidates.length === 0) break;
      const boundary = orderedKey(candidates[candidates.length - 1]).date;
      if (boundary === null || boundary === date)
        throw new RagError('Invalid ordered scroll response', 'QUERY_ERROR');
      date = boundary;
      // Only groups before the boundary are guaranteed complete. If the
      // server returned fewer than requested, the boundary is complete too.
      const full = candidates.length === remaining;
      const complete = candidates
        .filter(
          (record) =>
            matches(record) && (!full || orderedKey(record).date !== boundary),
        )
        .sort(compare);
      for (const record of complete) records.push(record);
      if (!full) break;
      await group(boundary);
    }
    if (records.length < params.limit) await group(null);
  }
  const last = records[records.length - 1];
  return {
    records,
    ...(last && records.length === params.limit
      ? { nextCursor: prepared.cursor(orderedKey(last)) }
      : {}),
  };
}
