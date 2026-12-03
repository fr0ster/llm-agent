import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { staticLogin, symmetricEmbedder } from '@mcp-abap-adt/llm-agent';
import { registerRawRecordInsert } from '@mcp-abap-adt/llm-agent/testing/rag-filter-conformance';
import { ragListConformanceCases } from '@mcp-abap-adt/llm-agent/testing/rag-list-conformance';
import { HanaVectorRag } from '../hana-vector-rag.js';
import { storingHana } from './storing-hana.js';

for (const layout of ['per-collection', 'shared'] as const) {
  describe(`Hana listing conformance (${layout})`, () => {
    for (const test of ragListConformanceCases)
      it(test.name, async () => {
        const db = storingHana({ dimension: 3 });
        let sequence = 0;
        await test.run(async () => {
          const collectionName = `collection_${sequence++}`;
          if (layout === 'per-collection')
            db.createCollectionTable(collectionName);
          return registerRawRecordInsert(
            new HanaVectorRag(
              {
                collectionName,
                layout,
                dimension: 3,
                autoCreateSchema: false,
                credential: staticLogin('u', 'p'),
                embedder: symmetricEmbedder({
                  embed: async () => ({ vector: [1, 0, 0] }),
                }),
              },
              db.client,
            ),
            async (r) => {
              db.insertRow(
                layout === 'shared' ? 'RAG_DOCUMENTS' : collectionName,
                {
                  ...(layout === 'shared'
                    ? { COLLECTION: collectionName }
                    : {}),
                  ID: r.id,
                  TEXT: r.text,
                  VECTOR: [1, 0, 0],
                  METADATA: JSON.stringify(r.metadata),
                },
              );
            },
          );
        });
      });
  });
}

for (const layout of ['per-collection', 'shared'] as const) {
  function handle(
    schema = 'tenant_a',
    database = 'catalog_a',
    user = 'u',
    password = 'p',
  ) {
    const db = storingHana({ dimension: 3, schema, database });
    db.createCollectionTable('cursor_scope');
    const client = db.client;
    const rag = new HanaVectorRag(
      {
        collectionName: 'cursor_scope',
        layout,
        dimension: 3,
        autoCreateSchema: false,
        credential: staticLogin(user, password),
        embedder: symmetricEmbedder({
          embed: async () => ({ vector: [1, 0, 0] }),
        }),
      },
      client,
    );
    return { rag, db };
  }

  it(`returns ABORTED when identity lookup aborts with conflicting filters (${layout})`, async () => {
    const { rag, db } = handle();
    const controller = new AbortController();
    const client = db.client;
    const query = client.query.bind(client);
    let identityLookups = 0;
    client.query = async (sql, params) => {
      const result = await query(sql, params);
      if (sql.includes('AS "listDatabase"')) {
        identityLookups++;
        controller.abort();
      }
      return result;
    };

    const result = await rag.list(
      { filter: { userId: 'requested-user' } },
      { ragFilter: { userId: 'scoped-user' }, signal: controller.signal },
    );
    assert.equal(identityLookups, 1);
    assert.ok(!result.ok);
    assert.equal(result.error.code, 'ABORTED');
  });

  it(`retries failed identity lookups and memoises success (${layout})`, async () => {
    const { rag, db } = handle();
    const client = db.client;
    const query = client.query.bind(client);
    let attempts = 0;
    client.query = async (sql, params) => {
      if (sql.includes('AS "listDatabase"') && ++attempts === 1)
        throw new Error('Transient identity lookup failure');
      return query(sql, params);
    };
    const failed = await rag.list();
    assert.ok(!failed.ok);
    assert.ok((await rag.list()).ok);
    assert.ok((await rag.list()).ok);
    assert.equal(attempts, 2);
  });

  it(`traverses an empty record ID (${layout})`, async () => {
    const { rag } = handle();
    for (const id of ['', 'a'])
      assert.ok((await rag.writer().upsertRaw(id, id, {})).ok);
    const first = await rag.list({ limit: 1 });
    assert.ok(first.ok);
    assert.deepEqual(
      first.value.records.map((record) => record.id),
      [''],
    );
    assert.ok(first.value.cursor);
    const second = await rag.list({ limit: 1, cursor: first.value.cursor });
    assert.ok(second.ok);
    assert.deepEqual(
      second.value.records.map((record) => record.id),
      ['a'],
    );
  });

  it(`binds cursors to resolved defaults and memoises identity (${layout})`, async () => {
    const { rag, db } = handle();
    for (const id of ['a', 'b'])
      assert.ok((await rag.writer().upsertRaw(id, id, {})).ok);
    const first = await rag.list({ limit: 1 });
    assert.ok(first.ok);
    assert.ok(first.value.cursor);
    assert.ok((await rag.list({ cursor: first.value.cursor })).ok);
    assert.ok(
      (
        await handle(
          'tenant_a',
          'catalog_a',
          'another-user',
          'another-secret',
        ).rag.list({ cursor: first.value.cursor })
      ).ok,
    );
    for (const target of [
      handle('tenant_b'),
      handle('tenant_a', 'catalog_b'),
    ]) {
      const result = await target.rag.list({ cursor: first.value.cursor });
      assert.ok(!result.ok);
      assert.equal(result.error.code, 'INVALID_ARGUMENT');
      for (const id of ['a', 'b'])
        assert.ok((await target.rag.writer().upsertRaw(id, id, {})).ok);
      const targetPage = await target.rag.list({ limit: 1 });
      assert.ok(targetPage.ok);
      assert.ok(targetPage.value.cursor);
      const reverse = await rag.list({ cursor: targetPage.value.cursor });
      assert.ok(!reverse.ok);
      assert.equal(reverse.error.code, 'INVALID_ARGUMENT');
    }
    assert.equal(
      db.statements.filter((sql) => sql.includes('AS "listDatabase"')).length,
      1,
    );
    const decoded = Buffer.from(first.value.cursor, 'base64url').toString();
    assert.ok(!decoded.includes('another-secret'));
    assert.ok(!decoded.includes('another-user'));
  });

  it(`binds ordered cursors to resolved schema and database (${layout})`, async () => {
    const { rag } = handle();
    const params = { field: 'createdAt', direction: 'asc', limit: 1 } as const;
    for (const id of ['a', 'b'])
      assert.ok(
        (
          await rag.writer().upsertRaw(id, id, {
            createdAt: '2026-01-01T00:00:00.000Z',
          })
        ).ok,
      );

    const first = await rag.readOrdered(params);
    assert.ok(first.ok);
    assert.ok(first.value.nextCursor);
    const next = { ...params, cursor: first.value.nextCursor };
    const same = await rag.readOrdered(next);
    assert.ok(same.ok);
    assert.deepEqual(
      same.value.records.map((record) => record.id),
      ['b'],
    );
    assert.ok((await handle().rag.readOrdered(next)).ok);

    for (const target of [
      handle('tenant_b'),
      handle('tenant_a', 'catalog_b'),
    ]) {
      const result = await target.rag.readOrdered(next);
      assert.ok(!result.ok);
      assert.equal(result.error.code, 'INVALID_ARGUMENT');
    }
  });
}
