import assert from 'node:assert/strict';
import { it } from 'node:test';
import { isRagOrderedReader } from '../../interfaces/rag-ordered-read.js';
import { conformanceEmbedder } from '../../testing/rag-filter-conformance.js';
import { orderedReadConformance } from '../../testing/rag-ordered-read-conformance.js';
import { InMemoryRag } from '../in-memory-rag.js';
import { symmetricEmbedder } from '../retrieval-embedder.js';
import { VectorRag } from '../vector-rag.js';

it('detects optional ordered reader capability', () => {
  assert.equal(isRagOrderedReader(null), false);
  assert.equal(isRagOrderedReader({ readOrdered: 1 }), false);
  assert.equal(isRagOrderedReader(new InMemoryRag()), true);
});

for (const [name, make] of [
  ['InMemoryRag', () => new InMemoryRag()],
  ['VectorRag', () => new VectorRag(symmetricEmbedder(conformanceEmbedder()))],
] as const) {
  it(`${name} ordered read conformance`, async () => {
    await orderedReadConformance(make());
  });
  it(`${name} maintains ordered index across filtered deletes and clear`, async () => {
    const store = make();
    const params = {
      field: 'createdAt',
      direction: 'desc',
      limit: 1001,
    } as const;
    for (const id of ['a', 'b']) {
      assert.ok(
        (
          await store.upsert(id, {
            id,
            sessionId: id,
            createdAt: '2026-01-01T00:00:00.000Z',
          })
        ).ok,
      );
    }
    assert.ok((await store.deleteWhere({ sessionId: 'a' })).ok);
    const result = await store.readOrdered(params);
    assert.ok(result.ok);
    assert.deepEqual(
      result.value.records.map((record) => record.id),
      ['b'],
    );
    store.clear();
    const empty = await store.readOrdered(params);
    assert.ok(empty.ok);
    assert.deepEqual(empty.value.records, []);
  });
}
