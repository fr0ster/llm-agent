# @mcp-abap-adt/pg-vector-rag

[![Stand With Ukraine](https://raw.githubusercontent.com/vshymanskyy/StandWithUkraine/main/badges/StandWithUkraine.svg)](https://stand-with-ukraine.pp.ua)
[![License: LGPL v3](https://img.shields.io/badge/License-LGPL_v3-blue.svg)](https://www.gnu.org/licenses/lgpl-3.0)

PostgreSQL + pgvector backend for @mcp-abap-adt/llm-agent.

Provides:
- `PgVectorRag` — `IRag` implementation backed by `vector(dim)` columns (pgvector extension).
- `PgVectorRagProvider` — `IRagProvider` for session/user/global collections.

## Prerequisites

- PostgreSQL 13+
- `pgvector` extension installed (`CREATE EXTENSION IF NOT EXISTS vector;`)

## Install

```bash
npm install @mcp-abap-adt/pg-vector-rag pg
```

## Record embeddings

The existing documents table stores one row per vector. Row zero retains the
record's full text and metadata. Higher ordinals carry the vector and metadata
needed for isolation and expiry. PostgreSQL uses the table's existing cosine
index for the ordered candidate scan when available. The query ranks distinct
records by their best fragment and reads full rows for the winners. A short
index scan falls back to exact SQL aggregation. Replacement and deletion
update the record's rows in a single transaction.

### Upgrade an existing database

- **Runtime-managed per-collection tables.** The store migrates them on first
  use with its schema-management credentials.
- **Manually managed shared tables.** Apply the in-place migration as the schema
  owner before starting the upgraded runtime. With the default table name and
  a database search path containing the table, run:

  ```sh
  psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f ddl/migrations/001-fragment-ordinal.sql
  ```

- **Manually managed per-collection tables or custom shared names.** Generate
  the equivalent statement with
  `fragmentOrdinalMigrationSql(table, 'per-collection', schema)` or
  `fragmentOrdinalMigrationSql(table, 'shared', schema)` and execute it as
  the schema owner.

The migration is idempotent. Existing records keep their vectors and receive
ordinal zero. New shared deployments use `ddl/shared-layout.sql`. Injected
clients should provide a transaction runner pinned to one connection, or use
a dedicated connection. Configure `fragmentSizeChars` for embedders that do
not declare their capacity (default 2,048 Unicode code points).

## Minimal config

`PgVectorRagConfig.fallbackOnQueryEmbeddingError?: boolean` defaults to `true`:
if a caller-supplied query embedding rejects, the store tries its own embedder.
Set `fallbackOnQueryEmbeddingError: false` in `new PgVectorRag({ ... })` to return
the first failure as a failed `Result` without a second embedder call.
An explicit `TextOnlyEmbedding` is always embedded once by the store, and its
failure is returned without retrying. Successful caller embeddings are reused.

```yaml
# the address only; the login is a credential
rag:
  store:
    type: pg-vector
    connectionString: postgres://host:5432/mydb
    collectionName: llm_agent_docs
    dimension: 1536
    autoCreateSchema: true
    credentialRef: RAG_PG          # the llm-agent binary reads RAG_PG_USER and RAG_PG_PASSWORD
```

In code: `new PgVectorRag({ connectionString: 'postgres://host:5432/mydb', credential: staticLogin(user, password), … })`
— a connection string carrying `user:pass` is refused at construction.

See the monorepo root README for full configuration surface.

## Catalog and the rights it needs

`PgVectorRagProvider` keeps one record per collection in a catalog table of its own
(`rag_collection_catalog` by default, `catalogTable` to rename it). `createCollection` creates the
collection's table and then writes its record; `deleteCollection` deletes the record first, then
drops the table; `describeCollections` reads the catalog back. The account the connection uses needs:

| with `autoCreateSchema` | rights |
|---|---|
| `true` (default) | `CREATE` on the schema (the catalog table on first use, one table per collection); `SELECT`, `INSERT`, `DELETE` on the catalog; ownership of the collection tables it creates (for `DROP TABLE`); the `vector` extension installed, or the right to create it |
| `false` | no creating DDL is issued: the operator creates the catalog with `createCatalogTableSql(table)` (exported) and each collection table. The account needs `SELECT`, `INSERT`, `DELETE` on the catalog, read and write on the collection tables, and ownership of them — the flag governs creation only, and `deleteCollection` still drops the table |

Without those rights `createCollection` fails where it used to succeed. A collection created before
this release has a table and no record: take it over once with
`createCollection(..., { adoptExisting: true })`.

## Shared table layout

By default every collection is its own table, created at runtime (`layout: 'per-collection'`). For
deployments where the application account has no DDL rights, set `layout: 'shared'`: one documents
table holds every collection (a `collection` column tells them apart) and one catalog table lists
them. Both are created outside the app, and **no DDL statement ever reaches the database at
runtime** (`CREATE`, `DROP`, `TRUNCATE`, `ALTER`, `IF NOT EXISTS`). The default stays
`per-collection`; without `layout` nothing changes.

```yaml
rag:
  store:
    type: pg-vector
    connectionString: postgres://host:5432/mydb
    collectionName: llm_agent_docs   # the value of the "collection" column
    dimension: 1536                  # must equal the deployed vector(n)
    layout: shared
    # documentsTable: rag_documents  # default
    credentialRef: RAG_PG
```

In code: `layout: 'shared'` and `documentsTable` on `PgVectorRag` / `PgVectorRagProvider`; the
provider also takes `catalogTable`. In `shared` the defaults are `rag_documents` and
`rag_collections` (exported as `SHARED_DOCUMENTS_TABLE`, `SHARED_CATALOG_TABLE`). Every shared
identifier is quoted and lower case (columns `"collection"`, `"id"`, `"text"`, `"vector"`,
`"metadata"`, `"created_at"`; primary key `("collection", "id")`). When the connection sets
`schema`, every shared statement and the startup check qualify the tables with it. Table names
follow the usual rule `[a-zA-Z_][a-zA-Z0-9_]{0,62}`; HDI namespaces do not apply to Postgres.

`autoCreateSchema` is `false` by default in `shared`; setting it to `true` explicitly throws
`RagError` `INVALID_CONFIG` at construction. The `vector` extension is then yours to install.

The error codes are exported as constants — `SHARED_LAYOUT_NOT_DEPLOYED`, `INVALID_CONFIG`, `INVALID_VECTOR` — so a consumer can branch on `error.code === SHARED_LAYOUT_NOT_DEPLOYED` without a string literal. A `layout` other than `'per-collection'` or `'shared'` is `INVALID_CONFIG` at construction.

### Deploying the tables

The package ships `ddl/shared-layout.sql` (published with it): `CREATE EXTENSION IF NOT EXISTS
vector`, the catalog and documents tables. Run it once
as a privileged account (`psql -f node_modules/@mcp-abap-adt/pg-vector-rag/ddl/shared-layout.sql`).
The script includes a dollar-quoted trigger body. Execute it as a complete script.
Grant the application account `SELECT`, `INSERT`, `UPDATE`, `DELETE` on these tables.

### The dimension rule

The shipped DDL is `vector(1536)` (`SHIPPED_DIMENSION`). For an embedder with another dimension,
generate the script:

```ts
import { sharedLayoutSql } from '@mcp-abap-adt/pg-vector-rag';

sharedLayoutSql({ dimension: 1024 }); // documentsTable, catalogTable are optional
```

`sharedLayoutSql` has no `schema` option and its statements are unqualified. To deploy into a schema
set by the connection's `schema`, run the script with that schema first on the `search_path`
(`SET search_path TO myschema;` before the script) or qualify the table names by hand.

On its first operation (lazily; a success is remembered, a failure is retried) a store or provider
checks that the tables exist and that the `vector` column has exactly the configured `dimension`.
It never calls the embedder. A missing table or a different dimension fails every operation with
`RagError` `SHARED_LAYOUT_NOT_DEPLOYED`, naming the table, the found and the expected dimension; a
driver error during the check is `HEALTH_CHECK_ERROR`. `healthCheck()` runs the same check. A direct
store checks the documents table only; the provider checks both.

Vectors are validated before any SQL: a non-finite component is refused in both layouts, a length
other than `dimension` only in `shared` (callers see `UPSERT_ERROR` / `QUERY_ERROR` whose message
names the lengths).

### Semantics

- A direct store reads and writes its `collectionName` as the `collection` value and needs no
  catalog row.
- A collection "exists" when its catalog record exists or the documents table holds rows for it.
  `listCollections` returns the union of both; `createCollection` for a name that has rows but no
  record returns `OrphanStoreError` unless `adoptExisting: true`, which writes the record and keeps
  the rows.
- `deleteCollection` deletes the collection's documents first, then its record (the per-collection
  layout deletes the record first); `clearAll` deletes only that collection's rows.
- **A handle is not tied to its collection.** In `shared`, a handle obtained before `deleteCollection` can still write: it only writes rows with its `collection` value, which no longer needs a record. Those rows become an orphan — listed by `listCollections`, and `createCollection` of that name returns `OrphanStoreError` until `adoptExisting: true` or the rows are removed. (In `per-collection` such a write fails, because the table is gone.) Consumers must drop the handles of a deleted collection.

## Scan, filtered delete and catalog update

The store implements `IRagScanner` and `IRagFilteredDeleter`, and the provider implements `IRagCatalogUpdater` (guards `isRagScanner`, `isRagFilteredDeleter`, `isRagCatalogUpdater` from `@mcp-abap-adt/llm-agent`). The library wrappers (`OverlayRag`, `SessionScopedRag`, ...) do not forward them; use the provider's handle.

- `scan({ filter?, pageSize?, cursor? })` returns `{ records, cursor? }`: `id`, `text`, `metadata`, never a vector, expired records included. `filter` is strict string equality on `userId`, `sessionId`, `namespace`. `pageSize` is a positive integer (default `DEFAULT_SCAN_PAGE_SIZE`, 500), otherwise `INVALID_ARGUMENT`; a filter value that is not a string and a cursor this store did not issue are `INVALID_ARGUMENT` too. **Only a missing `cursor` ends the scan**: a page may be short or empty while a cursor is still returned. `id` is `metadata.id` when the record has one, otherwise the `id` column; the round trip into `getById` / `deleteById` is guaranteed only for records written with an id.
- `deleteWhere(filter)` deletes the matching records of this collection only and returns `{ deleted }`. An empty filter is `INVALID_ARGUMENT`. It is exact against a snapshot, not atomic: one `DELETE ... RETURNING` with the strict predicates, and the count is the rows it returned. A matching record inserted while it runs may survive; repeat the call if you need to.
- An aborted `signal` gives `ABORTED`. `deleteWhere` is one statement, so the abort is checked only before it: `ABORTED` always means nothing was deleted (`Aborted after deleting 0 record(s)`), never "after deleting N".
- `updateCollection(storeName, { collectionName?, attributes? })` is one `UPDATE` of the catalog row by `store_name`. `attributes` replaces the stored attributes as a whole; `storeName`, `scope` and the owner never change. A missing record is `RAG_COLLECTION_NOT_FOUND`, an empty patch or a `collectionName` that is not a non-empty string `INVALID_ARGUMENT`, an attribute value that cannot be stored `RAG_INVALID_ATTRIBUTES`.

In `shared` layout both run the startup check first and return its failure unchanged (`SHARED_LAYOUT_NOT_DEPLOYED` / `HEALTH_CHECK_ERROR`); no DDL runs, and `deleteWhere` stays inside its own `collection` value.

The scan cursor is a key-set cursor on the primary key, stable under concurrent inserts. `scan` and `deleteWhere` are strict on JSON strings, while per-collection `query` keeps its existing `->>` semantics, so the two can differ there.
See [INTEGRATION.md](../../docs/INTEGRATION.md#scan-filtered-delete-and-catalog-update).

## License

**GNU Lesser General Public License v3.0 only** (`LGPL-3.0-only`) — see
[`LICENSE`](LICENSE) (LGPL) and [`GPL-3.0.txt`](GPL-3.0.txt) (the GPL it layers
permissions onto; both are required, the LGPL is not standalone).

Copyright © 2025–2026 Oleksii Kyslytsia

Importing this package, or running it behind an HTTP endpoint, does not place
your program under the LGPL — the licence asks that modifications *to this
library* stay free and that your users can substitute their own build.
Versions up to and including v20.9.5 were MIT and stay MIT; the change is not
retroactive. Full detail, including what to do if you redistribute:
[docs/LICENSING.md](https://github.com/fr0ster/llm-agent/blob/main/docs/LICENSING.md).

## Listing and record cache

`PgVectorRag.list(params?, options?)` lists records directly from the database in
bounded keyset pages in both layouts. `limit` defaults to 100 (range 1–1000);
`includeText` defaults to false. Filters support strict string equality on `userId`,
`sessionId`, and `namespace`, intersected with `options.ragFilter`. Expired records
are included. Pass the returned opaque `cursor` to continue; only an absent cursor
means completion, and filtered pages can be empty. Cursors are bound to the backend,
physical store and effective filter. Concurrent changes can affect subsequent pages.
Listing returns detached finite JSON metadata and no vectors or scores. It supports
`options.signal`; a non-cancellable SQL operation settles and its late result is suppressed.

Both `PgVectorRagConfig` and `PgVectorRagProviderConfig` accept:

```ts
recordCache: { maxEntries: 1000, maxBytes: 16 * 1024 * 1024, ttlMs: 5000 }
// Or recordCache: false to disable it.
```

These are the defaults; each option must be a positive finite safe integer. The
provider option overrides the connection option. Standalone collections have their
own cache; all handles from one provider share its bounded LRU and invalidation
coordinator. `provider.close()` releases cache entries and retires active cache handles.
The byte bound counts serialized UTF-8 records; oversized or unsafe legacy metadata
records are skipped. Misses and errors are never cached. Returned records are detached.

Only successful full `getById` reads are cached. TTL starts when the originating
read starts and never slides on access. External writes can remain invisible to
`getById` until TTL expires (plus backend visibility delay); an expired read failure
returns an error. `list`, `scan`, and `query` always read the database and never fill
this cache. Scoped `getById` calls bypass it.

Writes evict only their submitted ids before submission and after settlement, even
on failure or uncertain commit. Reads overlapping those writes cannot refill their
entries. Filtered deletion derives ids from database records. Clearing or deleting a
store evicts that store while preserving other stores. There is no cross-process
coherence, revision check, locking protocol for edits, or snapshot across pages.
Submit complete replacement text and metadata for edits; caches are read conveniences.

The opt-in `rag-list-live.test.ts` tests run both layouts and two-provider TTL
visibility against a real database. Set `RAG_SQL_LISTING_INTEGRATION=1` and `PG_TEST_URL`
when running the package tests. They require DDL rights for temporary, uniquely
named test tables and remove those tables afterwards. Normal test runs skip them.


## Role and session-binding persistence

Run `migratePgVectorRagAccess(provider)` before serving requests and check its
`Result`. The idempotent migration creates `rag_collection_roles` alongside
`rag_roles`, `rag_role_assignments`, and `rag_session_bindings`. Legacy role-owned
catalog entries and records tagged `ownerScope: 'role'` remain unchanged and are
reported for administrative resolution. They are never converted to global data.

`createPgVectorRagAccessStores(provider)` returns `{ roles, roleAdmin, bindings }`
from the same persistence. Pass `{ decision, roles, bindings }` as `RagAccess`;
keep `roleAdmin` in trusted host administration code. A collection has one session,
user, or global owner plus zero or more bound roles. Call
`roleAdmin.bindCollection(collectionName, roleId)` to share an existing collection.
A missing role or collection is refused. Delete a role only after revoking every
assignment and unbinding every collection; otherwise deletion returns `RoleInUseError`.

Access requires the owner or at least one bound role and the host decision.
Global reads remain available to everyone subject to that decision; global writes
require an admin and a write decision. Admin status does not bypass other owners.
Retrieval applies the collection owner's record filter before top-k; `roleId` is
not a record identity key. Access-check errors deny access.

Role deletion and collection binding lock the same role row in a transaction.

## Ordered record reads

`PgVectorRag.readOrdered` implements the core `IRagOrderedReader` contract
for canonical UTC ISO `metadata.createdAt` values in both table layouts.
It uses primary-fragment metadata, a timestamp/ID keyset cursor, binary
collation, and partial B-tree expression indexes for both directions
(undated records always last). Caller scope and filters are applied in SQL.

Automatic per-collection schema setup and provider collection creation
install the indexes idempotently. New shared-layout deployments get them
from `sharedLayoutSql` / `ddl/shared-layout.sql`. Existing shared deployments
must apply `ddl/migrations/002-ordered-created-at.sql` after the fragment
ordinal migration; for a custom table/schema or an externally managed
per-collection table, run the statements from
`orderedIndexSql(table, layout, schema)` with a DDL-capable deployment user.
Shared-layout application connections continue to issue no DDL.
