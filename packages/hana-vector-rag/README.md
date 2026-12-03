# @mcp-abap-adt/hana-vector-rag

[![Stand With Ukraine](https://raw.githubusercontent.com/vshymanskyy/StandWithUkraine/main/badges/StandWithUkraine.svg)](https://stand-with-ukraine.pp.ua)
[![License: LGPL v3](https://img.shields.io/badge/License-LGPL_v3-blue.svg)](https://www.gnu.org/licenses/lgpl-3.0)

SAP HANA Cloud Vector Engine backend for [@mcp-abap-adt/llm-agent](https://www.npmjs.com/package/@mcp-abap-adt/llm-agent).

Provides:
- `HanaVectorRag` — `IRag` implementation backed by `REAL_VECTOR(dim)` columns.
- `HanaVectorRagProvider` — `IRagProvider` for session/user/global collections.

## Install

```bash
npm install @mcp-abap-adt/hana-vector-rag @sap/hana-client
```

## Record embeddings

The existing documents table stores one `REAL_VECTOR` row per fragment.
Row zero retains the full text and metadata. Higher ordinals carry the vector
and fields needed for isolation and expiry. HANA ranks distinct records by
their best cosine similarity, using the existing vector index for the
ordered candidate scan when available. It reads full rows only for the
winners. Replacement and deletion update the record's rows in one transaction.

### Upgrade an existing database

- **Runtime-managed per-collection tables.** The store migrates them on first
  use with its schema-management credentials.
- **Shared HDI layout.** Redeploy the updated `ddl/RAG_DOCUMENTS.hdbtable`
  under the same name. HDI preserves the table's data across the schema
  update, and the new key column defaults to zero. The HDI artifact list is
  unchanged.
- **Manually managed shared tables.** Execute
  `ddl/migrations/001-fragment-ordinal.sql` in the target schema before
  starting the upgraded runtime. Run the file as one anonymous SQLScript
  block, for example:

  ```sh
  hdbsql -U MY_HANA_KEY "$(cat ddl/migrations/001-fragment-ordinal.sql)"
  ```

  Select the target schema for the session before executing the block. For a manually managed per-collection
  table or a custom shared name, execute
  `fragmentOrdinalMigrationSql(table, 'per-collection')` or
  `fragmentOrdinalMigrationSql(table, 'shared')` as the schema owner.

The manual migration is idempotent. Existing records keep their vectors and
receive ordinal zero. For new plain SQL deployments use `ddl/shared-layout.sql`.
Injected HANA clients need a transaction callback for document writes and
filtered deletes. Configure `fragmentSizeChars` for embedders that do not
declare their capacity (default 2,048 Unicode code points).

## Minimal config

`HanaVectorRagConfig.fallbackOnQueryEmbeddingError?: boolean` defaults to `true`:
if a caller-supplied query embedding rejects, the store tries its own embedder.
Set `fallbackOnQueryEmbeddingError: false` in `new HanaVectorRag({ ... })` to return
the first failure as a failed `Result` without a second embedder call.
An explicit `TextOnlyEmbedding` is always embedded once by the store, and its
failure is returned without retrying. Successful caller embeddings are reused.

```yaml
# the address only; the login is a credential (required — HANA has no anonymous login)
rag:
  store:
    type: hana-vector
    connectionString: hdbsql://host:443
    collectionName: llm_agent_docs
    dimension: 1536
    autoCreateSchema: true
    credentialRef: RAG_HANA          # the llm-agent binary reads RAG_HANA_USER and RAG_HANA_PASSWORD
```

In code: `new HanaVectorRag({ connectionString: 'hdbsql://host:443', credential: staticLogin(user, password), … })`
— `credential` is **required**, and a bare-string `connection` is refused at construction.

See the monorepo root README for full configuration surface.

## Catalog and the rights it needs

`HanaVectorRagProvider` keeps one record per collection in a catalog table of its own
(`rag_collection_catalog` by default, `catalogTable` to rename it), in the configured schema or the
connection's current one. `createCollection` creates the collection's table and then writes its
record; `deleteCollection` deletes the record first, then drops the table; `describeCollections`
reads the catalog back. The database user the connection uses needs:

| with `autoCreateSchema` | rights |
|---|---|
| `true` (default) | `CREATE ANY` on the schema (the catalog table on first use, one table per collection); `SELECT`, `INSERT`, `DELETE` on the catalog; `DROP` on the collection tables (it owns those it created); `SELECT` on `SYS.TABLES` (granted to `PUBLIC` by default) |
| `false` | no creating DDL is issued: the operator creates the catalog with `createCatalogTableSql(table)` (exported) and each collection table. The user needs `SELECT`, `INSERT`, `DELETE` on the catalog, `SELECT`, `INSERT`, `UPDATE`, `DELETE` on the collection tables, and `DROP` on them — the flag governs creation only, and `deleteCollection` still drops the table |

Without those rights `createCollection` fails where it used to succeed. A collection created before
this release has a table and no record: take it over once with
`createCollection(..., { adoptExisting: true })`.

## Shared table layout (HDI)

By default every collection is its own table, created at runtime (`layout: 'per-collection'`).
That cannot work in an **SAP HANA HDI container** (the standard `hana` / `hdi-shared` service on
BTP): tables there are created only at deploy time, by the HDI deployer, and the application runs
as the **runtime user**, which has DML rights but no DDL. For that case set `layout: 'shared'`: one
documents table holds every collection (a `COLLECTION` column tells them apart) and one catalog
table lists them. Both are deployed outside the app, and **no DDL statement ever reaches the
database at runtime** (`CREATE`, `DROP`, `TRUNCATE`, `ALTER`). The default stays `per-collection`;
without `layout` nothing changes.

```yaml
rag:
  store:
    type: hana-vector
    connectionString: hdbsql://host:443
    collectionName: llm_agent_docs   # the value of the COLLECTION column
    dimension: 1536                  # must equal the deployed REAL_VECTOR(n)
    layout: shared
    # documentsTable: RAG_DOCUMENTS  # default
    credentialRef: RAG_HANA
```

In code: `layout: 'shared'` and `documentsTable` on `HanaVectorRag` / `HanaVectorRagProvider`; the
provider also takes `catalogTable`. In `shared` the defaults are `RAG_DOCUMENTS` and
`RAG_COLLECTIONS` (exported as `SHARED_DOCUMENTS_TABLE`, `SHARED_CATALOG_TABLE`). Every shared
identifier is quoted and upper case (`"RAG_DOCUMENTS"`, columns `"COLLECTION"`, `"ID"`, `"TEXT"`,
`"VECTOR"`, `"METADATA"`, `"CREATED_AT"`; primary key `("COLLECTION", "ID")`). The tables are
resolved in the connection's current schema, which for an HDI runtime user is the container
schema. Table names follow the usual rule `[a-zA-Z_][a-zA-Z0-9_]{0,62}`; **HDI namespaces
(`.hdinamespace`, `a.b::NAME`) are not supported in this release** — deploy into a container
without a namespace.

`autoCreateSchema` is `false` by default in `shared`; setting it to `true` explicitly throws
`RagError` `INVALID_CONFIG` at construction.

The error codes are exported as constants — `SHARED_LAYOUT_NOT_DEPLOYED`, `INVALID_CONFIG`, `INVALID_VECTOR` — so a consumer can branch on `error.code === SHARED_LAYOUT_NOT_DEPLOYED` without a string literal. A `layout` other than `'per-collection'` or `'shared'` is `INVALID_CONFIG` at construction.

### Deploying the tables

The package ships `ddl/` (published with it):

- `RAG_DOCUMENTS.hdbtable`, `RAG_COLLECTIONS.hdbtable`, `rag_roles.hdbtable`,
  `rag_role_assignments.hdbtable`, `rag_collection_roles.hdbtable`, `rag_session_bindings.hdbtable`,
  `rag_role_assignments_role_fk.hdbconstraint`, `rag_collection_roles_role_fk.hdbconstraint`, `.hdiconfig` — for the HDI deployer;
- `shared-layout.sql` — the same tables as plain SQL (catalog first), for a classic schema or
  manual use.

Copy all ten artifacts (seven `.hdbtable` and three `.hdbconstraint` files) into the `src/` of your db module (next to your own artifacts) and **merge** the `hdbtable` and `hdbconstraint` plugin entries of the shipped `.hdiconfig` into the db module's existing `.hdiconfig` — do not copy it over your own file, which usually lists more plugins (create it from the shipped one only if the module has none). Then run
`@sap/hdi-deploy` with the container's **design-time user** (`hdi_user`); on Cloud Foundry that is
the deployer app bound to the HDI service instance. The application itself is bound to the same
instance and connects as the **runtime user** (`..._RT`), which only needs `SELECT`, `INSERT`,
`UPDATE`, `DELETE` on these tables. A working example is in
`test/integration/sql-shared-table/` of the repository.


The required `.hdiconfig` entries are:

```json
{
  "file_suffixes": {
    "hdbtable": { "plugin_name": "com.sap.hana.di.table" },
    "hdbconstraint": { "plugin_name": "com.sap.hana.di.constraint" }
  }
}
```

Foreign keys are separate artifacts because HDI tables cannot reference other
objects. The quoted lowercase table names and uppercase `"ROLE_ID"` columns
match the runtime schema, where unquoted `role_id` becomes `ROLE_ID`.

### The dimension rule

The shipped DDL is `REAL_VECTOR(1536)` (`SHIPPED_DIMENSION`). For an embedder with another
dimension, generate the files instead of using the shipped ones:

```ts
import {
  sharedCatalogHdbtable,
  sharedDocumentsHdbtable,
  sharedLayoutSql,
} from '@mcp-abap-adt/hana-vector-rag';

sharedDocumentsHdbtable('RAG_DOCUMENTS', 1024); // documents table
sharedCatalogHdbtable('RAG_COLLECTIONS');       // body of RAG_COLLECTIONS.hdbtable
sharedLayoutSql({ dimension: 1024 });           // plain SQL (documentsTable, catalogTable optional)
```

On its first operation (lazily; a success is remembered, a failure is retried) a store or provider
checks that the tables exist and that the `"VECTOR"` column has exactly the configured
`dimension`. It reads the catalog views only; it never calls the embedder. A missing table or a
different dimension fails every operation with `RagError` `SHARED_LAYOUT_NOT_DEPLOYED`, naming the
table, the found and the expected dimension; a driver error during the check is
`HEALTH_CHECK_ERROR`. `healthCheck()` runs the same check. A direct store checks the documents
table only; the provider checks both.

Vectors are validated before any SQL: a non-finite component is refused in both layouts, a length
other than `dimension` only in `shared` (callers see `UPSERT_ERROR` / `QUERY_ERROR` whose message
names the lengths).

### Semantics

- A direct store reads and writes its `collectionName` as the `COLLECTION` value and needs no
  catalog row.
- A collection "exists" when its catalog record exists or the documents table holds rows for it.
  `listCollections` returns the union of both; `createCollection` for a name that has rows but no
  record returns `OrphanStoreError` unless `adoptExisting: true`, which writes the record and keeps
  the rows.
- `deleteCollection` deletes the collection's documents first, then its record (the per-collection
  layout deletes the record first); `clearAll` deletes only that collection's rows.
- **A handle is not tied to its collection.** In `shared`, a handle obtained before `deleteCollection` can still write: it only writes rows with its `COLLECTION` value, which no longer needs a record. Those rows become an orphan — listed by `listCollections`, and `createCollection` of that name returns `OrphanStoreError` until `adoptExisting: true` or the rows are removed. (In `per-collection` such a write fails, because the table is gone.) Consumers must drop the handles of a deleted collection.

## Scan, filtered delete and catalog update

The store implements `IRagScanner` and `IRagFilteredDeleter`, and the provider implements `IRagCatalogUpdater` (guards `isRagScanner`, `isRagFilteredDeleter`, `isRagCatalogUpdater` from `@mcp-abap-adt/llm-agent`). The library wrappers (`OverlayRag`, `SessionScopedRag`, ...) do not forward them; use the provider's handle.

- `scan({ filter?, pageSize?, cursor? })` returns `{ records, cursor? }`: `id`, `text`, `metadata`, never a vector, expired records included. `filter` is strict string equality on `userId`, `sessionId`, `namespace`. `pageSize` is a positive integer (default `DEFAULT_SCAN_PAGE_SIZE`, 500), otherwise `INVALID_ARGUMENT`; a filter value that is not a string and a cursor this store did not issue are `INVALID_ARGUMENT` too. **Only a missing `cursor` ends the scan**: a page may be short or empty while a cursor is still returned. `id` is `metadata.id` when the record has one, otherwise the `ID` column; the round trip into `getById` / `deleteById` is guaranteed only for records written with an id.
- `deleteWhere(filter)` deletes the matching records of this collection only and returns `{ deleted }`. An empty filter is `INVALID_ARGUMENT`. It is exact against a snapshot, not atomic: it selects the matching keys, filters them in the client with the strict rules (no `JSON_VALUE`, which would match `123` and `'123'` alike), deletes those keys in batches and returns exactly how many it deleted. A matching record inserted while it runs may survive; repeat the call if you need to.
- An aborted `signal` gives `ABORTED` (`Aborted after deleting N record(s)` once a delete has started).
- `updateCollection(storeName, { collectionName?, attributes? })` is one `UPDATE` of the catalog row by `store_name`. `attributes` replaces the stored attributes as a whole; `storeName`, `scope` and the owner never change. A missing record is `RAG_COLLECTION_NOT_FOUND`, an empty patch or a `collectionName` that is not a non-empty string `INVALID_ARGUMENT`, an attribute value that cannot be stored `RAG_INVALID_ATTRIBUTES`.

In `shared` layout both run the startup check first and return its failure unchanged (`SHARED_LAYOUT_NOT_DEPLOYED` / `HEALTH_CHECK_ERROR`); no DDL runs, and `deleteWhere` stays inside its own `COLLECTION` value.

The scan cursor is a key-set cursor on the primary key, stable under concurrent inserts; the filter is applied to each page in the client, which is why a page can come back short or empty.
See [INTEGRATION.md](../../docs/INTEGRATION.md#scan-filtered-delete-and-catalog-update).

## Connections, and `clientFactory` for per-session hydration

`openCollection` builds a collection's handles without a statement and without a connection; a
handle connects on its first query or write. Without `clientFactory`, each handle then opens a
connection of its own — one physical connection per collection handle, which nothing closes.
Per-session hydration opens every one of a caller's catalog records in every session, so a
deployment that hydrates per session should pass **`clientFactory` returning one shared client**:
every handle and the provider's own catalog work then run on that client.

```ts
const shared = await createHanaClient({ host, credential: staticLogin(user, password), collectionName: '_' });
new HanaVectorRagProvider({
  name: 'hana',
  embedder: symmetricEmbedder(myEmbedder), // writes with embedDocument, searches with embedQuery
  connection,
  clientFactory: () => shared,
});
```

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

`HanaVectorRag.list(params?, options?)` lists records directly from the database in
bounded keyset pages in both layouts. `limit` defaults to 100 (range 1–1000);
`includeText` defaults to false. Filters support strict string equality on `userId`,
`sessionId`, and `namespace`, intersected with `options.ragFilter`. Expired records
are included. Pass the returned opaque `cursor` to continue; only an absent cursor
means completion, and filtered pages can be empty. Cursors are bound to the backend,
physical store and effective filter. Concurrent changes can affect subsequent pages.
Listing returns detached finite JSON metadata and no vectors or scores. It supports
`options.signal`; a non-cancellable SQL operation settles and its late result is suppressed.

Both `HanaVectorRagConfig` and `HanaVectorRagProviderConfig` accept:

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
visibility against a real database. Set `RAG_SQL_LISTING_INTEGRATION=1` and `VCAP_SERVICES` with a `hana[0].credentials` binding
when running the package tests. They require DDL rights for temporary, uniquely
named test tables and remove those tables afterwards. Normal test runs skip them.

### RAG access persistence

Run `migrateHanaVectorRagAccess(provider)` before serving requests and check its
`Result`. The idempotent migration creates `rag_collection_roles` alongside
`rag_roles`, `rag_role_assignments`, and `rag_session_bindings`. Legacy role-owned
catalog entries and records tagged `ownerScope: 'role'` remain unchanged and are
reported for administrative resolution. They are never converted to global data.

`createHanaVectorRagAccessStores(provider)` returns `{ roles, roleAdmin, bindings }`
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

Deploy the seven tables and three foreign keys listed under [Deploying the tables](#deploying-the-tables). Merge the
shipped `.hdiconfig` table and constraint plugins into your deployment configuration. Migration
skips DDL for existing tables. Role deletion, assignment and binding lock the same
role row in a pinned transaction. Custom clients must supply `HanaClient.transaction`.

## Ordered record reads

`HanaVectorRag.readOrdered` implements the core `IRagOrderedReader` contract
in both table layouts. It selects primary fragments only and uses
`JSON_VALUE(... RETURNING NVARCHAR(5000))` on canonical UTC ISO
`metadata.createdAt`, with a timestamp/ID keyset cursor and binary ID
comparison. The database applies ordering, caller scope, filters and limit;
no collection scan or client-side sort is required. Undated records come
last in both directions.
