# @mcp-abap-adt/llm-agent

[![Stand With Ukraine](https://raw.githubusercontent.com/vshymanskyy/StandWithUkraine/main/badges/StandWithUkraine.svg)](https://stand-with-ukraine.pp.ua)
[![License: LGPL v3](https://img.shields.io/badge/License-LGPL_v3-blue.svg)](https://www.gnu.org/licenses/lgpl-3.0)

Core interfaces, types, and lightweight default implementations for LLM agent orchestration.

This package is the abstraction layer consumed by `@mcp-abap-adt/llm-agent-libs` (and transitively by `@mcp-abap-adt/llm-agent-server`) and by downstream applications that want to build their own agent on our interfaces. It ships:

- All `I*` interfaces (IRag, IRagEditor, IRagProvider, IRagRegistry, ILlm, IMcpClient, IPipeline, IClientAdapter, ILlmApiAdapter, IToolCache, ILogger, etc.)
- Shared types (Message, ToolCall, RagMetadata, CallOptions, Result, errors)
- Lightweight RAG implementations (InMemoryRag, VectorRag, QdrantRag, InMemoryRagProvider, VectorRagProvider, QdrantRagProvider, SimpleRagRegistry, SimpleRagProviderRegistry, edit strategies, id strategies, corrections module, overlay rags, MCP tool factory)
- Library helpers usable when embedding SmartAgent in your own server:
  - **Resilience**: `CircuitBreaker`, `CircuitBreakerLlm`, `FallbackRag`, and the embedder chain — `BatchChunkingEmbedder`, `RetryEmbedder`/`withRetry`, `CircuitBreakerEmbedder`/`withCircuitBreaker`, `composeResilientEmbedder` (all capability-preserving factories)
  - **LLM call policies**: `NonStreamingLlmCallStrategy`, `StreamingLlmCallStrategy`, `FallbackLlmCallStrategy`
  - **Tool cache**: `ToolCache`, `NoopToolCache`
  - **API adapters** (Anthropic Messages / OpenAI Chat Completions ↔ SmartAgent): `AnthropicApiAdapter`, `OpenAiApiAdapter`, with `NormalizedRequest` / `ApiRequestContext` / `ApiSseEvent` / `AdapterValidationError`
  - **Client adapters**: `ClineClientAdapter`
  - **Tool utilities**: `normalizeAndValidateExternalTools`, `normalizeExternalTools`, `getStreamToolCallName`, `toToolCallDelta`

For the full default agent runtime (SmartAgent assembly, providers wiring), install `@mcp-abap-adt/llm-agent-libs`. For the HTTP server and CLI binaries, install `@mcp-abap-adt/llm-agent-server` (binary-only — not importable as a library). If you only need the helpers above and ship your own server, depending on `@mcp-abap-adt/llm-agent` is sufficient.

See the repo root for design specs, migration notes, and architectural docs.

## Record embeddings

A vector store keeps one full text per record. It embeds long text in ordered
fragments, preferring paragraph and line breaks, and ranks a record by its
highest fragment cosine score. Hybrid strategies calculate keyword scores
from the full text. A short record and a precomputed write each store one vector.

An embedder can implement the optional `getMaxInputChars(options?)` capability.
It returns the Unicode code points allowed in one input, or `undefined` when the
provider does not report a capacity. Token-based providers can report a
conservative character allowance. Stores use `fragmentSizeChars` (default 2048)
when capacity is undeclared. All fragments together retain the original text, including intact CRLF pairs.
VectorRag deduplicates anonymous writes by exact full text. Precomputed writers
accept either a single `number[]` or an ordered set of fragment vectors
`number[][]`. Update custom writers to accept both shapes.
The retrieval adapters forward document capacity and batch support, including
declared batch sizes. Stored document inputs pass through embedder
composition in full, regardless of `maxInputChars`. For a 429, the store
waits for Retry-After and retries until it succeeds, the caller aborts, or a
different error occurs. VectorRag applies configured document enrichers before
storing and embedding the record.

## Query embedding fallback

`VectorRagConfig.fallbackOnQueryEmbeddingError?: boolean` defaults to `true`:
if a caller-supplied query embedding rejects, `VectorRag` tries its own embedder.
Set it to `false` to return the first failure as a failed `Result` without a
second embedder call:

```typescript
const rag = new VectorRag(embedder, { fallbackOnQueryEmbeddingError: false });
```

An explicit `TextOnlyEmbedding` is always embedded once by the store. If query
preprocessors change the text, the transformed query is embedded once; a failure
is returned without fallback under either policy. Successful caller embeddings
are reused when the text is unchanged.

## Migration from 12.0.0

Symbols that briefly appeared only in `@mcp-abap-adt/llm-agent-server@12.0.0` are now in their dedicated packages:

| Symbol(s) | Was (12.0.0) | Now (12.0.1) |
|---|---|---|
| `MCPClientWrapper`, `McpClientAdapter`, `LazyConnectionStrategy`, `PeriodicConnectionStrategy`, `NoopConnectionStrategy`, `createDefaultMcpClient` | `@mcp-abap-adt/llm-agent-server` | `@mcp-abap-adt/llm-agent-mcp` |
| `makeRag`, `resolveEmbedder`, `prefetchEmbedderFactories`, `prefetchRagFactories`, `resolvePrefetchedEmbedder`, `resolveRag`, `builtInEmbedderFactories`, related types | `@mcp-abap-adt/llm-agent-server` | `@mcp-abap-adt/llm-agent-rag` |
| `SmartAgentBuilder`, `SessionManager`, `HistoryMemory`, `HistorySummarizer`, `DefaultPipeline`, `PipelineExecutor`, `HealthChecker`, `ConfigWatcher`, `FileSystemPluginLoader`, skill managers, `RetryLlm`, `RateLimiterLlm`, `TokenBucketRateLimiter`, `LlmReranker`/`NoopReranker`, `InMemoryMetrics`/`NoopMetrics`, `NoopTracer`, `NoopValidator`, `LlmAdapter`, `LlmProviderBridge`, `makeLlm`, `makeDefaultLlm`, `DefaultModelResolver` | `@mcp-abap-adt/llm-agent-server` | `@mcp-abap-adt/llm-agent-libs` |
| Interfaces: `IMetrics`, `ITracer`, `ISessionManager`, `IPluginLoader`, `IReranker`, `IOutputValidator`, `IModelResolver`, `IMcpConnectionStrategy`, `IPipeline`, pipeline DSL types, health DTOs | `@mcp-abap-adt/llm-agent-server` | `@mcp-abap-adt/llm-agent` |

`makeLlm`, `makeDefaultLlm`, and `makeRag` are now **async** (`Promise<ILlm>` / `Promise<IRag>`). Direct callers add one `await`. `makeRag` auto-prefetches the backends it needs — no manual warm-up required. `resolveEmbedder(cfg, options)` remains synchronous and is intended for hot-path callers that need sync resolution — call `prefetchEmbedderFactories([...])` once at startup before using this sync resolver. Consumers that build SmartAgent only via `SmartAgentBuilder` are unaffected (the builder's `build()` is already async).

**Since v27:** makeLlm, makeDefaultLlm and DefaultModelResolver (llm-agent-libs) and resolveRag, resolvePrefetchedEmbedder and builtInEmbedderFactories (llm-agent-rag) are removed — see docs/MIGRATION-v27.md.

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

## Usage analytics

The additive usage contract is exported here: `USAGE_SCHEMA_VERSION` (1),
`UsageContext`, the discriminated `UsageRecord`/`UsageInput` unions,
`UsageOperation`, `IUsageRecorder`, `IUsageControl`, `IUsageTransport`,
`IUsageSink` and `UsageDeliveryError`. Record kinds are `llm.call`,
`embedding.call`, `tool.call`, `task` and scalar-valued `x.*` extensions.
`UsageInput` requires each kind's fields; the recorder supplies schema, id and time.

`IUsageRecorder.record(input): void` never throws or awaits. `with(context)`
returns an isolated scoped recorder. `CallOptions` and `LLMCallOptions` accept
optional `usage` and `usageOp`; `ISubAgentInput` accepts `usage`.
`noopUsageRecorder` is the dependency-free default. Providers own physical
request records, MCP owns dispatch records, and TaskBoard owns task ends;
wrappers propagate context and operation coordinates rather than double-recording.

Implement `IUsageRecorder` to replace collection completely, or use
`@mcp-abap-adt/llm-usage` and replace only its transport or sink. The
[usage overview](../../docs/USAGE_ANALYTICS.md) links the design, examples,
delivery and loss guarantees, and the completeness suite. Records and custom
labels must never contain prompts, documents, tool arguments, results or secrets.

## Dialogue wait contracts

`TaskEvent.kind` includes `started`, terminal `done` / `failed` / `stopped`, and
non-terminal `long_running`. The latter does not change task or plan state and
carries no usage; only terminal outcomes contribute to `PlannerMessage.usage.tasks`.

`DialogueSignals` catalog v1 adds `dialogue.wait` without changing
`DIALOGUE_SIGNALS_VERSION`: this is an additive signal. Its payload is
`{ tasks: Array<{ id: string; worker: string; goal: string; state: 'queued' | 'running';
elapsedMs: number; toolCalls?: number; maxToolCalls?: number }> }`.
Elapsed time starts at `startedAt`, falling back to `createdAt`.
See [dialogue planner behavior and options](../../docs/PIPELINES.md#dialogue-planner).

## Dialogue task completion signals

Catalog v1 also adds `dialogue.task.finish` without changing
`DIALOGUE_SIGNALS_VERSION`. Its payload is
`{ taskId: string; runId: string; output: string; tool?: string }`, addressed with the dialogue
session id as `source` and unique run id as retention `key`.

`DialogueSession.open({ id, signals, ... })` passes a per-run
`IDialogueTaskContext` through `ISubAgentInput.dialogueTask` and
`CallOptions.dialogueTask`, including calls to host MCP tools. A host tool can use:

```typescript
import { finishDialogueTask, type CallOptions } from '@mcp-abap-adt/llm-agent';

function submitVerdict(output: string, options?: CallOptions): void {
  // Persist the verdict first, then finish the current worker successfully.
  if (options?.dialogueTask) {
    finishDialogueTask(options.dialogueTask, output, 'submit_verdict');
  }
}
```

The helper signature is `finishDialogueTask(task: IDialogueTaskContext,
output: string, tool?: string): void`. The context exposes `taskId`, `runId`, `source`,
`signals: ISignalEmitter<DialogueSignals>` and `readFinish()`.
Hosts may instead call `task.signals.emit('dialogue.task.finish',
{ taskId: task.taskId, runId: task.runId, output }, task.source, task.runId)` directly.
For custom worker dispatch, `createDialogueTaskContext(signals, source, taskId)`
creates the context immediately before each run; never reuse it across retries.

Both pipeline and legacy tool loops read retained state after a complete tool
batch and before every LLM call, including the first. Completion returns the supplied output with
`finishReason: 'stop'`, no stopped marker or pending calls, and normal TaskBoard
`done` state, preserving usage, timing, counters and tool evidence. In-flight
tools complete normally. Each context receives a unique `runId`; only signals
matching that run, source, key and task id are accepted. This excludes both retained
signals and late emissions through old contexts, even when a task id is reused.
Retention is per run, so a late old finish cannot overwrite the current finish.
The final check follows synchronous `onActivity` and `onToolsSelected` callbacks.
An already started LLM call is not interrupted.
Retention is per run, so a late old finish cannot overwrite the current finish.
The final check follows synchronous `onActivity` and `onToolsSelected` callbacks.
An already started LLM call is not interrupted.
No timestamp or retained-object identity baseline is needed.

Use a retention-capable bus such as `createSignalBus<DialogueSignals>()` from
`@mcp-abap-adt/llm-signals`. Without a bus, with `noopEmitter`, or with a foreign
emitter without `last()`, normal completion continues, including the extra LLM
call. Emitter wrappers that expose only `emit`/`retire` also lose retention;
pass the original bus to the dialogue. Finish signals for other sources or task
ids are ignored. No subscription or async notification delivery is required.

## Listing RAG records

`InMemoryRag`, `VectorRag` and `QdrantRag` support optional `IRag.list(params?, options?)`.
Listing reads the store directly without embeddings or a cache, including expired
records. PostgreSQL and HANA support is planned for a later stage.

```typescript
if (rag.list) {
  let cursor: string | undefined;
  do {
    const result = await rag.list({ cursor, limit: 100, includeText: true });
    if (!result.ok) throw result.error;
    for (const record of result.value.records) console.log(record.id, record.text);
    cursor = result.value.cursor;
  } while (cursor !== undefined);
}
```

`limit` defaults to 100 and accepts integers from 1 to 1000. Text is omitted unless
`includeText` is true. Results contain detached finite JSON metadata and no scores
or vectors; unsupported stored metadata returns `RAG_INVALID_METADATA`. Filters use
strict string equality on `userId`, `sessionId` and `namespace`, intersected with
`CallOptions.ragFilter`. Conflicting constraints return an empty terminal page.
Cursors are opaque and bound to the backend, store and effective filter. Keep the
filter unchanged between pages; changing the limit or text projection is allowed.
Pages may be short or empty with a cursor; only its absence means completion.
Ordering is stable within an unchanged backend store, without snapshot isolation
across pages. Pass `CallOptions.signal` to cancel with an `ABORTED` result.


`composeResilientEmbedder` accepts `maxInputChars` (default `24000`, `0` disables). Single-input `embed` calls keep only the beginning of oversized input before calling the provider, including query embeddings built by the library. Stored record inputs and batch inputs are unchanged. Input-too-long errors are not retried. Usage schema 1 now includes optional `errorStatus` and `errorName` on failed LLM and embedding calls: the HTTP status from the cause chain and the root-cause class name. No error message is stored, since SDK messages may quote the request or the response.

## Planner references and cache usage

An open `PlannerRequestRecord.transcript` may carry a `plannerReference` alongside
an assistant message: a compact projection of a delivered answer. `content`
retains the verbatim reply. Persistence preserves both across restart; the
reference is not sent as provider message metadata.

`LlmUsage` and `llm.call` usage records accept optional `cachedInputTokens` and
`cacheCreationInputTokens`. SAP AI Core normalizes reported cache reads/writes
for streaming and non-streaming calls. Missing counters are omitted.

## Collection roles in v32

Collections have exactly one session, user, or global owner. Share them with any
number of bound roles through the host's `IRagRoleAdmin`. Runtime `RagAccess` is
`{ decision, roles: IRagRoleCheck, bindings }`; role administration is separate.
The backend access-store factory returns both contracts over the same persistence.
See [MIGRATION-v32](../../docs/MIGRATION-v32.md) for wiring, migration reports, and HDI deployment.

## Embedding rate limits

`composeResilientEmbedder(provider, { retry: false, throttle: { key, strategy } })`
disables ordinary retries while routing HTTP 429 through the existing shared
quota gate. Use `new WaitAsTold({ fallbackBackoffMs: 2000 })` to honor Retry-After
and otherwise reuse exponential backoff without an attempt limit or timeout.
The 24000-character input cap, batch chunking and usage attempt tracking remain.
Provider internal retries must also be disabled. Put `withCircuitBreaker` outside
this composition so pending 429 waits do not count as failures.

See [embedding throttling and hub migration](../../docs/EMBEDDER_THROTTLING.md).

## Prompt caching

`CallOptions`, `LLMCallOptions`, and `LLMProviderConfig` carry only `promptCaching?: boolean` for prompt caching. The effective setting is `options.promptCaching ?? config.promptCaching ?? true`; each provider owns its caching mechanism. `false` disables client-controlled caching; automatic provider caching may remain active. `addTokenUsage` preserves optional `cachedInputTokens` and `cacheCreationInputTokens`, including per-model sums. These are breakdown counters and must not be added to normalized prompt totals again. See [prompt caching](../../docs/PROMPT_CACHING.md).

## Ordered record reads

Use the optional `IRagOrderedReader` capability (detect it with
`isRagOrderedReader`) to retrieve history without embedding a query or
scanning and sorting the collection:

```ts
import { isRagOrderedReader } from '@mcp-abap-adt/llm-agent';

if (isRagOrderedReader(rag)) {
  const result = await rag.readOrdered(
    { field: 'createdAt', direction: 'desc', limit: 25 },
    { ragFilter: { owner: { scope: 'session', sessionId } } },
  );
  if (!result.ok) throw result.error;
  // result.value.records are the newest records; pass result.value.nextCursor
  // with the same field, direction, and scope to continue.
}
```

Write `metadata.createdAt` as a canonical UTC ISO string (for example,
`2026-01-01T00:00:00.000Z`, from `Date.toISOString()`); omit it when the
date is not known. Other timestamp formats are outside the portable contract.
Both directions place undated records last and break ties by binary logical
record ID in the requested direction. The positive integer `limit` is
required and has no library-defined default or maximum. Only the absence of
`nextCursor` signals completion; a final page can be empty. Cursors are opaque
and can be reused with a different page size, but not a different direction or
scope. A read is not a snapshot across concurrent mutations.

Records have `id`, `text`, and `metadata`, without vectors. Like scan, reads
include expired records. The optional `filter` uses strict string equality on
`userId`, `sessionId`, and `namespace`; it narrows, never widens, the positive
caller identity and namespace in `CallOptions.ragFilter`. Chunked turns are
individual records; use their metadata to reconstruct turns if needed.

Both in-process stores maintain an ordered index as records are written,
replaced, deleted, or cleared; pages seek into that index without sorting
the entire collection.
