---
"@mcp-abap-adt/llm-agent": minor
"@mcp-abap-adt/qdrant-rag": minor
"@mcp-abap-adt/pg-vector-rag": minor
"@mcp-abap-adt/hana-vector-rag": minor
---

Add the optional `IRagOrderedReader` capability for scoped, cursor-based reads of records by `metadata.createdAt`. Support ascending and descending order, deterministic ID ties, undated records last, and caller-selected page sizes in both in-process stores and all three database backends. Include a PostgreSQL shared-layout index migration and idempotent Qdrant datetime index creation.
