import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { vector } from '@electric-sql/pglite-pgvector';
import { symmetricEmbedder } from '@mcp-abap-adt/llm-agent';
import { PgVectorRag, sharedLayoutSql } from '@mcp-abap-adt/pg-vector-rag';

test('ordered cursors bind the resolved PostgreSQL search_path', async () => {
  const db = await PGlite.create({ extensions: { vector } });
  try {
    await db.exec(
      'CREATE EXTENSION vector; CREATE SCHEMA tenant_a; CREATE SCHEMA tenant_b',
    );
    const collectionName = 'cursor_scope';
    const embedder = symmetricEmbedder({
      embed: async () => ({ vector: [1, 0, 0] }),
    });
    const client = {
      query: async (sql, params) => {
        const result = await db.query(sql, params);
        return { rows: result.rows, rowCount: result.rows.length };
      },
      end: async () => {},
    };
    for (const schema of ['tenant_a', 'tenant_b']) {
      await db.exec(`SET search_path TO ${schema}, public`);
      await db.exec(sharedLayoutSql({ dimension: 3 }));
      await db.exec(`CREATE TABLE "${collectionName}" (
        id VARCHAR(255) NOT NULL, fragment_ordinal INTEGER NOT NULL DEFAULT 0,
        text TEXT, vector vector(3), metadata JSONB,
        PRIMARY KEY (id, fragment_ordinal)
      )`);
    }
    for (const layout of ['per-collection', 'shared']) {
      const handle = () =>
        new PgVectorRag(
          {
            collectionName,
            layout,
            dimension: 3,
            autoCreateSchema: false,
            embedder,
          },
          client,
        );
      const params = { field: 'createdAt', direction: 'asc', limit: 1 };
      await db.exec('SET search_path TO tenant_a, public');
      const source = handle();
      for (const id of ['a', 'b']) {
        const result = await source.writer().upsertRaw(id, id, {
          createdAt: '2026-01-01T00:00:00.000Z',
        });
        assert.ok(result.ok, result.ok ? undefined : result.error.message);
      }
      const first = await source.readOrdered(params);
      assert.ok(first.ok, first.ok ? undefined : first.error.message);
      assert.ok(first.value.nextCursor);
      const next = { ...params, cursor: first.value.nextCursor };
      const same = await handle().readOrdered(next);
      assert.ok(same.ok);
      assert.deepEqual(
        same.value.records.map((record) => record.id),
        ['b'],
      );

      await db.exec('SET search_path TO tenant_b, public');
      const different = await handle().readOrdered(next);
      assert.ok(!different.ok);
      assert.equal(different.error.code, 'INVALID_ARGUMENT');
    }
  } finally {
    await db.close();
  }
});
