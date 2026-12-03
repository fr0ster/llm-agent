import { randomUUID as listStoreId, randomUUID } from 'node:crypto';
import { contextExceededError } from '../errors/terminal-run-error.js';
import type { IQueryEmbedding } from '../interfaces/query-embedding.js';
import type {
  IRag,
  IRagBackendWriter,
  RagListPage,
  RagListParams,
} from '../interfaces/rag.js';
import type {
  IRagOrderedReader,
  RagOrderedReadPage,
  RagOrderedReadParams,
} from '../interfaces/rag-ordered-read.js';
import {
  assertNonEmptyFilter,
  type IRagFilteredDeleter,
  type IRagScanner,
  matchesScanFilter,
  type RagScanFilter,
  type RagScanPage,
} from '../interfaces/rag-scan.js';
import type {
  CallOptions,
  RagMetadata,
  RagResult,
  Result,
} from '../interfaces/types.js';
import { RagError } from '../interfaces/types.js';
import {
  matchesRagIdentity,
  ragIdentityFilter,
  tagRagMetadata,
} from './identity-filter.js';
import { listKeyedPage } from './list-support.js';
import { OrderedRecordIndex } from './ordered-record-index.js';
import type { IDocumentEnricher, IQueryPreprocessor } from './preprocessor.js';
import { scanKeyedPage } from './scan-support.js';
import { tokenizeSearchText } from './tokenizer.js';

// ---------------------------------------------------------------------------
// Private helpers
// ---------------------------------------------------------------------------

function tokenize(text: string): string[] {
  return tokenizeSearchText(text);
}

function embed(text: string): Map<string, number> {
  const tokens = tokenize(text);
  const freq = new Map<string, number>();
  for (const t of tokens) freq.set(t, (freq.get(t) ?? 0) + 1);
  const norm = Math.sqrt([...freq.values()].reduce((s, v) => s + v * v, 0));
  if (norm === 0) return freq;
  for (const [k, v] of freq) freq.set(k, v / norm);
  return freq;
}

function cosineSimilarity(
  a: Map<string, number>,
  b: Map<string, number>,
): number {
  let dot = 0;
  for (const [term, wa] of a) {
    const wb = b.get(term);
    if (wb !== undefined) dot += wa * wb;
  }
  return dot; // both are unit vectors → dot = cosine
}

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

export interface InMemoryRagConfig {
  /** Cosine similarity above which an upsert without an id updates an existing
   *  record without an id (a record with an id is replaced only by the same id).
   *  Default: 0.92 */
  dedupThreshold?: number;
  /** Namespace for this store. Records with different namespace are invisible to query. */
  namespace?: string;
  /** Query preprocessors (translate, expand, etc.). Applied in order before embedding. */
  queryPreprocessors?: IQueryPreprocessor[];
  /** Document enrichers. Applied in order before embedding on upsert. */
  documentEnrichers?: IDocumentEnricher[];
}

// ---------------------------------------------------------------------------
// Internal record
// ---------------------------------------------------------------------------

interface StoredRecord {
  /** Monotonically increasing insertion key — the stable scan cursor. */
  key: number;
  id: string;
  text: string;
  embedding: Map<string, number>;
  metadata: RagMetadata;
}

// ---------------------------------------------------------------------------
// InMemoryRag
// ---------------------------------------------------------------------------

export class InMemoryRag
  implements IRag, IRagScanner, IRagFilteredDeleter, IRagOrderedReader
{
  private readonly ordered = new OrderedRecordIndex();
  private readonly listStore = listStoreId();
  private records: StoredRecord[] = [];
  private nextKey = 0;
  private readonly dedupThreshold: number;
  private readonly namespace?: string;
  private readonly queryPreprocessors: IQueryPreprocessor[];
  private readonly documentEnrichers: IDocumentEnricher[];

  constructor(config?: InMemoryRagConfig) {
    this.dedupThreshold = config?.dedupThreshold ?? 0.92;
    this.namespace = config?.namespace;
    this.queryPreprocessors = config?.queryPreprocessors ?? [];
    this.documentEnrichers = config?.documentEnrichers ?? [];
  }

  async upsert(
    text: string,
    metadata: RagMetadata,
    options?: CallOptions,
  ): Promise<Result<void, RagError>> {
    if (options?.signal?.aborted) {
      return { ok: false, error: new RagError('Aborted', 'ABORTED') };
    }

    metadata = tagRagMetadata(metadata);
    if (metadata.ownerScope === 'invalid')
      return {
        ok: false,
        error: new RagError(
          'Conflicting owner scope and identity keys',
          'INVALID_ARGUMENT',
        ),
      };
    let enrichedText = text;
    try {
      for (const enricher of this.documentEnrichers) {
        const eResult = await enricher.enrich(enrichedText, options);
        if (eResult.ok) enrichedText = eResult.value;
        else {
          const terminal = contextExceededError(eResult.error);
          if (terminal) return { ok: false, error: terminal };
        }
      }
    } catch (error) {
      const terminal = contextExceededError(error);
      if (terminal) return { ok: false, error: terminal };
      throw error;
    }

    const embedding = embed(enrichedText);
    const effectiveNamespace = metadata.namespace ?? this.namespace;
    const resolvedMetadata: RagMetadata = {
      ...metadata,
      namespace: effectiveNamespace,
    };

    // Generated IDs remain reserved while their anonymous record exists.
    if (
      this.records.some(
        (r) => r.metadata.id === undefined && r.id === metadata.id,
      )
    )
      return {
        ok: false,
        error: new RagError(
          'ID belongs to an anonymous record',
          'INVALID_ARGUMENT',
        ),
      };

    // Idempotent upsert: if metadata.id matches, replace in-place
    if (metadata.id) {
      const idx = this.records.findIndex((r) => r.metadata.id === metadata.id);
      if (idx !== -1) {
        const merged = tagRagMetadata({
          ...this.records[idx].metadata,
          ...resolvedMetadata,
        });
        if (merged.ownerScope === 'invalid')
          return {
            ok: false,
            error: new RagError(
              'Conflicting owner scope and identity keys',
              'INVALID_ARGUMENT',
            ),
          };
        this.records[idx].text = enrichedText;
        this.records[idx].embedding = embedding;
        this.records[idx].metadata = merged;
        this.ordered.put(this.records[idx]);
        return { ok: true, value: undefined };
      }
    }

    // Similarity dedup only between records written WITHOUT an id: a record
    // with an id is replaced only by the same id (above). Merging on
    // similarity alone let a near-identical tool record overwrite another
    // tool's record (ReadFunctionInclude vanished under ReadFunctionGroup).
    const candidates = metadata.id
      ? []
      : this.records.filter(
          (r) =>
            !r.metadata.id &&
            (this.namespace === undefined ||
              r.metadata.namespace === this.namespace),
        );

    // Find record with cosine similarity >= dedupThreshold
    let dupRecord: StoredRecord | undefined;
    for (const r of candidates) {
      if (
        tagRagMetadata({ ...r.metadata, ...resolvedMetadata }).ownerScope !==
          'invalid' &&
        cosineSimilarity(embedding, r.embedding) >= this.dedupThreshold
      ) {
        dupRecord = r;
        break;
      }
    }

    if (dupRecord !== undefined) {
      // Update existing record
      dupRecord.text = enrichedText;
      dupRecord.embedding = embedding;
      dupRecord.metadata = tagRagMetadata({
        ...dupRecord.metadata,
        ...resolvedMetadata,
      });
      this.ordered.put(dupRecord);
    } else {
      // Push new record
      this.records.push({
        key: this.nextKey++,
        id: this.newRecordId(),
        text: enrichedText,
        embedding,
        metadata: resolvedMetadata,
      });
      this.ordered.put(this.records[this.records.length - 1]);
    }

    return { ok: true, value: undefined };
  }

  private newRecordId(): string {
    let id: string;
    do {
      id = randomUUID();
    } while (this.records.some((r) => (r.metadata.id ?? r.id) === id));
    return id;
  }

  async query(
    embedding: IQueryEmbedding,
    k: number,
    options?: CallOptions,
  ): Promise<Result<RagResult[], RagError>> {
    if (options?.signal?.aborted) {
      return { ok: false, error: new RagError('Aborted', 'ABORTED') };
    }

    const text = embedding.text;
    let searchText = text;
    try {
      for (const pp of this.queryPreprocessors) {
        const ppResult = await pp.process(searchText, options);
        if (ppResult.ok) searchText = ppResult.value;
        else {
          const terminal = contextExceededError(ppResult.error);
          if (terminal) return { ok: false, error: terminal };
        }
      }
    } catch (error) {
      const terminal = contextExceededError(error);
      if (terminal) return { ok: false, error: terminal };
      throw error;
    }
    const queryEmbedding = embed(searchText);
    const nowSecs = Date.now() / 1000;
    const identity = ragIdentityFilter(options);
    const targetNamespace = options?.ragFilter?.namespace;

    // Filter BEFORE top-k: store namespace + the query's `ragFilter.namespace`
    // + TTL not expired + the sessionId/userId the query is scoped to.
    const candidates = this.records.filter((r) => {
      if (!this.inStore(r.metadata)) return false;
      if (
        targetNamespace !== undefined &&
        r.metadata.namespace !== targetNamespace
      )
        return false;
      if (r.metadata.ttl !== undefined && r.metadata.ttl < nowSecs)
        return false;
      return matchesRagIdentity(r.metadata, identity);
    });

    // Compute cosine similarity for each candidate
    const scored = candidates.map((r) => ({
      text: r.text,
      metadata: r.metadata,
      score: cosineSimilarity(queryEmbedding, r.embedding),
    }));

    // Sort desc by score, take top k
    scored.sort((a, b) => b.score - a.score);
    const results: RagResult[] = scored.slice(0, k);

    return { ok: true, value: results };
  }

  async getById(
    id: string,
    options?: CallOptions,
  ): Promise<Result<RagResult | null, RagError>> {
    if (options?.signal?.aborted) {
      return { ok: false, error: new RagError('Aborted', 'ABORTED') };
    }
    try {
      const identity = ragIdentityFilter(options);
      const namespace = options?.ragFilter?.namespace;
      const record = this.records.find(
        (r) =>
          (r.metadata.id ?? r.id) === id &&
          this.inStore(r.metadata) &&
          (namespace === undefined || r.metadata.namespace === namespace) &&
          matchesRagIdentity(r.metadata, identity),
      );
      if (!record) return { ok: true, value: null };
      return {
        ok: true,
        value: { text: record.text, metadata: record.metadata, score: 1 },
      };
    } catch (err) {
      return {
        ok: false,
        error:
          err instanceof RagError
            ? err
            : new RagError(String(err), 'QUERY_ERROR'),
      };
    }
  }

  /** The store-configured namespace boundary, as `query` applies it. */
  private inStore(metadata: RagMetadata): boolean {
    return (
      this.namespace === undefined || metadata.namespace === this.namespace
    );
  }

  async list(
    params?: RagListParams,
    options?: CallOptions,
  ): Promise<Result<RagListPage, RagError>> {
    return listKeyedPage(
      this.records,
      (metadata) => this.inStore(metadata),
      this.listStore,
      params,
      options,
    );
  }

  async readOrdered(
    params: RagOrderedReadParams,
    options?: CallOptions,
  ): Promise<Result<RagOrderedReadPage, RagError>> {
    return this.ordered.read(
      this.listStore,
      (m) => this.inStore(m),
      params,
      options,
    );
  }

  async scan(
    opts?: { filter?: RagScanFilter; pageSize?: number; cursor?: string },
    options?: CallOptions,
  ): Promise<Result<RagScanPage, RagError>> {
    if (options?.signal?.aborted)
      return { ok: false, error: new RagError('Aborted', 'ABORTED') };
    return scanKeyedPage(this.records, (m) => this.inStore(m), opts);
  }

  async deleteWhere(
    filter: RagScanFilter,
    options?: CallOptions,
  ): Promise<Result<{ deleted: number }, RagError>> {
    if (options?.signal?.aborted)
      return { ok: false, error: new RagError('Aborted', 'ABORTED') };
    const guard = assertNonEmptyFilter(filter);
    if (!guard.ok) return guard;
    const before = this.records.length;
    this.records = this.records.filter((r) => {
      if (!(this.inStore(r.metadata) && matchesScanFilter(r.metadata, filter)))
        return true;
      this.ordered.remove(r.metadata.id ?? r.id);
      return false;
    });
    return { ok: true, value: { deleted: before - this.records.length } };
  }

  async healthCheck(): Promise<Result<void, RagError>> {
    return { ok: true, value: undefined };
  }

  clear(): void {
    this.records.length = 0;
    this.ordered.clear();
  }

  writer(): IRagBackendWriter {
    return {
      upsertRaw: async (id, text, metadata, options) => {
        const res = await this.upsert(text, { ...metadata, id }, options);
        return res.ok ? { ok: true, value: undefined } : res;
      },
      deleteByIdRaw: async (id) => {
        const idx = this.records.findIndex(
          (r) => (r.metadata.id ?? r.id) === id,
        );
        if (idx === -1) return { ok: true, value: false };
        this.ordered.remove(
          this.records[idx].metadata.id ?? this.records[idx].id,
        );
        this.records.splice(idx, 1);
        return { ok: true, value: true };
      },
      clearAll: async () => {
        this.records.length = 0;
        this.ordered.clear();
        return { ok: true, value: undefined };
      },
    };
  }
}
