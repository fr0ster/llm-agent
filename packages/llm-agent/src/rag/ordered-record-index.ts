import {
  compareOrderedKeys,
  orderedKey,
  prepareOrderedRead,
  type RagOrderedKey,
  type RagOrderedReadPage,
  type RagOrderedReadParams,
} from '../interfaces/rag-ordered-read.js';
import type { RagScanRecord } from '../interfaces/rag-scan.js';
import {
  type CallOptions,
  RagError,
  type RagMetadata,
  type Result,
} from '../interfaces/types.js';

/** A write-maintained index; reads seek directly to the cursor, never sort the store. */
export class OrderedRecordIndex {
  private readonly dated: RagScanRecord[] = [];
  private readonly missing: RagScanRecord[] = [];

  remove(id: string): void {
    for (const entries of [this.dated, this.missing]) {
      const index = entries.findIndex((record) => record.id === id);
      if (index !== -1) entries.splice(index, 1);
    }
  }

  put(record: RagScanRecord): void {
    const copy = {
      id: record.metadata.id ?? record.id,
      text: record.text,
      metadata: { ...record.metadata },
    };
    this.remove(copy.id);
    const key = orderedKey(copy);
    const entries = key.date === null ? this.missing : this.dated;
    entries.splice(this.seek(entries, key, 'asc', false), 0, copy);
  }

  clear(): void {
    this.dated.length = 0;
    this.missing.length = 0;
  }

  private seek(
    entries: RagScanRecord[],
    key: RagOrderedKey,
    direction: 'asc' | 'desc',
    strict: boolean,
  ): number {
    let lo = 0;
    let hi = entries.length;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      const record =
        entries[direction === 'asc' ? mid : entries.length - mid - 1];
      const comparison = compareOrderedKeys(orderedKey(record), key, direction);
      if (comparison < 0 || (strict && comparison === 0)) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  read(
    store: string,
    inStore: (metadata: RagMetadata) => boolean,
    params: RagOrderedReadParams,
    options?: CallOptions,
  ): Result<RagOrderedReadPage, RagError> {
    try {
      const prepared = prepareOrderedRead(store, params, options);
      const records: RagScanRecord[] = [];
      if (!prepared.conflict) {
        for (const entries of [this.dated, this.missing]) {
          if (entries === this.dated && prepared.after?.date === null) continue;
          const start = prepared.after
            ? this.seek(entries, prepared.after, params.direction, true)
            : 0;
          for (let i = start; i < entries.length; i++) {
            const record =
              entries[params.direction === 'asc' ? i : entries.length - 1 - i];
            if (!inStore(record.metadata) || !prepared.matches(record.metadata))
              continue;
            if (records.length === params.limit)
              return {
                ok: true,
                value: {
                  records,
                  nextCursor: prepared.cursor(
                    orderedKey(records[records.length - 1]),
                  ),
                },
              };
            records.push({ ...record, metadata: { ...record.metadata } });
          }
        }
      }
      return { ok: true, value: { records } };
    } catch (error) {
      return {
        ok: false,
        error:
          error instanceof RagError
            ? error
            : new RagError(String(error), 'QUERY_ERROR'),
      };
    }
  }
}
