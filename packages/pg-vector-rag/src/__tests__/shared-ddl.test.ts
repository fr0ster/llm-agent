import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createCatalogTableSql } from '../catalog.js';
import { orderedIndexSql } from '../schema.js';
import { SHIPPED_DIMENSION, sharedLayoutSql } from '../shared-ddl.js';

const DDL_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  'ddl',
);

describe('shared-ddl (Postgres)', () => {
  it('sharedLayoutSql emits extension, catalog, documents in order', () => {
    const sql = sharedLayoutSql({ dimension: 1536 });
    const parts = [
      'CREATE EXTENSION IF NOT EXISTS vector',
      createCatalogTableSql('rag_collections'),
      'CREATE TABLE "rag_documents"',
      '"collection" VARCHAR(63) NOT NULL',
      '"id" VARCHAR(255) NOT NULL',
      '"text" TEXT',
      '"vector" vector(1536)',
      '"metadata" JSONB',
      '"created_at" TIMESTAMPTZ DEFAULT NOW()',
      'PRIMARY KEY ("collection", "id", "fragment_ordinal")',
    ];
    let at = 0;
    for (const p of parts) {
      const i = sql.indexOf(p, at);
      assert.ok(i >= at, `missing or out of order: ${p}`);
      at = i + p.length;
    }
  });

  it('honours custom table names and dimension', () => {
    const sql = sharedLayoutSql({
      documentsTable: 'docs',
      catalogTable: 'cat',
      dimension: 3,
    });
    assert.match(sql, /CREATE TABLE "docs"/);
    assert.match(sql, /CREATE TABLE "cat"/);
    assert.match(sql, /vector\(3\)/);
  });

  it('rejects an invalid table name', () => {
    assert.throws(
      () => sharedLayoutSql({ documentsTable: 'a-b', dimension: 3 }),
      (e: { code?: string }) => e.code === 'INVALID_COLLECTION_NAME',
    );
  });

  it('shipped ddl files match the generators', () => {
    const files = readdirSync(DDL_DIR);
    assert.deepEqual(files, ['migrations', 'shared-layout.sql']);
    assert.equal(
      readFileSync(join(DDL_DIR, 'shared-layout.sql'), 'utf8'),
      `${sharedLayoutSql({ dimension: SHIPPED_DIMENSION })}\n`,
    );
  });
});

it('ordered indexes are included in new deployments and have an idempotent migration', () => {
  const indexes = orderedIndexSql('rag_documents', 'shared');
  assert.equal(indexes.length, 2);
  for (const [i, direction] of ['ASC', 'DESC'].entries()) {
    assert.match(indexes[i], /CREATE INDEX IF NOT EXISTS/);
    assert.match(indexes[i], /"collection", .*createdAt/);
    assert.ok(indexes[i].includes(`${direction} NULLS LAST`));
    assert.match(indexes[i], /WHERE "fragment_ordinal" = 0$/);
  }
  assert.equal(
    readFileSync(
      join(DDL_DIR, 'migrations', '002-ordered-created-at.sql'),
      'utf8',
    ),
    `${indexes.map((sql) => `${sql};`).join('\n')}\n`,
  );
  assert.match(
    orderedIndexSql('docs', 'shared', 'tenant')[0],
    /ON "tenant"\."docs"/,
  );
});
