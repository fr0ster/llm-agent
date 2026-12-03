import assert from 'node:assert/strict';
import type { IRag } from '../interfaces/rag.js';
import {
  type IRagOrderedReader,
  isRagOrderedReader,
  type RagOrderedReadParams,
} from '../interfaces/rag-ordered-read.js';
import type { CallOptions, RagMetadata } from '../interfaces/types.js';

export type OrderedReadStore = IRag & IRagOrderedReader;

const early = '2026-01-01T00:00:00.000Z';
const late = '2026-01-02T00:00:00.000Z';
const options: CallOptions = {
  ragFilter: {
    owner: { scope: 'session', sessionId: 's1' },
    namespace: 'history',
  },
};

export async function orderedReadConformance(
  store: OrderedReadStore,
): Promise<void> {
  assert.ok(isRagOrderedReader(store));
  const writer = store.writer?.();
  assert.ok(writer);
  const seed = async (id: string, metadata: RagMetadata) => {
    const result = await writer.upsertRaw(id, `text ${id}`, {
      id,
      namespace: 'history',
      ...metadata,
    });
    assert.ok(result.ok, result.ok ? undefined : result.error.message);
  };
  await seed('b', { sessionId: 's1', createdAt: late, chunkIndex: 1 });
  await seed('m', { sessionId: 's1' });
  await seed('a', { sessionId: 's1', createdAt: late, chunkIndex: 0 });
  await seed('z', { sessionId: 's1', createdAt: early, ttl: 1 });
  await seed('n', { sessionId: 's1' });
  await seed('other', { sessionId: 's2', createdAt: late });
  await seed('global', { createdAt: late });
  await seed('user', { userId: 's1', createdAt: late });
  await seed('namespace', {
    sessionId: 's1',
    namespace: 'different',
    createdAt: late,
  });

  const read = async (params: RagOrderedReadParams, scope = options) => {
    const result = await store.readOrdered(params, scope);
    assert.ok(result.ok, result.ok ? undefined : result.error.message);
    return result.value;
  };
  const drain = async (direction: 'asc' | 'desc', limit: number) => {
    const ids: string[] = [];
    let cursor: string | undefined;
    const seen = new Set<string>();
    do {
      const page = await read({ field: 'createdAt', direction, limit, cursor });
      assert.ok(page.records.length <= limit);
      for (const record of page.records) {
        assert.equal(record.text, `text ${record.id}`);
        assert.equal(record.metadata.sessionId, 's1');
        assert.equal(record.metadata.namespace, 'history');
        assert.equal('vector' in record, false);
        ids.push(record.id);
      }
      cursor = page.nextCursor;
      if (cursor !== undefined) {
        assert.ok(!seen.has(cursor), 'cursor must progress');
        seen.add(cursor);
      }
    } while (cursor !== undefined);
    return ids;
  };
  assert.deepEqual(await drain('asc', 1), ['z', 'a', 'b', 'm', 'n']);
  assert.deepEqual(await drain('desc', 2), ['b', 'a', 'z', 'n', 'm']);
  assert.deepEqual(await drain('asc', 1001), ['z', 'a', 'b', 'm', 'n']);
  const params = { field: 'createdAt', direction: 'desc', limit: 2 } as const;
  const first = await read(params);
  assert.deepEqual(
    first.records.map((record) => record.id),
    ['b', 'a'],
  );
  assert.ok(first.nextCursor);
  const explicit = await read(
    { ...params, filter: { sessionId: 's1', namespace: 'history' } },
    {},
  );
  assert.deepEqual(
    explicit.records.map((record) => record.id),
    ['b', 'a'],
  );
  const global = await read(params, {
    ragFilter: { owner: { scope: 'global' } },
  });
  assert.deepEqual(
    global.records.map((record) => record.id),
    ['global'],
  );
  const user = await read(params, {
    ragFilter: { owner: { scope: 'user', userId: 's1' } },
  });
  assert.deepEqual(
    user.records.map((record) => record.id),
    ['user'],
  );
  const conflict = await read({ ...params, filter: { sessionId: 's2' } });
  assert.deepEqual(conflict.records, []);
  for (const invalid of [
    await store.readOrdered(
      { ...params, cursor: first.nextCursor },
      { ragFilter: { sessionId: 's2' } },
    ),
    await store.readOrdered(
      { ...params, direction: 'asc', cursor: first.nextCursor },
      options,
    ),
    await store.readOrdered({ ...params, cursor: 'invalid' }, options),
    await store.readOrdered({ ...params, limit: 0 }, options),
  ]) {
    assert.ok(!invalid.ok);
    assert.equal(invalid.error.code, 'INVALID_ARGUMENT');
  }
  const aborted = await store.readOrdered(params, {
    signal: AbortSignal.abort(),
  });
  assert.ok(!aborted.ok);
  assert.equal(aborted.error.code, 'ABORTED');

  await seed('z', { sessionId: 's1', createdAt: late });
  assert.deepEqual(
    (await read(params)).records.map((record) => record.id),
    ['z', 'b'],
  );
  const deleted = await writer.deleteByIdRaw('z');
  assert.ok(deleted.ok);
  assert.deepEqual(
    (await read(params)).records.map((record) => record.id),
    ['b', 'a'],
  );
}
