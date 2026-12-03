type StubJson =
  | string
  | number
  | boolean
  | null
  | undefined
  | StubJson[]
  | { [key: string]: StubJson };

import http from 'node:http';

type StubDense = number[] | number[][];
type StubSparse = { indices: number[]; values: number[] };

export type StubPoint = {
  id: string;
  vector: StubDense | Record<string, StubDense | StubSparse>;
  payload: Record<string, StubJson>;
};
export type StubRequest = {
  method: string;
  path: string;
  search: string;
  body: StubJson;
};
export type StubCollection = {
  size: number;
  multivector?: boolean;
  vectorConfig?: StubJson;
  shards?: Map<string, Map<string, StubPoint>>;
  sparseVectors?: Record<string, StubJson>;
  points: Map<string, StubPoint>;
  replicationFactor?: number;
  writeConsistencyFactor?: number;
  payloadSchema?: { [key: string]: { data_type: string } };
};

/** The Qdrant REST surface the provider uses, with the documented semantics:
 *  a repeated collection PUT is 409, and insert_only skips an existing id. */
export type QdrantStub = {
  readonly baseUrl: string;
  readonly collections: Map<string, StubCollection>;
  readonly requests: StubRequest[];
  readonly aliases: Map<string, string>;
  beforeRequest?: (r: StubRequest) => void | Promise<void>;
  failOn?: (
    r: StubRequest,
  ) => boolean | number | 'disconnect' | { status: number; body: StubJson };
  throttle?: (r: StubRequest) => boolean;
  version?: string;
  /** Runs inside a points PUT to the catalog, before it is applied — a racing writer. */
  beforeCatalogWrite?: () => void;
  /** Runs inside a set-payload request before it is applied — a racing delete. */
  beforePayloadWrite?: () => void;
  /** Runs inside a points retrieve before it is answered — a racing delete. */
  beforePointsRetrieve?: () => void;
  close(): Promise<void>;
};

export async function startQdrantStub(
  catalog = 'rag_collection_catalog',
): Promise<QdrantStub> {
  const collections = new Map<string, StubCollection>();
  const requests: StubRequest[] = [];
  const aliases = new Map<string, string>();
  let stub: QdrantStub | undefined;

  const route = (
    r: StubRequest,
    reply: (status: number, body: StubJson) => void,
  ): void => {
    const body = (r.body ?? {}) as Record<string, StubJson>;
    if (!validRangeConditions(body.filter)) {
      reply(400, { status: { error: 'Invalid REST range condition' } });
      return;
    }
    const index = r.path.match(/^\/collections\/([^/]+)\/index$/);
    if (index && r.method === 'PUT') {
      const collection = collections.get(index[1]);
      if (!collection) {
        reply(404, { status: { error: 'Collection missing' } });
        return;
      }
      collection.payloadSchema ??= {};
      collection.payloadSchema[String(body.field_name)] = {
        data_type: String(body.field_schema),
      };
      const result =
        collection.shards?.size === 0
          ? { status: 'acknowledged', operation_id: null }
          : { status: 'completed' };
      reply(200, { status: 'ok', result });
      return;
    }
    if (r.path === '/' && r.method === 'GET') {
      reply(200, { version: stub?.version ?? '1.17.0' });
      return;
    }
    const missing = (name: string): void =>
      reply(404, {
        status: { error: `Collection \`${name}\` doesn't exist!` },
      });
    const aliasPath = r.path.match(/^\/collections\/([^/]+)\/aliases$/);
    if (aliasPath && r.method === 'GET') {
      const collection = aliases.get(aliasPath[1]) ?? aliasPath[1];
      reply(200, {
        result: {
          aliases: [...aliases]
            .filter(([, name]) => name === collection)
            .map(([alias_name, collection_name]) => ({
              alias_name,
              collection_name,
            })),
        },
      });
      return;
    }
    if (r.path === '/collections/aliases' && r.method === 'POST') {
      const actions = body.actions as (
        | { delete_alias: { alias_name: string } }
        | { create_alias: { alias_name: string; collection_name: string } }
      )[];
      for (const action of actions) {
        if ('delete_alias' in action)
          aliases.delete(action.delete_alias.alias_name);
        else
          aliases.set(
            action.create_alias.alias_name,
            action.create_alias.collection_name,
          );
      }
      reply(200, { status: 'ok', result: true });
      return;
    }
    const coll = r.path.match(/^\/collections\/([^/]+)$/);
    if (coll) {
      const name = coll[1];
      const c = collections.get(aliases.get(name) ?? name);
      if (r.method === 'GET') {
        if (!c) {
          missing(name);
          return;
        }
        reply(200, {
          result: {
            status: 'green',
            payload_schema: c.payloadSchema ?? {},
            config: {
              params: {
                vectors: c.vectorConfig ?? {
                  size: c.size,
                  distance: 'Cosine',
                  ...(c.multivector
                    ? { multivector_config: { comparator: 'max_sim' } }
                    : {}),
                },
                sparse_vectors: c.sparseVectors,
                ...(c.shards ? { sharding_method: 'custom' } : {}),
                replication_factor: c.replicationFactor ?? 1,
                write_consistency_factor: c.writeConsistencyFactor ?? 1,
              },
            },
          },
        });
        return;
      }
      if (r.method === 'PUT') {
        if (c) {
          reply(409, {
            status: {
              error: `Wrong input: Collection \`${name}\` already exists!`,
            },
          });
          return;
        }
        const vectors = body.vectors as {
          size: number;
          multivector_config?: object;
        };
        collections.set(name, {
          size: vectors.size,
          vectorConfig: body.vectors,
          ...(body.sharding_method === 'custom' ? { shards: new Map() } : {}),
          multivector: Boolean(vectors.multivector_config),
          sparseVectors: body.sparse_vectors as StubCollection['sparseVectors'],
          points: new Map(),
        });
        reply(200, { status: 'ok', result: true });
        return;
      }
      if (r.method === 'DELETE') {
        collections.delete(name);
        for (const [alias, target] of aliases)
          if (target === name) aliases.delete(alias);
        reply(200, { status: 'ok', result: true });
        return;
      }
    }
    const clusterPath = r.path.match(
      /^\/collections\/([^/]+)\/(cluster|shards)$/,
    );
    if (clusterPath) {
      const collection = collections.get(clusterPath[1]);
      if (!collection?.shards) {
        missing(clusterPath[1]);
        return;
      }
      if (r.method === 'GET') {
        reply(200, {
          result: {
            peer_id: 7,
            local_shards: [...collection.shards.keys()].map(
              (shard_key, shard_id) => ({ shard_key, shard_id }),
            ),
            remote_shards: [],
          },
        });
        return;
      }
      collection.shards.set(String(body.shard_key), new Map());
      reply(200, { status: 'ok', result: true });
      return;
    }
    if (r.path === '/collections' && r.method === 'GET') {
      reply(200, {
        result: {
          collections: [...collections.keys()].map((name) => ({ name })),
        },
      });
      return;
    }
    const pts = r.path.match(
      /^\/collections\/([^/]+)\/points(\/scroll|\/delete|\/search|\/payload|\/count|\/query)?$/,
    );
    if (pts) {
      const name = pts[1];
      const action = pts[2] as string | undefined;
      const c = collections.get(name);
      if (!c) {
        missing(name);
        return;
      }
      const scopedPoints =
        typeof body.shard_key === 'string'
          ? (c.shards?.get(body.shard_key) ?? c.points)
          : c.points;
      if (r.method === 'PUT' && action === undefined) {
        if (name === catalog) stub?.beforeCatalogWrite?.();
        const insertOnly = body.update_mode === 'insert_only';
        for (const p of body.points as StubPoint[]) {
          if (insertOnly && scopedPoints.has(p.id)) continue;
          scopedPoints.set(p.id, p);
        }
        reply(200, { status: 'ok', result: { status: 'completed' } });
        return;
      }
      if (r.method === 'POST' && action === undefined) {
        stub?.beforePointsRetrieve?.();
        const ids = body.ids as string[];
        reply(200, {
          result: ids.flatMap((id) => {
            const p = scopedPoints.get(id);
            return p
              ? [
                  {
                    id,
                    payload: p.payload,
                    ...(body.with_vector ? { vector: p.vector } : {}),
                    shard_key: body.shard_key,
                  },
                ]
              : [];
          }),
        });
        return;
      }
      if (r.method === 'POST' && action === '/count') {
        reply(200, { result: { count: scopedPoints.size } });
        return;
      }
      if (r.method === 'POST' && action === '/scroll') {
        // Qdrant scrolls in point-id order; the offset is the first id to
        // return (inclusive), the filter is applied inside the scroll.
        const filter = body.filter as QdrantFilter | undefined;
        let ids = [...scopedPoints.keys()]
          .sort()
          .filter(
            (id) =>
              filter === undefined ||
              matchesFilter(scopedPoints.get(id)?.payload ?? {}, filter, id),
          );
        const ordered = body.order_by;
        if (
          ordered !== null &&
          typeof ordered === 'object' &&
          !Array.isArray(ordered)
        ) {
          const key = String(ordered.key);
          if (c.payloadSchema?.[key]?.data_type !== 'datetime') {
            reply(400, { status: { error: 'No datetime index' } });
            return;
          }
          const date = (id: string) =>
            String(scopedPoints.get(id)?.payload[key]);
          ids = ids
            .filter((id) => Number.isFinite(Date.parse(date(id))))
            .sort(
              (a, b) =>
                (ordered.direction === 'desc' ? -1 : 1) *
                (Date.parse(date(a)) - Date.parse(date(b))),
            );
        }
        const first =
          body.offset === undefined
            ? 0
            : ids.findIndex((id) => id >= String(body.offset));
        const start = first === -1 ? ids.length : first;
        const limit = Number(body.limit ?? 10);
        reply(200, {
          result: {
            points: ids.slice(start, start + limit).map((id) => ({
              id,
              payload: scopedPoints.get(id)?.payload,
              ...(body.with_vector
                ? { vector: scopedPoints.get(id)?.vector }
                : {}),
              shard_key: body.shard_key,
            })),
            next_page_offset: body.order_by
              ? null
              : (ids[start + limit] ?? null),
          },
        });
        return;
      }
      if (r.method === 'POST' && action === '/payload') {
        // Set payload by point id: keys are merged into an existing point; an
        // id that is not there is a 404 and nothing is created (Qdrant's
        // behaviour: "No point with id ... found").
        stub?.beforePayloadWrite?.();
        const set = (body.payload ?? {}) as Record<string, StubJson>;
        const filter = body.filter as QdrantFilter | undefined;
        const ids =
          (body.points as string[] | undefined) ??
          (filter
            ? [...scopedPoints.values()]
                .filter((p) => matchesFilter(p.payload, filter, p.id))
                .map((p) => p.id)
            : []);
        const absent = ids.find((id) => !scopedPoints.has(id));
        if (absent !== undefined) {
          reply(404, {
            status: { error: `Not found: No point with id ${absent} found` },
          });
          return;
        }
        for (const id of ids)
          Object.assign(scopedPoints.get(id)?.payload ?? {}, set);
        reply(200, { result: { status: 'completed' } });
        return;
      }
      if (r.method === 'POST' && action === '/delete') {
        for (const id of (body.points as string[] | undefined) ?? [])
          scopedPoints.delete(id);
        if (body.filter !== undefined) {
          for (const [id, point] of scopedPoints) {
            if (matchesFilter(point.payload, body.filter as QdrantFilter, id))
              scopedPoints.delete(id);
          }
        }
        reply(200, { result: { status: 'completed' } });
        return;
      }
      if (
        r.method === 'POST' &&
        (action === '/search' || action === '/query')
      ) {
        // Qdrant's documented search: the filter is applied inside the
        // search, then points are ordered by cosine similarity and cut at
        // `limit` — so the conformance cases see what a real server returns.
        const query = denseVectors(
          (body.vector ?? body.query) as StubPoint['vector'],
        )[0];
        const filter = body.filter as QdrantFilter | undefined;
        const limit = Number(body.limit ?? 10);
        const hits = [...scopedPoints.values()]
          .filter(
            (p) =>
              filter === undefined || matchesFilter(p.payload, filter, p.id),
          )
          .map((p) => ({
            id: p.id,
            score: denseVectors(
              p.vector,
              typeof body.using === 'string' ? body.using : undefined,
            ).reduce(
              (best, vector) => Math.max(best, cosine(query, vector)),
              -Infinity,
            ),
            payload: p.payload,
          }))
          .sort((a, b) => b.score - a.score);
        const points = hits.slice(0, limit).map(({ id, score, payload }) => ({
          id,
          score,
          ...(body.with_payload ? { payload } : {}),
        }));
        reply(200, { result: action === '/query' ? { points } : points });
        return;
      }
    }
    reply(404, { status: { error: 'not found' } });
  };

  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk: Buffer) => {
      raw += chunk.toString('utf8');
    });
    req.on('end', async () => {
      const url = new URL(req.url ?? '/', 'http://stub');
      const request: StubRequest = {
        method: req.method ?? 'GET',
        path: url.pathname,
        search: url.search,
        body: raw ? JSON.parse(raw) : undefined,
      };
      requests.push(request);
      const reply = (status: number, body: StubJson): void => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      await stub?.beforeRequest?.(request);
      if (stub?.throttle?.(request)) {
        res.setHeader('Retry-After', '0');
        reply(429, { status: { error: 'throttled' } });
        return;
      }
      const failure = stub?.failOn?.(request);
      if (failure) {
        if (failure === 'disconnect') req.socket.destroy();
        else if (typeof failure === 'object') {
          if (typeof failure.body === 'string') {
            res.writeHead(failure.status, { 'Content-Type': 'text/plain' });
            res.end(failure.body);
          } else reply(failure.status, failure.body);
        } else
          reply(failure === true ? 500 : failure, {
            status: { error: 'refused by the test' },
          });
        return;
      }
      route(request, reply);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (typeof addr !== 'object' || addr === null)
    throw new Error('the stub did not bind');
  stub = {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    collections,
    requests,
    aliases,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      ),
  };
  return stub;
}

// ---------------------------------------------------------------------------
// Filter evaluation, per Qdrant's documented semantics: `must` — every
// condition holds; `should` — at least one holds (when non-empty); `must_not`
// — none holds. A field condition on a missing key does not hold (so under
// `must_not` it does); `range` compares numeric or datetime values; `is_empty`
// holds when the key is missing, null or an empty array.
// ---------------------------------------------------------------------------

type QdrantCondition =
  | { has_id: string[] }
  | { key: string; match: { value: string | number | boolean } }
  | { is_empty: { key: string } }
  | {
      key: string;
      range: RangeBounds<string>;
    }
  | { is_null: { key: string } }
  | { key: string; values_count: { gte: number } }
  | {
      key: string;
      range: RangeBounds<number>;
    }
  | QdrantFilter;

export type QdrantFilter = {
  must?: QdrantCondition[];
  should?: QdrantCondition[];
  must_not?: QdrantCondition[];
};

type RangeBounds<T> = {
  gt?: T | null;
  gte?: T | null;
  lt?: T | null;
  lte?: T | null;
};

/** Validate the REST wire shape before evaluating points, even on an empty
 * collection or inside a nested/negated filter. */
function validRangeConditions(value: StubJson): boolean {
  if (Array.isArray(value)) return value.every(validRangeConditions);
  if (!value || typeof value !== 'object') return true;
  if ('datetime_range' in value) return false;
  if ('range' in value) {
    const range = value.range;
    if (
      typeof value.key !== 'string' ||
      !range ||
      typeof range !== 'object' ||
      Array.isArray(range)
    )
      return false;
    const bounds = Object.values(range).filter((bound) => bound != null);
    return (
      Object.keys(range).every((key) =>
        ['gt', 'gte', 'lt', 'lte'].includes(key),
      ) &&
      (bounds.every((bound) => typeof bound === 'number') ||
        bounds.every(
          (bound) =>
            typeof bound === 'string' && Number.isFinite(Date.parse(bound)),
        ))
    );
  }
  return ['must', 'should', 'must_not'].every((key) =>
    validRangeConditions(value[key]),
  );
}

function holds(
  payload: Record<string, StubJson>,
  cond: QdrantCondition,
  id?: string,
): boolean {
  if ('has_id' in cond) return id !== undefined && cond.has_id.includes(id);
  if ('is_null' in cond) return payload[cond.is_null.key] === null;
  if ('values_count' in cond) {
    if (!(cond.key in payload)) return false;
    const value = payload[cond.key];
    return (Array.isArray(value) ? value.length : 1) >= cond.values_count.gte;
  }
  if ('is_empty' in cond) {
    let v: StubJson = payload;
    for (const key of cond.is_empty.key.split('.')) {
      v = v && typeof v === 'object' && !Array.isArray(v) ? v[key] : undefined;
    }
    return (
      v === undefined || v === null || (Array.isArray(v) && v.length === 0)
    );
  }
  if ('match' in cond) {
    // Qdrant's match.value also matches an element of an array payload value.
    const v = payload[cond.key];
    return Array.isArray(v)
      ? v.includes(cond.match.value)
      : cond.key in payload && v === cond.match.value;
  }
  if ('range' in cond) {
    const value = payload[cond.key];
    const datetime = Object.values(cond.range).some(
      (bound) => typeof bound === 'string',
    );
    const v = datetime && typeof value === 'string' ? Date.parse(value) : value;
    if (
      (datetime && typeof value !== 'string') ||
      typeof v !== 'number' ||
      !Number.isFinite(v)
    )
      return false;
    const { gt, gte, lt, lte } = cond.range;
    const number = (bound: string | number) =>
      typeof bound === 'string' ? Date.parse(bound) : bound;
    return (
      (gt == null || v > number(gt)) &&
      (gte == null || v >= number(gte)) &&
      (lt == null || v < number(lt)) &&
      (lte == null || v <= number(lte))
    );
  }
  return matchesFilter(payload, cond, id);
}

export function matchesFilter(
  payload: Record<string, StubJson>,
  filter: QdrantFilter,
  id?: string,
): boolean {
  if (filter.must && !filter.must.every((c) => holds(payload, c, id)))
    return false;
  if (
    filter.should &&
    filter.should.length > 0 &&
    !filter.should.some((c) => holds(payload, c, id))
  )
    return false;
  if (filter.must_not?.some((c) => holds(payload, c, id))) return false;
  return true;
}

function cosine(a: number[], b: number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] ** 2;
    nb += b[i] ** 2;
  }
  return dot / (Math.sqrt(na) * Math.sqrt(nb) || 1);
}

function denseVectors(vector: StubPoint['vector'], name = ''): number[][] {
  const dense = Array.isArray(vector) ? vector : vector[name];
  if (!Array.isArray(dense)) return [];
  return Array.isArray(dense[0]) ? (dense as number[][]) : [dense as number[]];
}
