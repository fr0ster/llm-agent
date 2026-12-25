# @mcp-abap-adt/llm-agent-libs

## 38.3.3

### Patch Changes

- 6f1f028: Non-streaming `chat` calls and both streaming tool loops now return a failed `Result` with `LLM_RESPONSE_ERROR` on error finishes, including `refusal` and `schema_enforcement_failed`. The error exposes the original reason and optional refusal category through `providerStop`. Failed calls retain their token usage, and pending tool calls are discarded even if their arguments have already streamed.

## 38.3.2

### Patch Changes

- Render retrieved history chronologically, each turn with its time; budget selection still keeps the newest turns. Delimit the current request from retrieved context with a `## Current Request` header on every path. Allow calendar date arithmetic; the request time is still not a precise clock.

## 38.3.1

### Patch Changes

- 5449953: Send caller-supplied Responses sampling options for all model names. SAP AI Core Foundation learns unsupported sampling parameters per deployment for Responses and Chat Completions and repeats the request once without the rejected parameter.
  
  Redact provider-owned output from session and controller diagnostics while preserving it in live LLM tool rounds.

## 38.3.0

### Minor Changes

- bf75dbf: Add the optional `reasoningEffort` setting to LLM calls and model configuration. SAP AI Core OpenAI foundation deployments use the Responses API for requests with function tools and preserve encrypted reasoning across tool rounds. HTTP 400 and 422 inference errors include the provider explanation.

## 38.2.0

### Minor Changes

- 5e639c6: Add a skill retrieval contract and a configurable LLM selector that shares the tool selector's validation and usage handling. Preserve RAG skill selection by default and let consumers exclude catalogue stores from pipeline RAG retrieval when both catalogues use LLM selection.

## 38.1.0

### Minor Changes

- 8773d04: Add a tool retrieval contract and a configurable LLM selector for MCP tool catalogues. Preserve RAG-based tool selection as the default and support a request-scoped candidate filter for both retrievers.

## 38.0.2

### Patch Changes

- 3b46360: Stop adaptive runs on a failed work step or check exception. Preserve error details and account for failed calls once. Follow recovery branches only after a semantic check verdict.
  
  Report explicit embedding input-size rejections from Ollama, OpenAI, SAP AI Core, and Voyage as the terminal `EMBEDDING_CONTEXT_EXCEEDED` error.

## 38.0.1

### Patch Changes

- d6c7a01: Report provider prompt context overflow as a terminal `MODEL_CONTEXT_EXCEEDED` LLM error. Preserve it through model validation, retrieval, controller calls, and completion responses so retries and fallback stop. Return HTTP 400 for non-streaming requests and a structured error event for streaming requests.

## 38.0.0

### Major Changes

- bbf9081: Attribute coordinator usage to the model reported by each role call and resolve dynamic adaptive controller models for each request. Include every worker tool-loop round in adaptive and DAG request usage, including when the worker has its own logger. Call IDs let coordinators safely import role and worker usage from results and errors even when those calls were also forwarded to the request logger. Workers can still return per-model usage without call IDs.
  
  **BREAKING**. Subclasses of `LlmAdaptiveController`, `LlmDagPlanner`, and `LlmReviewStrategy` must override `model` with a getter instead of a field. Replace `override readonly model = 'custom'` with `override get model() { return 'custom'; }`.

## 37.0.0

### Major Changes

- 7363cb8: Preserve optional store capabilities through `StrategyRag`, reject decorator cycles, and apply the retrieval strategy once on either circuit-breaker route. `StrategyRag.writer` is now absent when the wrapped store has no writer method. Use `writer?.()` when the wrapped store's write capability is optional.

## 36.0.0

### Major Changes

- 37f93cc: Fragment precomputed MCP, skill and planner-memory writes. Qdrant skill points use MaxSim multivectors and the skill adapter accepts vector sets. Planner memory drains pending writes using caller cancellation.

### Patch Changes

- Updated dependencies [37f93cc]
- Updated dependencies [37f93cc]
  - @mcp-abap-adt/llm-agent-rag@31.0.0
  - @mcp-abap-adt/llm-agent@35.0.0

## 35.0.0

### Major Changes

- c8fcef3: Remove default adaptive run and LLM retry caps, including the exported MAX_RUNS_CAP. Explicit adaptive limits and non-429 retry caps remain available. Honor Retry-After on HTTP 429 until the caller aborts or the provider stops returning 429. Surface truncated output, empty worker responses, and missing verdicts as failures, and report malformed tool-call metadata with a corrective tool result.
  
  Classify HTTP retries using structured status metadata. Retry HTTP 408 by default and stop on permanent client or authentication failures, including after a stream has produced output.
  
  Stop coordinator retries on permanent HTTP failures, check for truncation before output validation, and persist terminal planner failures across dialogue session restores.

## 34.0.0

### Major Changes

- b589bbf: Remove implicit conversation and message truncation throughout adaptive and dialogue coordination. Workers receive every supplied history message and complete selected results; adaptive planning retains full message content and metadata and previous-run output. Dialogue storage and restoration retain all conversation messages, request text, request records and transcripts, including closed requests. Planner projection preserves complete replies and internal events instead of replacing or dropping older entries.
  
  Breaking API change in llm-agent-libs: remove the public HISTORY_MESSAGE_LIMIT, RESULT_CHAR_LIMIT, DIALOGUE_HISTORY_LIMIT and TASK_OUTPUT_CHAR_LIMIT exports. Remove imports of these constants; no replacement limit is necessary. Task output and tool-loop rounds are unlimited by default; explicit taskOutputChars and keepLastRounds settings still apply. Explicit history selection modes, historyRecencyWindow, opt-in tool-result limits and token/usage accounting are preserved. Automatic conversation-history summarization is removed. SummarizeHandler, the summarize stage, summarizeHistory, withHistorySummarization, withSessionTokenBudget, historySummaryPrompt, historyAutoSummarizeLimit, sessionTokenBudget and YAML prompts.historySummary remain accepted as deprecated no-ops; they make no helper LLM call, change no history and create no history RAG store. Opt-in semantic turn indexing remains supported separately. Auxiliary HistoryMemory retention is unlimited by default; explicit maxSize settings, including historyRecencyWindow-based builder sizing, remain supported. Report and verdict summaries, task notices, dispatch/replanning results and prerequisite-step inputs retain their complete content. Remove the implicit 120000-character aggregate delegation-context gate, so large legacy results and check evidence reach downstream workers intact.
  
  Server controller board rendering, reviewer digests and finalizer result rendering no longer truncate or omit content to satisfy character budgets. Existing budget arguments, policy fields and helper names remain accepted for source compatibility but no longer constrain rendered content. This is a breaking behavioral change for consumers relying on bounded board, digest or finalizer text.
  
  Breaking controller persistence change: durable controller storage is now scoped to the validated caller identity (userId and sessionId). Bundles written by earlier versions under the bare sessionId do not record an owner, so they cannot be safely migrated by sessionId alone. These legacy records remain untouched in storage and are not exposed or resumed after upgrade. Clients must restart controller runs suspended before the upgrade as new runs (without the old runId, or with newRun: true). Transcript/context-strategy migration still applies to bundles already in caller-scoped storage.
  
  Detection of legacy truncation markers remains for persisted transcripts written by older versions, so memory retrieval can still compensate for historically missing content. New default conversation paths do not generate those markers. Retrieval snippet budgets and diagnostic previews are separate from retained conversation history.
  
  Context assembly is unchanged regarding client system messages: client-supplied system messages remain excluded from assembled model input. The action text is added as a user message only when there are no windowed messages. Direct, pipeline and server controller tool loops retain validation exchanges and retry corrections after subsequent tool rounds. An explicit taskOutputChars limit also applies to report summaries, including fallback summaries exposed in planner notices; the result store still receives the full output. Restoring large request histories computes the highest request ID iteratively without passing the entire history as function arguments.
  
  Breaking API change in llm-agent: remove TOOL_TRACE_MAX_ENTRIES, TOOL_TRACE_ARGUMENT_CHARS, TOOL_TRACE_RESULT_CHARS, TOOL_TRACE_ERROR_CHARS and TOOL_TRACE_RENDER_CHARS. Tool evidence now retains every call and complete sanitized fields, and model-visible rendering preserves all entries without character caps. Secret redaction and legacy omittedCount metadata remain supported; sanitizeTraceValue still honors its explicit caller-supplied limit.
  
  Breaking default strategy change: every built-in pipeline (including controller
  and controller-weak), bare builder, SmartServer and YAML configuration now uses
  LegacyAccumulateContextStrategy and sends the full tool-loop history to the
  model, including every assistant message, tool-call argument and tool result.
  The controller no longer implicitly selects RagRecall, and the server no longer
  selects Window. Consumers must explicitly inject toolLoopContextStrategyFactory
  to use a lossy strategy. The former controller RAG implementation remains
  available through createControllerRagRecallContextStrategyFactory(budgets) from
  @mcp-abap-adt/llm-agent-server-libs/controller. Explicit keepLastRounds windows
  and custom factories remain supported. Validation replies and corrections keep
  their original positions between tool rounds rather than moving after newer
  results; both direct and pipeline loops preserve chronological order.

### Minor Changes

- df0d78f: Add per-call API key overrides for OpenAI, Anthropic, DeepSeek, and Ollama. Introduce the GitHub Copilot provider with caller-supplied credentials, streaming, usage reporting, and caller-executed tools.

### Patch Changes

- b589bbf: Preserve external assistant tool calls and tool results in model history while still indexing matching results for stateless resumption. Cache external results even when internal tool results are interleaved in the same round.
  
  Supply missing historical tool definitions to Anthropic and Claude models on SAP AI Core. Disable new tool calls when definitions are supplied only to retain completed history.
  
  Map historical tool call IDs to valid Claude wire IDs with a deterministic per-request map shared by calls and results. Reserve existing IDs to avoid collisions, and preserve logical external-result cache keys and input history. OpenAI, DeepSeek and Ollama Chat Completions continue to accept opaque string IDs.
  
  Allow SmartAgent's tool availability registry to be supplied through typed dependencies for embedded agents and tests.
  
  Return globally unique external call IDs per suspension in direct, pipeline, pass-through, and controller responses, retaining an internal mapping to model IDs. SmartAgentSubAgent preserves these IDs unchanged. Match results only to the specific pending call: a new call with identical tool arguments suspends again and cannot reuse a historical result. Classify resume input solely by the returned pending IDs: preserve cumulative messages verbatim (insert missing results after their assistant), or append all delta messages after the stored exchange without comparing or dropping prefixes.
- Updated dependencies [df0d78f]
- Updated dependencies [b589bbf]
- Updated dependencies [b589bbf]
  - @mcp-abap-adt/llm-agent@34.0.0

## 33.1.0

### Minor Changes

- 24761ec: Provider bridges, chat/stream adapters, tool loops, steppers, and request loggers preserve optional cache reads and creations, including per-model/component/category totals. The boolean `promptCaching` switch follows the same call-option path as temperature.

## 33.0.1

### Patch Changes

- 85509cc: Export the shared exponentialBackoffMs helper and reuse it in RetryLlm,
  RetryEmbedder and throttle fallback policy, preserving ordinary retry delays.
  Retry decorators now use the shared bounded HTTP status/cause reader, including
  SDK response.status metadata, instead of maintaining another status walker.
  
  With a throttle configured, ordinary transient retries now wait through the
  configured `retry.waitStrategy`, and an abort during throttle retry backoff
  rethrows the caller's original `signal.reason`. RetryLlm preserves its Result
  contract: cancellation returns or yields ABORTED with the original
  `signal.reason` as the error cause.
  
  An already-aborted call now reports the caller's cancellation before the
  throttle quota gate is consulted (embed, embedBatch, LlmAdapter chat and
  stream return ABORTED with the reason as cause).

## 33.0.0

### Major Changes

- 4bcdb59: Require a non-empty descriptor label for every MCP client when building with more than one client. Positional `s<slotIndex>` prefixes change when clients are reordered, making exposed tool names unsuitable as stable cache keys. Empty descriptor labels are rejected even for a single client.
  
  This is a breaking change: `withMcpClients([a, b])`, multiple undescribed servers, mixed labeled/unlabeled clients, and custom connection/session factories returning multiple unlabeled clients now throw an explicit Error during build, before listing tools. A single unlabeled client remains supported with prefix `s0`.
  
  Migrate to `withMcpServers()` with each server carrying `descriptor: { slotIndex, label: 'stable-name' }`, or give every YAML `mcp:` entry a stable `name`. Wrap already-connected clients in labeled servers whose `start()` returns the client and whose `stop()` follows the caller's ownership policy. Custom connectors must return labeled `clientDescriptors` (use `connectMcpWithDescriptors` for SmartServer). `ControllerSkillPipelineBuilder.withMcp()` now accepts `name` for configuring multiple servers. Labels are preserved when SmartServer reuses clients across session and worker builds.
- 79507a7: Disable default tool-loop iteration and tool-call limits. Unset `maxIterations`
  and `maxToolCalls` mean unlimited and are represented by `undefined`, omitted in
  config JSON. Typed programmatic APIs (`SmartAgentConfig`, builder config,
  `withMaxIterations`/`withMaxToolCalls`, and runtime config patches) accept
  `number | null | undefined`: absent values, `null`, and numeric `Infinity` mean
  unlimited. Integer strings are accepted only at text boundaries: YAML startup
  and reload, HTTP `PUT /v1/config` bodies, and environment substitutions.
  All entry points use the shared normalizer for runtime validation:
  `maxIterations` requires positive integers, and `maxToolCalls` requires
  non-negative integers. Invalid values fail with an error naming the field.
  Explicit limits keep their previous
  termination behavior and budget-exhaustion reporting, including `maxToolCalls: 0`
  forbidding tool calls and exhausting the budget immediately, even when
  SelfDispatch has no tools or executor.
  
  Numeric `Infinity` remains supported as unlimited for both limits and is omitted from config JSON; the string `'Infinity'`, `-Infinity`, and `NaN` are rejected.
  
  SelfDispatch no longer has an implicit six-round limit; the builder passes its
  explicit agent iteration limit to the default coordinator fallback.
  
  Migration: set `agent.maxIterations: 10` and `agent.maxToolCalls: 30` (or use
  `withMaxIterations(10).withMaxToolCalls(30)`) to retain the previous builder and
  server defaults. For standalone `DefaultPipeline`, set
  `agentConfig.maxIterations: 10`. Set controller `budgets.maxToolCalls: 10` to keep
  its previous per-worker limit. Cyclic/recursive Stepper executors no longer have
  an implicit 10-iteration cap; direct `CyclicReActExecutor` consumers can still
  pass an explicit `maxIterations`. The explicit `simple` executor profile retains
  its single-pass behavior.
  
  Derived controller recall bounds use stored artifact counts when tool-call limits
  are unset, keeping queries finite without imposing an execution limit. Pipeline
  repeat-stage `stage.maxIterations` is also optional and unlimited when omitted;
  set it to `10` to retain the previous default. Controller `maxSteps`/`maxRetries`
  are unchanged.

### Patch Changes

- Updated dependencies [4bcdb59]
- Updated dependencies [1215f53]
- Updated dependencies [79507a7]
  - @mcp-abap-adt/llm-agent@33.0.0

## 32.0.2

### Patch Changes

- aaff026: Order retrieved conversation history from newest to oldest, keep turn chunks together in chunk order, and evict whole oldest turns when the context token budget is exceeded. Other retrieved sections retain score-based ordering and eviction.

## 32.0.1

### Patch Changes

- Requires `@mcp-abap-adt/llm-agent` 32.0.1 or later (peer dependency) for the optional caller fields on stepper interfaces. Upgrade `@mcp-abap-adt/llm-agent-server-libs` to 32.0.1 together with this package: its stepper reviewer now refuses a review without a trusted caller.
- 5ea2d34: Preserve the trusted caller object and its session ID when dialogue sessions create or revise plans. Reject conflicting callers before dispatch. Forward callers to adaptive finalizers and through recursive steppers to plan reviewers, refusing review when its trusted caller is missing or belongs to another session.

## 32.0.0

### Major Changes

- ee1ec0e: Separate collection ownership from shared access through bound roles. Replace the
  combined role store with independent role checking and administration contracts,
  add persistent collection-role bindings to every backend, and report legacy
  role-owned data for administrative resolution without making it global. Update
  host wiring, retrieval, hydration, testing helpers, and migration documentation.
  
  Remove collection-role grants when collections are deleted, serialize deletion
  against concurrent binding, and fence Qdrant grants by catalog generation.
  Restore backend concurrency, role lifecycle, and tool authorization regression
  coverage for the separate role-check and role-administration contracts.

### Patch Changes

- Updated dependencies [ee1ec0e]
  - @mcp-abap-adt/llm-agent@32.0.0

## 31.0.1

### Patch Changes

- Requires `@mcp-abap-adt/llm-agent` 31.0.1 or later (peer dependency) for labelled circuit breaker health entries.
- da346f3: Apply request-local client adapters to final pipeline responses in streaming and non-streaming calls.
- e5a0a7a: Apply configured query expansion when explicitly enabled, using expanded text for retrieval and the original user text for reranking.
- 56fd0f8: Exclude the reserved tools RAG store from context text and its token budget, since tools are already offered as definitions. Preserve other retrieved sections and tool selection.
- d225912: Guard worker embedders with identity-shared circuit breakers and wire worker RAG fallback to the same breaker. Report additional embedder breakers with identifying health labels.
  
  Preserve shared collections' embedder breaker bindings and canonicalize provider identities independently of batching options.

## 31.0.0

### Major Changes

- 57f731c: Enforce RAG collection ownership AND server authorization for session, user, role and global collections, with library-managed roles, immutable session bindings and positive record ownerScope tags. Registry editors stamp the recorded owner and reject conflicting tags. Require read-only ISessionBindingStore.getUserId and explicit binding before core access or retrieval, including history's server decision; require trusted caller propagation through coordinator/worker inputs and RagAccess at DefaultPipeline initialization plus caller on every request. Require explicit static collection scopes and Result handling for builder build(); reserve history/tools in every scope and require --local-user-id for non-production CLI use. Run the idempotent backend access migration before startup, review rejected-owner reports, and rename existing reserved collections before upgrading; see docs/MIGRATION-v31.md for API migration, session-owned history behavior and backend operational limits.

### Patch Changes

- Updated dependencies [57f731c]
  - @mcp-abap-adt/llm-agent@31.0.0

## 30.32.3

### Patch Changes

- 9ff156c: Preserve structured steps when updating only plan status or the user question. Deliver each task output at most once per request, including correction calls and restored sessions. Add the optional, backward-compatible `PlannerRequestRecord.deliveredTaskIds` field to persist delivery history.

## 30.32.2

### Patch Changes

- 220fead: Keep stopped task outcomes when writing partial results fails or is aborted.

## 30.32.1

### Patch Changes

- c898449: Release worker capacity before result storage and allow explicit stops or session cancellation to interrupt pending result writes, even when the store ignores cancellation.

## 30.32.0

### Minor Changes

- 33dde39: Add optional immutable task result storage with bounded coordinator notices,
  reference-based dependency hand-off, full-record delivery and compact planner
  memory. Provide a default submit_report tool and retained dialogue signal bus.
  Recognize trailing checker verdicts after worker progress text.

- Requires `@mcp-abap-adt/llm-agent` 30.33.0 or later (peer dependency) for the task result store types.

## 30.31.1

### Patch Changes

- c51886b: Preserve all assistant text in worker task results, including reports returned alongside tool calls. Keep chat responses and explicit task finish output unchanged.
- Requires `@mcp-abap-adt/llm-agent` 30.32.1 or later (peer dependency), which adds `CallOptions.onAssistantResponse`.

## 30.31.0

### Minor Changes

- 265cc7d: Let plan authors specify report or verdict results without assigning workers. The coordinator selects a matching profile at delegation, while legacy assignments remain supported.
  
  Store selected profiles on task attempts only, allowing compatible profile changes on retries. Strip worker fields from author output and coordinator plan updates. Preserve stored legacy assignments until a result kind change clears them.

## 30.30.0

### Minor Changes

- 88ef059: Add the catalog v1 dialogue.task.finish signal and typed per-run task context.
  Both worker tool loops consume retained task completion before every LLM call,
  including the first, after synchronous activity and tools-selected callbacks.
  Retention uses the unique context runId as key and the session as source, with
  payload taskId/runId checks. Late emissions from previous runs cannot overwrite
  a current finish, even with the same source and task id. In-flight tool batches
  settle normally; already started LLM calls are not interrupted,
  preserving normal successful task settlement and execution evidence. Document
  host tool emission, run identity isolation and degradation without retention.

## 30.29.0

### Minor Changes

- 4505cf7: Reduce coordinator context with compact task previews, paged output retrieval, compact completion events and persisted answer references. Isolate requests without session IDs and clean up their tool state.
  
  Preserve assistant replies and delivery notes verbatim so consent questions and unresolved issues survive context projection and restart. Forward generated request identities and clean up the actual pipeline registries for requests without session IDs.
  
  Preserve removed-step failure references across later turns and restart. Full task views return retained errors without truncation; optional `error_offset` and `error_limit` page diagnostics independently of output, with `errorLength`, `errorOffset` and `nextErrorOffset` metadata.
  
  Resolve historical task failures after successful retries, step completion/skipping, plan completion, or new_request. Coordinator prose never resolves failures; deliver accepts optional `resolves: string[]`, validated against known failed task IDs in the current request, for explicit resolution. Mark internal transcript entries structurally, including deferred events consumed alongside user input, and preserve user text verbatim regardless of note-like prefixes.

## 30.28.0

### Minor Changes

- 9ad2963: Make coordinator profile preparation, retrieval, memory indexing and adaptive duration deadlines opt-in. Add worker activity callbacks and task activity facts, with one informational stall event per idle episode for planner supervision. Keep periodic running-task wakes opt-in and preserve explicit caller cancellation and timeout configuration.

## 30.27.0

### Minor Changes

- 5febed8: Add optional worker model overrides and synchronous model validation before delegation. Use the latest non-empty iteration's text for dialogue coordinator replies on stops without a completed final iteration, preserving waiting replies across empty polls and discover skills by identity across display names and kinds.

## 30.26.0

### Minor Changes

- e7d1106: Add optional source trust helpers and contracts, retrieval labels, context and reranker tags, and model-facing tool-result projections while keeping recorded results and traces raw. Preserve separate coordinator, plan-create, plan-revise and worker trust maps through profile resolution and runner interfaces. Existing rendering remains unchanged when trust is absent.
  
  Hard-mode skill selection now loads no skills when no name matches, instead of falling back to all skills. Informational skills require semantic selection. Skill discovery rejects duplicate names with conflicting kinds across directories.

## 30.25.0

### Minor Changes

- 4b6ae40: Add typed iteration-end stream boundaries to distinguish tool-round progress from final answers. SmartAgent.process, worker task results, and dialogue coordinator replies exclude pre-tool text when a final iteration completes, while retaining accumulated text as a fallback when a call ends before that iteration. DefaultPipeline now honours streamMode: 'final'; full-mode content delivery remains immediate.

## 30.24.0

### Minor Changes

- a82a275: Add a stateless plan author and coordinator mode for dialogue sessions. Expose
  session orchestration through callTool without an LLM turn. Add plan_create and
  plan_revise, and rename get_plan/update_plan to plan_get/plan_update without aliases.

## 30.23.0

### Minor Changes

- 5b01527: Expose bounded, redacted worker tool traces and provide execution evidence to verdict workers.

## 30.22.0

### Minor Changes

- c2090dd: Add host-owned agent profiles with fresh exact lookup, call-scoped runners, task role snapshots, and independent verdict profiles. Keep legacy worker maps and persisted checker plans compatible, and move retrieved context into request content for stable system prompts.

## 30.21.0

### Minor Changes

- cf4e87e: All agents now receive static request-time guidance in their system prompt and one request-time line in request content, stable across tool rounds. Guidance now emits a system message even when no preamble or retrieved context existed. Dialogue workers inherit the owning request's openedAt through typed task options, including queued work. Add deployment timeZone configuration (UTC by default) with shared validation. Hosts no longer need to append the guidance.

## 30.20.0

### Minor Changes

- f2dabf7: Forward bounded task results along the plan graph and deliver completed results verbatim.
  
  Plan verification as separate read-only checker steps with dependency results and batch expectations. Fail unusable verdicts, gate delivery on passing checks, and migrate legacy check metadata on restore. Replace the public checking state and per-step check configuration with checker-step verdicts.

## 30.19.0

### Minor Changes

- 7eae11e: Read earlier planner content only through semantic retrieval. Remove get_message and get_request,
  delegate_task inputs and history, and the session message archive and closed request transcripts
  and plans. Workers receive a brief and retrieve additional content themselves.
  
  Remove TaskRequest.history (no production callers outside the dialogue planner), DialogueState.messages,
  PlannerRequestRecord.replies/closedPlan/transcriptExpired and PlannerMemoryEntry.expired;
  PlannerRequestRecord.transcript is now optional and present only for open requests. These fields are
  removed, not deprecated. Legacy persisted archive fields are ignored on restore and omitted on save.

## 30.18.0

### Minor Changes

- dd8e7a8: Prepare planner context from bounded request transcripts, with a persisted request journal and final message archive. Retain conversation mode for compatibility.
  
  Index live session inputs, replies, finished tasks and closed plans into optional planner memory. Retrieve session memory and curated planning knowledge once per turn with bounded, escaped context blocks, deadlines and embedding usage attribution.
  
  Add paged message and request reads, bounded delegation inputs by message id, and on-demand planning knowledge search in both planner context modes.
  
  Add explicit new_request boundaries with controlled planner restarts and persist task request ownership so late task events cannot mutate a new request plan.
- 2dec4c6: The dialogue planner prompt notes that planner tokens cost more than workers', prefers checker tasks over planner checks, leaves deeper verification to skills and planning guidance, and forbids tasks that only close a step.

## 30.17.0

### Minor Changes

- bb26ff8: Abort stopped dialogue tasks after a configurable grace period, cancelling in-flight work and ignoring late results.
- 58cfcdd: The dialogue planner reads requests literally: side-effect actions only when the request, a skill or a user answer asks for them, and it asks the user when unsure.

## 30.16.0

### Minor Changes

- b96323e: Guide the dialogue planner to delegate results with verification planned up front as checks by a separate subagent, avoid redundant work, and stop when the request is complete.

## 30.15.0

### Minor Changes

- 08036ba: Expose executed tool-call counts and tools-in-context counts for running dialogue tasks, and forward both observers to planner turns from user send options.

## 30.14.0

### Minor Changes

- bc4b801: Report planner turn wall-clock time and completed task duration using the dialogue session clock.

## 30.13.0

### Minor Changes

- 98ff591: Add dialogue wait status signals and non-terminal long-running task events. End repeated planner status polling with a normal turn result, and wake the planner on configurable long-running intervals without calling it for wait ticks. Require llm-agent ^30.15.0 in llm-agent-libs for the extended contracts.

## 30.12.0

### Minor Changes

- def5507: Report dialogue planner and worker token usage while preserving request context and caller roles.

## 30.11.0

### Minor Changes

- 8144174: Record task terminal transitions and propagate isolated dialogue turn and worker usage context.
- 880c930: Record usage for each MCP dispatch and embedded handler execution, and for tool-loop cache hits.
- 67dabe5: Propagate usage recorders through library call options and worker adapters, narrow component roles, and preserve shared operation coordinates across retries and embedding chunks.
  
  Document recorder injection and replaceable collection components, and verify library call paths, physical outcomes, content exclusion and shutdown semantics with real providers over mocked HTTP.

## 30.10.0

### Minor Changes

- `DialogueSession` and `TaskBoard` emit immutable dialogue lifecycle, task, activity and plan signals through an optional `DialogueSessionOptions.signals` emitter; without one, behaviour is unchanged. Requires `@mcp-abap-adt/llm-agent` ^30.10.0.

## 30.9.1

Lockstep release with the 30.9.1 line: dialogue plans no longer stall in `checking` — idle checks cover running/checking steps without active attempts, checker verdicts are read from prose or JSON fences (outermost, consistent candidates only), unusable verdicts allow a fresh checker — changes in `llm-agent-libs`; other packages are unchanged. See the root CHANGELOG.

## 30.9.0

Lockstep release with the 30.9.0 line: dialogue plan enforcement — scope changes need user consent, batch steps carry items with a mandatory counted check, optional `maxItemsPerStep`, worker tool-budget reporting, idle active plans get corrective turns, and general done invariants — changes in `llm-agent`, `llm-agent-libs` and `llm-agent-server-libs`; other packages are unchanged. See the root CHANGELOG.

## Unreleased

- **llm-agent-libs**: reject reopening steps with active attempts, invalidate checker evidence on reopening, and enforce current successful work on checker events. Restore legacy success markers from completed task records and preserve unchanged legacy done steps.

## 30.8.1

Lockstep release with the 30.8.1 line: tool-loop fix — every tool call gets exactly one result when a parallel batch exceeds the tool-call budget or mixes known, unknown and external tools — changes in `llm-agent-libs`; other packages are unchanged. See the root CHANGELOG.

## 30.8.0

Lockstep release with the 30.8.0 line: structured dialogue plan (steps with states, dependencies and checks, `get_plan`, every-turn check, optional `DialogueState.taskSteps`) — changes in `llm-agent` and `llm-agent-libs`; other packages are unchanged. See the root CHANGELOG.

## 30.7.0

Lockstep release with the 30.7.0 line: dialogue planner turn truth (`[tasks]` board note, `[actions]` memory, explicit plan status on `update_plan`, end-of-turn check with bounded corrective turns, `DialogueSessionOptions.maxCorrections`, optional `DialogueState.planStatus`) — changes in `llm-agent` and `llm-agent-libs`; other packages are unchanged. See the root CHANGELOG.

## 30.6.0

Lockstep release with the 30.6.0 line: dialogue planner building blocks (`TaskBoard`, `SemaphorePool`, `PlannerToolsClient`, `DialogueSession`, `DIALOGUE_PLANNER_SYSTEM`) and an optional cooperative `stopSignal` — changes in `llm-agent` and `llm-agent-libs`; other packages are unchanged. See the root CHANGELOG.

## 30.5.0

Lockstep release with the 30.5.0 line: adaptive plan coordinator (`AdaptiveCoordinatorHandler`, `LlmAdaptiveController`, adaptive-plan interfaces, optional `ISubAgentInput.history` and `LlmStreamChunk.status`) — changes in `llm-agent` and `llm-agent-libs`; other packages are unchanged. See the root CHANGELOG.

## 30.4.0

Lockstep release with the 30.4.0 line: a DAG finalizer can stream the interpreter's content live (`IFinalizer.streamsInterpreterContent`, `FinalizerInput.interpreterContentStreamed`) — changes in `llm-agent` and `llm-agent-libs`; other packages are unchanged. See the root CHANGELOG.

## 30.3.1

Lockstep release with the 30.3.1 line: `pg-vector-rag` no longer crashes the process on an idle-client pool error. No change in this package — see the root CHANGELOG.

## 30.3.0

Lockstep release with the 30.3.0 line: `IRagScanner.scan`, `IRagFilteredDeleter.deleteWhere` and `IRagCatalogUpdater.updateCollection` on the RAG stores and catalog providers. No change in this package — see the root CHANGELOG.

## 30.2.0

Lockstep release with the 30.2.0 line: an opt-in shared table layout for the SQL vector stores (`hana-vector-rag`, `pg-vector-rag` — one documents table plus the catalog, no runtime DDL, works in a SAP HANA HDI container) and HANA fixes. No change in this package — see the root CHANGELOG.

## 30.1.0

`DecisionReranker` (batched by `maxBatchTokens`, `concurrency`; presets `TOOL_QUESTION` / `PASSAGE_QUESTION`) and `wrapDecisionModel`. Per-store retrieval strategies: `EmbeddingRetrieval`, `RerankedRetrieval`, `RerankAllRetrieval`, `StrategyRag`, `applyRetrievalStrategy`, `hasRetrievalStrategy`, `SmartAgentBuilder.withRetrievalStrategy` (it also reaches the default coordinator's sub-agent tool source); a reranker failure logs `retrieval_rerank_error { store, strategy, code, message }`. `RerankHandler` records global-reranker failures (`<store>.rerank_error`, `rerank_error` step) and skips stores with an explicit strategy.

**Changed:** `LlmReranker` requires a strict reply: the whole reply must be a JSON array of N scores in `[0, 1]` (one surrounding code fence is allowed), and the prompt scale moved from 0-10 to `[0, 1]`. A reply with prose around the array — which 30.0.0 salvaged with a regex — now yields `RERANK_ERROR` and the original order (the `rerank_error` / `retrieval_rerank_error` session step). It batches by `batchSize` and meters every call, an out-of-contract reply included, as `component: 'rerank'`.

**Added:** `SmartAgentBuilder.withCircuitBreakers({ embedder })`, `withSkillManager(manager, { vectorize })` (default `true`), `HealthCheckerDeps.circuitBreakers` as an array or a provider function, `PipelineContext.assistantText`. **Changed:** the agent's `timeoutMs` signal aborts with a `TimeoutError` reason. **Fixed:** retry attempts no longer count separately against a circuit breaker — `RetryLlm` now sits inside the breaker (`CircuitBreakerLlm → RetryLlm → LlmAdapter`, as documented), for `withCircuitBreaker(config)` and for a main LLM that already is a `CircuitBreakerLlm` (rebuilt on the same breaker), so one logical call is one breaker result; `RetryLlm` retries a stream that throws (before or during iteration) like an error chunk and its backoff goes through `DefaultWaitStrategy` (no `abort` listener left per wait); the private `mergeSignals` leaked `abort` listeners (now `AbortSignal.any`); history summaries include the answer; `historyAutoSummarizeLimit` creates no per-session `InMemoryRag` when a history store is set.

The tool-batch heartbeat timer (`executeToolBatchWithHeartbeat`) is cleared on every path, and a rejecting batch no longer leaves an unhandled rejection; `withAbort` (now one shared `utils/with-abort.ts` for the classifier and the LLM adapter) removes its `abort` listener once the race settles.

## 30.0.0

**BREAKING — see docs/MIGRATION-v30.md.** Embedders have two roles told apart by method name: `IDocumentEmbedder.embedDocument` (text written into a store) and `IQueryEmbedder.embedQuery` (text a store is searched with), `IRetrievalEmbedder` for both. Stores, collection providers and `makeRag` take an `IRetrievalEmbedder`; search paths (`QueryEmbedding`, `withEmbedder`, `SmartAgentDeps.embedder`) an `IQueryEmbedder` — give a provider's `IEmbedder` its roles with `symmetricEmbedder(e)` or `asymmetricEmbedder({ document, query })`. Asymmetric SAP AI Core models (`nvidia--llama-3.2-nv-embedqa-1b`) via `SapAiCoreEmbedder.inputType` and `rag.embedder.asymmetric` / `skillPlugins.embedder.asymmetric`. `llm.resourceGroup` now reaches SAP AI Core (refused on other providers). Examples move from the retired `anthropic--claude-3-haiku` to `anthropic--claude-4.5-haiku`.

## 29.0.0

**BREAKING.** Sampling knobs a config does not set are no longer sent: `SmartServer` no longer defaults `temperature` to 0.7 (main) / 0.1 (classifier, helper), and the SAP AI Core, OpenAI, DeepSeek, Ollama and Anthropic providers no longer invent `temperature` (or, except Anthropic, whose API requires it, `max_tokens`) — the model applies its own default, so `gpt-5*`, `o1`/`o3`/`o4-mini` and `claude-opus-4-7`/`4-8`, which accept only temperature 1, now work. `@mcp-abap-adt/llm-agent-server` ships only the `llm-agent` command; `llm-agent-check` and `claude-via-agent` are repository tools (`npm run models:check`, `npm run claude:via-agent`). `@mcp-abap-adt/sap-aicore-llm`: the model catalog is queried with the configured credential, `getEmbeddingModels()` matches the catalog's `embedding` capability, and errors carry AI Core's reason. See docs/MIGRATION-v29.md.

## 28.0.0

**BREAKING (install contract only — no API change).** Every `@mcp-abap-adt/*` package this library uses — ours (`llm-agent`, `llm-agent-mcp`, …) and the shared `interfaces-auth` (`^2.1.0`) / `interfaces-utils` (`^1.1.0`) — is now a **peer dependency**, with the same range in every package, so a consumer's install holds exactly one copy of each. A version outside the range fails the install with `ERESOLVE` instead of nesting a second copy. `@mcp-abap-adt/llm-agent-server` (the binary) keeps them as regular dependencies. Also includes the minor/patch dependency updates of #311 (`@sap/hana-client` 2.30, `zod` 4.6, `@sap-ai-sdk/*` 2.16, `yaml` 2.9.1, `@modelcontextprotocol/sdk` 1.30.1; published ranges raised accordingly) and the dev tooling of #309. 27.0.2 was tagged but never published; its change is part of this release. See docs/MIGRATION-v28.md.

## 27.0.1

Node 26 is supported and now tested in CI alongside 22 and 24 (#312). No code changes.

## 27.0.0

Credentials leave every contract; RAG collections get an identity; every store honours the session, user, namespace and TTL filters (#308). Breaking — see [docs/MIGRATION-v27.md](https://github.com/fr0ster/llm-agent/blob/main/docs/MIGRATION-v27.md).

**Fixed:** `vectorizeMcpTools` counts records, not writes. When a tool record key maps two tools
to one id (possible with a custom `IToolRecordKey`), the later write replaces the earlier: the
summary now reports the distinct records written and lists the replaced tool in `failed`, so
`complete` is false instead of claiming N/N. No read-back, so it works on every store. The other
cause of a short catalog — an in-memory store merging distinct ids by similarity — is fixed in
`@mcp-abap-adt/llm-agent`.

**Security:** a `rag-query` stage with `scope: 'user'` and no `userId` on the
call returns no results and does not query the store. It used to query without
a filter and return every user's records.

**Security:** the history stage tags each history record with its owner — `sessionId`, and
`userId` when the call carries one — in the record's metadata. It wrote `{}`: with every store now
filtering the session-scoped `history` query on `metadata.sessionId`, an untagged record would be
invisible to its own session (on `InMemoryRag`, which already filtered, history retrieval returned
nothing). History records written before this release carry no owner and are not returned to a
session-scoped query.

`SessionGraphFactoryOptions` gains the optional async `ragRegistryFactory(identity)`;
the registry it returns is the session's own — handed to `buildAgent` and closed by
`dispose()` in place of the shared one. **BREAKING** for a consumer that *reads* the
options: `SessionGraphFactoryOptions.ragRegistry` is now optional (`IRagRegistry |
undefined`), and `build()` rejects when neither it nor `ragRegistryFactory` is given.

**BREAKING:** the `ragStores` projection keys a global by its bare name and a
user or session collection `user/<name>` / `session/<name>`, so a stage
configuration that named an owned collection by its bare name now names the
prefixed key. The circuit-breaker wrap keeps each entry's scope, owner,
editor, provider and store name — it used to re-register every entry as a
read-only global, which left a hydrated collection undeletable.
`addRagStore`/`removeRagStore` and the `tools`/`history` probes address the
`global` scope, which is where those deployment stores live.

**BREAKING:** `createRagCollection` takes `RagRegistryCreateCollectionParams`
(from `@mcp-abap-adt/llm-agent`) in place of its own inline `{ scope;
sessionId?; userId? }` shape.

**BREAKING:** `makeQdrantReader`/`makeQdrantClient` take `credential?:
IApiKeyCredential` instead of `apiKey?: string`. The credential is asked on
every request, never cached, so a rotating key rotates — matching
`qdrant-rag`'s `QdrantRag`.

**BREAKING:** `makeLlm`, `makeDefaultLlm`, `MakeLlmConfig` and `DefaultModelResolver`
are removed. Construct the provider in your composition root and pass the resulting
`ILlm` to `withMainLlm` / `agent.reconfigure`. `IModelResolver` is unchanged. The five
`*-llm` packages are no longer optional peers of this package.

The config watcher now reads `vectorWeight`/`keywordWeight` from `rag.store`,
and only when `rag.store.type` is `in-memory` — the flat `rag:` section split
into a store and an embedder, and the search knobs live on the store that
reads them.

**BREAKING:** `mergePluginExports` refuses a pipeline plugin whose `name` differs
from the key it is registered under, where it used to load under the key silently.
Every refused pipeline export — a missing `build`, a non-string `name`, a
non-function factory, a non-object `pipelinePlugins`/`pipelinePluginFactories`
export — is now reported in `errors` instead of silently skipped. Also accepts
`pipelinePluginFactories`, sharing one key namespace with `pipelinePlugins`; the
loader only checks that each entry is a function and never calls it.
`describePipelinePluginDefect(value, key)` is exported for the same check on a
factory's result.

## 26.0.0

A deleted RAG collection is gone, whatever happens to its data (#301).

`SimpleRagRegistry.deleteCollection` unregisters first and deletes the data
after; a failure comes back with the collection already unregistered.
`closeSession` goes through every collection of the session. A provider
receives a store name of the collection's owner — the sanitized collection name
plus `_<12 hex>` over scope, owner and name, at most 63 characters — so another
session or user never opens what a deletion left, and a store name is released
only when its deletion has finished. Breaking: see the root CHANGELOG for
migration.

## 25.0.0

The deadline reaches the transport (#296).

### Fixed

- **`LlmAdapter` forwards `signal` to the inner call.** It built the inner
  options from temperature, maxTokens, topP and stop, and raced the promise
  with `withAbort` — so on the `makeLlm` path, which is every consumer, an
  abort answered the caller and left the HTTP request running. Both the chat
  and the streaming path now pass it down.

## 24.1.0

The deadline 24.0.0 promised (#294).

24.0.0 removed the wait budget because a deadline belongs to whoever knows who
is waiting, and pointed at `AbortSignal` as the replacement — which was not
wired. `LLMCallOptions` now carries `signal`, and every provider honours it on
both the chat and the streaming path: it bounds the wait for a server's
throttling and the request itself, so an abort ends the call rather than only
the part that had not started.

## 24.0.0

The library establishes facts about throttling and decides nothing (#289, #290, #291).

23.0.0 gave the throttle policy a wait budget in milliseconds — a timeout by
another name, set by the one party that cannot see who is waiting at the other
end. It is gone, along with the computed backoff and the attempt cap beside the
strategy. `whenThrottled` is now the strategy itself, and nothing waits unless a
consumer says so.

Also: trace files are no longer world readable, a failed streaming call finally
writes a trace, and `setThrottleObserver` makes throttling visible in every
provider rather than one.

## 23.0.0

Throttle handling, named for what it does and always on (#285, #286).

`rateLimit` is now `whenThrottled`. The old name read as a limit we impose; it
is the opposite — the rules for what we do when a server limits us. The `enabled`
switch is gone, because sending another request into a quota the server has just
closed is never the better answer. A consumer needing different mechanics
supplies an `IThrottleStrategy`.

The policy 22.2.0 announced is also, finally, reachable: `makeLlm` and the
server config forward it, in the named-map form as well.

## 22.2.0

Rate-limit handling for every LLM provider (#282, #283).

HTTP 429 is now answered where the response is still intact — inside the
provider — following what SAP AI Core documents under Rate Limit Management:
no immediate retry, exponential backoff with full jitter, `Retry-After` honoured
when the server sends one, and a cap on both retries and total waiting
(5 attempts or 60 seconds by default).

The pause is held per quota, not per request: one caller's 429 pauses every
other caller on the same account, endpoint and model, so a limit that should
last one window does not last several.

## 22.1.0

Dependency release — minor rather than patch because the declared floors of the
runtime dependencies move up, so consumers resolve new minimums. No API change,
no behaviour change.

See [CHANGELOG](https://github.com/fr0ster/llm-agent/blob/main/CHANGELOG.md) for
the full table.

## 22.0.1

Housekeeping release — **this package is content-identical to 22.0.0**.

Two transitive advisories (`fast-uri` HIGH, `qs` MODERATE, both under
`@modelcontextprotocol/sdk`) were cleared in the monorepo's lockfile, which is
not published, so nothing here changed. A clean install of 22.0.0 from the
registry already resolved to the patched versions and audited clean. Upgrading
is optional.

See [CHANGELOG](https://github.com/fr0ster/llm-agent/blob/main/CHANGELOG.md).

## 22.0.0

The GPL base text that ships with this package is renamed `COPYING` →
`GPL-3.0.txt`. Same text, same requirement — only the filename changed, so that
GitHub stops reporting the repository as GPL-3.0 when it finds two
licensee-scanned files. This package remains **`LGPL-3.0-only`**, and still
ships both texts: `LICENSE` (LGPLv3) and `GPL-3.0.txt` (GPLv3).

No API change. See [docs/LICENSING.md](https://github.com/fr0ster/llm-agent/blob/main/docs/LICENSING.md).

## 21.0.0

**BREAKING (licence): relicensed from MIT to `LGPL-3.0-only`.**

Major for the licence, not for the code — there is no API break in this
release: no removed export, no changed signature, no config migration.
Upgrading from 20.9.5 is a drop-in code change; whether you *may* upgrade is
a licensing question.

- Both required texts now ship with this package: `LICENSE` (LGPLv3) and
  `COPYING` (GPLv3). Both are needed — the LGPL is a set of additional
  permissions layered on the GPL and cannot be read alone.
- **Not retroactive.** Everything published up to and including v20.9.5 was
  released under MIT and stays MIT under those terms.
- **Consumer impact is limited.** Importing this package, or talking to
  `llm-agent` over HTTP, does not place your program under the LGPL. The
  licence asks that modifications *to these libraries* stay free and that your
  users can substitute their own build.

See the root CHANGELOG for the full release notes, including the README and
documentation rewrite that ships alongside.

## 20.9.5

### Security

- **All Dependabot advisories cleared — `npm audit` reports 0 vulnerabilities (PR #270).**
  The 23 raw GitHub alerts deduped to 8 real advisories against the installed tree
  (4 high / 3 moderate / 1 low), all resolved with no breaking direct-dependency upgrade (one SDK-internal transitive major update, `@hono/node-server` 1.19.14 -> 2.1.0). Transitive advisories
  were resolved in the lockfile (`fast-uri` 3.1.5, `ip-address` 10.4.0,
  `brace-expansion` 5.0.9, `hono` 4.13.1, `@hono/node-server` 2.1.0,
  `body-parser` 2.3.0 — all arriving via the MCP SDK / hono, none imported by our
  source). The two **direct** dependencies also had their manifest floors raised to
  the patched versions so fresh downstream installs are protected, not only this
  repo's lockfile:
  - `axios` `^1.17.0` → `^1.19.0` (`anthropic-llm`, `openai-llm`).
  - `@modelcontextprotocol/sdk` `^1.28.0` → `^1.30.0` (`llm-agent-mcp`, `llm-agent-server`).

  No source changes; full monorepo build clean; lint unchanged.

## 20.9.4

### Fixed

- **MCP text-content envelope is now unwrapped in every bridge (#267, PR #268).**
  All three MCP bridges — `buildMcpBridge`, `buildNamespacedMcpBridge`, and
  `composeAuxiliaryBridge` — built `McpCallResult.text` with
  `typeof content === 'string' ? content : JSON.stringify(content)`. A standard
  MCP `CallToolResult.content` is an array of content blocks
  (`[{ type: 'text', text }, …]`), never a bare string, so the canonical text
  envelope fell through to `JSON.stringify`: the executor (on every text tool
  result) and any surfaced tool error (the #264 control-failure text) received
  raw `[{"type":"text","text":"…"}]` instead of the text. A surfaced error read
  `Error: [{"type":"text","text":"MCP error … Class … not found"}]`.

  A new shared `mcpContentToText()` (`llm-agent-server-libs`, `src/mcp/mcp-content.ts`)
  unwraps a **pure** text-block array (joins the parts with `\n`) and leaves a bare
  string, a structured object, or a mixed array (text + image/resource) stringified,
  unchanged — no information loss for non-text payloads. Wired into all three bridges.

### Changed

- **`McpToolResult.content` now models the canonical MCP shape.** A new public
  `McpContentBlock` type is exported, and `McpToolResult.content` is widened from
  `string | Record<string, unknown>` to
  `string | Record<string, unknown> | McpContentBlock[]`, so the content-block
  array is part of the contract (it previously required an unsafe cast). Additive
  and backward-compatible.

## 20.9.3

### Fixed

- **Controller `(no response)` on an all-failed run with a real LLM finalizer (#264, PR #265).**
  The #243 dead-end guard (`commitTerminalSuccess` → `capturedFailureText`) fired
  only when the finalizer returned an **empty** body — which is what the unit suite
  scripted. A real LLM finalizer handed an **empty approved-set** (every step failed
  → `collectApproved()` returns `[]`) does not return `''`; it composes a confident,
  **non-empty** *"no SAP connection / no error message available"* answer, so the
  guard never fired, the hallucination was written as a success terminal, and the
  captured tool error (`Class … not found`, a `maxToolCalls` / step-timeout note)
  was silently dropped even though the user asked for it. Now, when a finalizer is
  configured but its approved-set is empty **and** a control-failure was captured,
  the run surfaces `capturedFailureText` via the error terminal **before** invoking
  the finalizer, so a non-empty hallucination can no longer slip past the guard.
  Partial progress (a non-empty approved-set) still composes normally. Observed live
  on 20.9.2 against a real SAP AI Core embedder; the in-memory suite never modelled a
  non-empty finalizer answer, so it stayed green.

## 20.9.2

Patch release — knowledge-write resilience follow-up to the v20.9.1 `(no response)` fix (#259). No breaking changes, no new runtime API.

### Fixed

- **A knowledge-write embed failure no longer crashes the controller run (#259).** Follow-up to #243/#260: v20.9.1 stopped handing the embedder *empty* content, but any *other* embed failure on a knowledge write — a rate-limit (429), a transient network error, or a provider rejection on non-empty content — could still propagate an unhandled rejection out of the controller's `execute()`, the same crash / `(no response)` shape via a different trigger. Both knowledge backends are now resilient:
  - `JsonlKnowledgeBackend.build()`'s lazy-rebuild loop wraps each entry's `upsert` in a `try/catch` — one failing embed is skipped + logged and the rebuild continues; the session is marked "built" only on full success, so a failed entry is retried on the next touch.
  - `InMemoryKnowledgeBackend.put()` now tolerates an `upsert` failure the same way — the entry is already retained in the durable store, so it is kept and simply left unindexed (a recall-quality degradation, never a crash).

  This makes the control-failure → terminal path independent of a RAG write succeeding: an embed failure degrades to a logged skip and a surfaced answer, never a silent `(no response)`. (An in-memory-only deployment does not re-index a failed entry for the process lifetime; a persistent `logDir` deployment rebuilds it on the next touch.)

## 20.9.1

Patch release — the reopened controller `(no response)` fix (#243), plus documentation and test hardening. No breaking changes, no new runtime API.

### Fixed

- **Controller `(no response)` on the control-failure path — the real, live-only root cause (#243, reopened; #260).** The v20.9.0 empty-success terminal guard (#245) was correct but was never *reached* on a live deployment: the control-failure step-result was persisted with an empty `content: ''`, which a real embedder (SAP AI Core, and any strict embedder) rejects with HTTP 400 ("The text content is empty"); the write error was swallowed (`[jsonl-index] will rebuild lazily`) and the run dead-ended before reaching any terminal writer, returning `(no response)` with zero tokens. The in-memory RAG in the v20.9.0 tests never embeds, so it passed CI. Fixed at the root: `writeControlFailure` now embeds the failure **reason** (never empty), and the embed chokepoint (`makeKnowledgeSemanticIndex.upsert`) skips empty/whitespace content so no caller can hand a real embedder empty text. Live-verified against a real SAP AI Core embedder + MCP: a genuine not-found tool error now surfaces the captured message with `finish_reason: stop` and non-zero usage — never `(no response)`.

### Documentation & tests

- User-facing docs for the `(no response)` control-failure path refreshed to describe both the empty-finalizer guard and the empty-content-embed root cause (TROUBLESHOOTING).
- Why a bare custom `connectMcp` gets slot-index prefixes instead of `mcp[].name` labels — rationale added (#253).
- `/health` sample version refreshed to the current release (#257); ARCHITECTURE "Current Technical Debt" updated for the completed smart-server decomposition, and the implemented monolith-audit design docs removed (#258).
- Dedicated collision-throws tests for both `mergeOfferedTools` call sites (#252); a live-mirroring empty-rejecting-embedder regression test for the #243 control-failure write.

### Known follow-up

- #259 — `JsonlKnowledgeBackend.build()`'s per-entry re-embed has no per-entry `try/catch`, so any *other* embed failure (rate-limit / transient) on non-empty content can still crash the run; and the failed-step path should reach the terminal guard even when a RAG write fails. Moot for the empty-content trigger fixed here; tracked for a follow-up.

## 20.9.0

Bundles every change merged since v20.8.0: the controller no-response safety-net
(#243), a retry-classification fix (#239), and the v20.8.0 embedder follow-ups
(#238 bulk upsert, #240 tool-record-key namespacing storage-level, #241
`withCircuitBreaker` factory). No breaking changes — the new surfaces
(`IRagBackendWriter.upsertManyPrecomputedRaw`, `withCircuitBreaker`,
`IToolRecordKey` / `SmartAgentBuilder.withToolRecordKey`, `ControlFailure.note`)
are all additive.

## 20.8.0

MCP tool vectorization no longer exceeds a provider's batch cap (#236). Chunking
and retry are now properties of the embedder, composed once in `resolveEmbedder`,
so every `embedBatch` caller inherits them. Adds `rag.maxBatchSize`, the
`IBatchSizeLimited` contract, and `/health` `components.toolCatalog` reporting a
partial catalog as `degraded` (HTTP stays 200; readiness untouched).

## 20.7.1

### Fixed

- Controller leaf steps (no `requires`) no longer self-lookup their own evidence,
  which read `MISSING` and drove a spurious reviewer-reject/replan loop (#213, #230).
  A leaf step now gets no dependency evidence and is judged from the executor's
  result alone.

### Documentation

- Planner classification across pipelines added to ARCHITECTURE (#233), and a full
  pre-release documentation accuracy audit corrected stale/inaccurate references
  across the whole doc set (#234, #235): CLI/scripts, routing modes, config keys,
  interface signatures, the six builder-factories, launcher config paths, and
  provider/package listings.

## 20.7.0

### Fixed

- Tool errors on locked/contended objects no longer loop, balloon, or hang
  (#213, #231). A delivered MCP tool-level error (e.g. a locked SAP object
  returning `isError: true`) was lost before it reached the controller, so a
  failed call looked like a delivered result and the executor retried it
  indefinitely (token balloon / `(no response)`, and a failed activation could be
  reported as success). `isError` is now threaded end to end across all transports
  (stdio, streamable-HTTP, embedded) via `McpCallResult { text; isError }`.

### Changed

- The controller acts on a delivered tool error: it cuts the step on the first
  `isError: true` tool round (executor tool-loop stops, reviewer skipped), settles
  it failed with the tool's error text, and the planner then replans (if the
  failure is in something it chose) or emits a terminal `error` decision that
  surfaces the real tool error to the consumer (if the request pinned the failing
  constraint). No error taxonomy hardcoded.

### Added

- `NextStep` gains an `error` variant (`{ kind: 'error'; error: string }`),
  produced by the controller planner (`parsePlan` / `callPlan` / `next()`) and
  terminated by the coordinator handler. Additive; `next` / `done` / `rewind`
  unchanged.

## 20.6.0

### Fixed

- **Per-session MCP client isolation for concurrent tool-use (#213, PR #226).**
  Concurrent MCP-tool-using requests no longer cross responses. Previously every
  session shared one global MCP client by reference, so concurrent `callTool`
  invocations on the single connection interleaved — one response ballooned
  (absorbing both conversations' tool results) while the other returned
  `(no response)` with near-zero tokens. Each session now gets its own MCP client
  for tool *execution* (lazy-connects on first call), while tool *selection*
  still reads the shared, pre-vectorized catalog (no extra embedding work). Same
  failure class as the LLM `keepAlive` fix (#219), now closed for the MCP client.

### Added

- **`agent.mcpSharedClient` opt-out (default `false`).** Set `true` to reuse one
  shared MCP client across all sessions (the pre-isolation behavior) when the
  upstream MCP server permits only a single connection. Isolation applies only to
  the server-owned YAML `mcp:` path; injected clients (`withMcpClients`,
  plugin-provided) and an injected `connectMcp` seam stay shared by design.

### Docs

- Documented per-session MCP isolation and `agent.mcpSharedClient` in
  EXAMPLES.md, a new TROUBLESHOOTING.md entry (concurrent responses crossing),
  and DEPLOYMENT.md session-affinity. Corrected earlier v20.5.0 doc fabrications
  (no `mcp.strategy` YAML key; accurate interface signatures in INTEGRATION.md).

## 20.5.0

### Features

- **Per-round tool-loop context strategy — `IToolLoopContextStrategy` (#224).** A consumer-swappable seam for how each tool-loop round forms the executor's context, with four strategies: `LegacyAccumulate` (byte-identical default), `Window` (RAG-less bounded window), `RagRecall` (generic RAG-managed, fail-loud `runId`+counter), and `LegacyTranscript` (one-release resume migration). Threaded via a DI factory (builder + `ctx` + deps); the controller injects `RagRecall`, the server default and the direct `SmartAgent` inject `Window`, a bare agent keeps `LegacyAccumulate`. Both the shared tool-loop and the direct loop now form per-round context via the strategy (+ a `controlTail` for validation reprompts), dropping raw transcript accumulation. Effect on a heavy live run: the outlier prompt dropped from ~1.1M to ~134k tokens and per-round executor context from ~30.7k to ~7.8k.
- **Controller per-step / per-run execution control — `IStepExecutionControl` + `IRunExecutionControl` (#224).** Two focused ISP seams that give the controller a *time* budget (it previously had only count budgets, so a non-converging plan step could run to the outer HTTP timeout — an executor livelock). `DefaultStepExecutionControl` adds a wall-clock `budgets.perStepTimeoutMs` (explicit `AbortController`+`setTimeout`) plus a prospective `maxToolCalls` gate; the per-step `AbortSignal` is merged (`AbortSignal.any`) into **both** the executor LLM call and MCP `callTool`/`listTools`, so the step is bounded regardless of what consumed the time. A cut is a typed `control-failure` (`'maxToolCalls' | 'step-timeout' | 'control-failure'`) that the planner replans on; the #223 MCP-unavailable fail-loud order is preserved. `IRunExecutionControl` ships as a no-op default (run-level budget deferred). Wired via `BuildAgentDeps` / `IPipelineContext` (no builder change); no injection + no `perStepTimeoutMs` ⇒ byte-identical.
- **`IAuxiliaryMcpTools` — pipeline-level auxiliary/service MCP tools, first tool `wait` (#225).** A narrow, consumer-swappable seam (`listTools`/`callTool`, **not** `extends IMcpClient`, no `healthCheck`, outside the MCP fail-loud classifier) through which a pipeline contributes stateless service tools into the tool-selection catalog and the `callMcp` bridge — always present, even MCP-less. The default `wait` tool pauses N seconds (clamped to a max, and bounded above by `perStepTimeoutMs` — a wait beyond the step budget is cut → `step-timeout`→replan; an abort propagates and is never mapped to a string). `DefaultAuxiliaryMcpTools`/`makeWaitTool`/`cancelableDelay` live in `@mcp-abap-adt/llm-agent-mcp`; the composition (`resolveAuxDefs`/`assertNoAuxCollision`/`composeAuxiliaryBridge`/`composeAuxiliarySelect`) in `@mcp-abap-adt/llm-agent-server-libs`. Wired via `BuildAgentDeps.auxiliaryMcpTools` / `IPipelineContext.auxiliaryMcpTools`; the controller contributes the default `wait` at `build()`, consumer overrides the whole provider. RAG is deliberately **not** exposed through this seam.

### Config

- **`pipeline.config.budgets.perStepTimeoutMs`** (controller) — optional per-step wall-clock budget in ms. Absent ⇒ time never fires (count-only bound, as before).

### Behavior notes

- The controller default now adds `wait` to its offered tools (the livelock-mitigation point). Restore the prior tool surface by injecting an empty provider: `ctx.auxiliaryMcpTools = new DefaultAuxiliaryMcpTools([])`.
- **Fail-loud collision:** a controller + MCP deployment whose domain catalog already exposes a tool named `wait` now **throws at build** (`assertNoAuxCollision`) — intentional (better than silently shadowing); remedy: rename the auxiliary tool or inject an empty provider.
- The guidance for using `wait` (decompose an async `activate` into `activate → wait → verify` as separate plan steps) is a **consumer skill** (skills-RAG, runtime) reaching the controller planner via its existing skills-recall hook — it is NOT shipped in these packages.

## 20.4.0

### Fixes

- **The controller pipeline no longer returns a silent `(no response)` when the MCP *server* is unavailable (transport drop / `fetch failed` / 404 / 502) mid-run (#223).** An unrecoverable MCP availability error during the executor's tool step is now escalated and surfaced as a LOUD error instead of degrading to empty content. This closes the residual gap in the #201–205 fail-loud lineage — both on the shared tool-loop core (`ok:false` `OrchestratorError('MCP_UNAVAILABLE')`) and on the controller bridge (a loud `abortTerminal` "MCP server unavailable: …" chunk).
- **`toMcpError` now classifies streamable-HTTP transport errors — including a 404 route-gone (`MCP_HTTP_404`) — as MCP-unavailable (#223).** A genuine tool-level "not found" still maps to `MCP_ERROR`: the 404/"not found" match is gated inside the streamable-HTTP wrapper signature, preserving the anti-false-positive guard.
- **The controller trusts the bridge throw-contract (#223).** `buildMcpBridge` throws only when the classifier deems a failure `'unavailable'` (tool-level errors are returned as text, never thrown), so the controller catch now surfaces any thrown `McpError` loudly instead of re-checking the code with a hardcoded `isMcpUnavailable` — which previously dropped a *custom* classifier's verdict for otherwise-tool-level codes. The `pipeline: controller` path forwards `ctx.mcpFailureClassifier` into its bridge.

### Features

- **`IMcpFailureClassifier` — a consumer-swappable strategy that decides `'unavailable'` (fail loud) vs `'tool-error'` (feed back to the LLM) for a failed MCP tool call (#223).** Wired via dependency injection at both MCP-failure decision points (`buildMcpBridge` and the shared `classifyToolResult`), threaded to both tool-loop callers (the direct `SmartAgent` and the pipeline `ToolLoopHandler`), the controller bridge, and a builder seam — `builder.withMcpFailureClassifier(...)` / `BuildAgentDeps.mcpFailureClassifier`. The default `DefaultMcpFailureClassifier` (in `@mcp-abap-adt/llm-agent-mcp`) is error-based (built on the existing `isMcpUnavailable`) and adds **no** per-call round-trip. An optional `probeHealth` seam (MCP `ping` via `IMcpClient.healthCheck`) lets a consumer implement a health-confirming classifier; the default never probes. **DI/programmatic only — no YAML / `SmartServerConfig` change.**

### Notes

- With no classifier injected, runtime behavior is byte-identical to before this release (the default classifier is `isMcpUnavailable`-based and ignores the probe). New public surface: `IMcpFailureClassifier` / `McpFailureKind` (`@mcp-abap-adt/llm-agent`), `DefaultMcpFailureClassifier` (`@mcp-abap-adt/llm-agent-mcp`), `MCP_HTTP_404` in `MCP_UNAVAILABLE_CODES`, `builder.withMcpFailureClassifier(...)`, and the optional `mcpFailureClassifier` field on `IPipelineContext` / `IExecuteToolBatchArgs` / `SmartAgentDeps` / `PipelineDeps` / `BuildAgentDeps`.
- Does **not** touch the #222 request-timeout work (folded in via 20.3.0). This release supersedes the tagged-but-unpublished 20.3.0 (and the earlier held 20.1.0 / 20.2.0) — see their CHANGELOG sections.

## 20.3.0

### Fixes

- **MCP tool calls no longer hit the SDK's implicit ~60s timeout (or hang) on heavy runs (#222).** `MCPClientWrapper.callTool` now passes an explicit, consumer-owned request timeout to the MCP SDK instead of falling through to its built-in ~60s `DEFAULT_REQUEST_TIMEOUT_MSEC` (which produced `-32001: Request timed out` → a silent `(no response)` on long multi-tool controller reviews). The timeout is a **generous per-call safety net**: `resolveToolTimeout(name) = toolTimeouts[name] ?? timeout ?? 120000` (2 min default), with `resetTimeoutOnProgress` so a tool that reports progress is not cut off. A stuck/orphaned call now dies at the resolved limit — no indefinite server hang.
- Removed the redundant MCP "timeout stack": the transport `requestInit` per-request `AbortSignal.timeout` cutoff and the connect-bound are gone — there is exactly one MCP timeout (the `callTool` one). Connection availability stays governed by the connection-strategy layer; the adapter's `withAbort(signal)` cancellation is unchanged. HTTP session-resume is preserved (the live server-assigned session id survives reconnect).

### Features

- **Configurable MCP request timeouts, per client and per tool (#222).** New `mcp.timeout` (default 120000 ms) sets the per-call default; `mcp.toolTimeouts: { <toolName>: <ms> }` sets per-tool overrides (some tools legitimately take 5–15 min). Settable in YAML and programmatically; threaded through both the builder→factory and the YAML/server construction paths, for HTTP and stdio transports.
- **`IMcpRequestHeadersStrategy` (#222)** — an optional, consumer-owned strategy (default `NoopMcpRequestHeadersStrategy`, contributes nothing) to inject MCP request headers (e.g. a server-side "willing to wait longer" hint), wired via `builder.withMcpRequestHeadersStrategy(...)`. YAML users use the existing static `mcp.headers`.
- **MCP tool-call timing observability (#222).** Each MCP tool call emits a `tool_call` structured `LogEvent` (`toolName`, `isError`, `durationMs`) plus an `mcp_tool_call` session-debug step — through the existing structured logging (verbosity follows the run mode), including on timeout/unavailable failures. A `durationMs` near a tool's resolved timeout tells you which tool to raise via `toolTimeouts`.

### Notes

- This release also folds in the previously-tagged-but-unpublished 20.1.0 and 20.2.0 work (see their CHANGELOG sections): controller recalled-skill → finalizer delivery directives (#212), `/health` model-alias false-negative (#220), SAP AI Core concurrency hardening (#213/#219), `skillPlugins` docs (#211), and the monolith-decomposition campaign (#206–#218).

## 20.2.0

### Features

- **Controller: recalled skills now shape the finalizer's delivered answer (#212).** A `controllerSkillGroup` skill's output/delivery/formatting directives are honored in the delivered text, not just the plan. The engine stays agnostic — a generic honor-clause; the consumer's skill supplies the directive. With no skill configured the finalizer prompt is byte-unchanged; the "do not invent facts" guard is retained (skills govern delivery only).

### Fixes

- **`/health` no longer returns 503 for a working LLM (#220).** `LlmAdapter.healthCheck` reported a reachable LLM unhealthy when the configured model name was a valid alias absent from the provider's `/models` list (e.g. deepseek `deepseek-chat`). Now a reachable provider is healthy; LLM/RAG/MCP soft failures map to `degraded` (not `unhealthy`); `/health` returns 503 only when NOT ready (MCP-readiness gate unchanged, still fails loud); the LLM probe logs its failure cause instead of swallowing it. The `/health` JSON shape is unchanged.
- **SAP AI Core concurrency hardening (#213/#219).** `chat()` now uses a per-call non-keepAlive HTTPS agent (mirroring `streamChat`), avoiding a shared keepAlive connection that could let SAP AI Core route a response to the wrong in-flight request when concurrent requests share one XSUAA user.

### Docs

- **`skillPlugins` inline-record example uses the required `id` (not `name`) (#211).** The documented example crashed the server at startup (`id` is required; `name` is optional and defaults to `id`); corrected in `docs/EXAMPLES.md`.
- Documented that controller skills shape BOTH the planner and the finalizer (`EXAMPLES.md`, `ARCHITECTURE.md`, `PIPELINES.md`).

## 20.1.0

### Added

- **MCP readiness & fail-loud** (#201–#205): a first-class readiness surface for
  MCP-backed servers. `/health` now returns **503** while MCP is not ready; a
  pre-dispatch request gate rejects work that needs an unavailable MCP; and every
  execution surface **fails loud** instead of returning a silent `(no response)`.
  Built ON the MCP connection strategies (+ a small `IReadinessReporter`), with
  error classification and session-preserving reconnect; the builder now defaults
  MCP to a connection strategy with agent readiness.

### Changed

- **Behavior:** requests and health checks now surface MCP-unavailability errors
  loudly (503 / typed error) where prior versions could return an empty/degraded
  response. No published config key or API was removed — a config that loaded
  before still loads and runs; only genuine MCP-down conditions now error clearly.
- **Internal decomposition (monolith audit, #206; PRs #208–#218) — public API
  byte-stable, behavior-preserving.** The largest runtime files were decomposed
  into focused, individually-testable modules (all moves byte-for-byte, verified
  against characterization tests + whole-branch review):
  - `smart-server.ts` 3926 → 2559 (7 components + full HTTP handler extraction +
    `makeToolsRagHandle` factory).
  - `agent.ts` 2160 → 1302 and the shared tool-execution core deduped into
    `pipeline/handlers/tool-loop-core.ts`.
  - `config.ts` 1648 → 269 (5 modules + a thin `resolveSmartServerConfig`
    delegating per-section builders).
  - `controller-coordinator-handler.ts` 2026 → 1682 (parser/recall/usage-logging
    siblings) and an inverted dependency fixed (`planner`/`reviewer` no longer
    import from the handler).
  - `builder.ts` 1437 → 1182, extracting MCP **tool vectorization** into
    `mcp/vectorize-mcp-tools.ts` — closing the `docs/ARCHITECTURE.md` tech-debt.
  These changes are internal only; every public export path is unchanged.

## 20.0.0

### Added
- Controller planner capability-tuned planners (§C): smart-executor (default `controller`) and weak-executor (new `controller-weak` preset); preset-encoded selection; `ControllerFactory.build(config, deps, kind)` + `deps.controllerPlanner` DI seam.
### Changed
- `controller` defaults to the live digest board (smart-executor; was incremental).
### Removed
- `planner:` controller config key + `IncrementalPlanner` (clean break, fail-loud — no alias).
### Fixed / Docs
- v19 documentation-accuracy pass: migrated ~25 example configs + docs off removed shapes (`coordinator:`, structured `pipeline:{version,stages}`, `withStageHandler`) to the current `pipeline:{name,config}` model; all shipped examples config-validate.

## 19.2.0

### Added
- Controller planner — step identity & live digest board (Phase 1+2): stable per-step
  `stepId`, `plan-decision` artifacts, reviewer planning `digest` (`ReviewOutcome`),
  `stepId`+`digest` on every step-result (incl. control failures), bounded
  `renderBoard` with a guaranteed cap (fail-loud), additive board+plannerPrivate
  prompt, canonical writeOrdinal replay (no phantom planned orphans).
- Skill plugin-host & runtime gnostification (`skillPlugins:`): domain-agnostic host
  materialising consumer skills into a grouped skills-RAG; marketplace + inline
  sources; controller + assembler recall.
- Controller execution-result control & data backbone: reviewer/finalizer split,
  durable run-scope + crash recovery, run-scoped embedding recall.

### Fixed
- Results-RAG: bound embed input (`maxEmbedChars`, default 16000) for large tool/step
  results so an over-limit document no longer 400s the embedder and stalls the run;
  stored content stays full.

## 19.1.2

Release 19.1.2.

## 19.1.1

Release 19.1.1.

## 19.1.0

Release 19.1.0.

## 19.0.0

### ⚠ BREAKING CHANGES

- **Pipeline selection is now plugin-based.** The old top-level `coordinator:` YAML block and the legacy `pipeline: { mcp | rag | stages | llm }` overrides are **removed**. Select a pipeline with `pipeline: { name, config }` where `name` is `flat` | `linear` | `dag` | `stepper` | a custom plugin name. A config still using the old form **fails loud** at startup with a migration message. Top-level `llm:`, `mcp:`, `rag:`, `subagents:` are unchanged.
  - **Migration:** `coordinator: { mode: planned-react, knowledgeSeed: [...] }` → `pipeline: { name: stepper, config: { mode: planned-react, knowledgeSeed: [...] } }`; DAG (`planner`/`reviewer`/`finalizer`) → `pipeline: { name: dag, config: {...} }`; linear (`planning`/`dispatch`/`activation`) → `pipeline: { name: linear, config: {...} }`. `knowledgeSeed` now lives under `pipeline.config`. Pin a version `<= 18` for the old behavior.

### Added

- **Pipeline plugins.** A pipeline is an `IPipelinePlugin` (core `@mcp-abap-adt/llm-agent`) that builds an `IPipelineInstance` (`{ agent, close }`). Built-in `flat`/`linear`/`dag`/`stepper` wrap the existing coordinator components. Custom pipelines load dynamically via `plugins: [<module-specifier>]` (resolved against the user's cwd; a module's full `PluginExports` — incl. `embedderFactories`/`mcpClients` — is merged before RAG). Duplicate pipeline names across sources fail fast.
- **Subpath exports** from `@mcp-abap-adt/llm-agent-server-libs`: `./flat` `./linear` `./dag` `./stepper` (built-in plugins) and `./legacy/<flow>` (the pre-v19 coordinator components, for code-level composition without YAML). `IServerPipelineContext` + `createServerPipelineContext` are exported for plugin authors.

### Changed

- The per-session request-serving agent is built by the resolved pipeline plugin; the startup global agent remains the infra/passthrough handle. The plugin contract (`IPipelineInstance = { agent, close }`) stays core-clean — server concerns live in `IServerPipelineContext`.

### Fixed

- **MCP wiring.** A YAML `mcp:` block now connects **exactly once** (the prior path double-connected). `toolsRag.lookup()` resolves **synchronously before any query** (catalog eager-loaded at startup). MCP **tool-vectorization is preserved** for the YAML path (so `smart`/`flat` pipelines still surface MCP tools to the model). An explicit `mcpClients: []` **disables MCP** and overrides a YAML `mcp:` block (DI precedence).

## 18.2.0

Client-provided external tools under the DAG coordinator (#171). External (client) tools are now mode-independent (always offered; `hard` governs only internal MCP execution), consumer-executed (the worker surfaces a standard tool_call via the normal OpenAI/Anthropic round-trip — no custom transport), and carry deterministic content-addressed `ext:` ids for stateless re-run correlation. Parallel DAG workers' external calls are collected into one terminal assistant turn; incoming external results are adjacency-validated and the consumed turns stripped from internal LLM message lists.

## 18.1.2

### Patch Changes

- Fix: `usage.models` now keys by the LIVE (hot-swapped) model, not the stale initial one (#164).

  `SmartAgent.reconfigure()` swapped its own `_mainLlm` but the `DefaultPipeline` held a separate `deps.mainLlm` snapshot, so a hot-swapped request kept logging — and aggregating `usage.models` under — the initial model name. `reconfigure()` now propagates the swap into the pipeline. Also lands an env-gated `node:test` integration check that the DAG coordinator dispatches real MCP-tool work to its worker (regression gate for the toolless/hallucination path, #159), and the reviewed design spec + implementation plan for client-provided external tools under the DAG coordinator (#171).

- Updated dependencies
  - @mcp-abap-adt/llm-agent@18.1.2
  - @mcp-abap-adt/llm-agent-mcp@18.1.2
  - @mcp-abap-adt/llm-agent-rag@18.1.2
  - @mcp-abap-adt/openai-llm@18.1.2
  - @mcp-abap-adt/anthropic-llm@18.1.2
  - @mcp-abap-adt/deepseek-llm@18.1.2
  - @mcp-abap-adt/sap-aicore-llm@18.1.2
  - @mcp-abap-adt/ollama-llm@18.1.2

## 18.1.1

### Patch Changes

- Version alignment — unify ALL workspace packages to a single version.

  18.1.0 bumped only the six core packages (the changeset `fixed` group at the time), leaving the eleven provider / embedder / RAG-backend packages at 18.0.2. The `fixed` group now contains all 17 packages so every release moves them together. This release carries no functional change — it only realigns the provider/embedder/backend packages (18.0.2 → 18.1.1) and the core packages (18.1.0 → 18.1.1) to one version.

- Updated dependencies
  - @mcp-abap-adt/llm-agent@18.1.1
  - @mcp-abap-adt/llm-agent-mcp@18.1.1
  - @mcp-abap-adt/llm-agent-rag@18.1.1
  - @mcp-abap-adt/openai-llm@18.1.1
  - @mcp-abap-adt/anthropic-llm@18.1.1
  - @mcp-abap-adt/deepseek-llm@18.1.1
  - @mcp-abap-adt/sap-aicore-llm@18.1.1
  - @mcp-abap-adt/ollama-llm@18.1.1

## 18.1.0

### Minor Changes

- 18.1 — Evaluator spine, hallucination guards, and the SmartServer composition library.

  - **Evaluator (per-level input judge):** the Stepper coordinator now runs an LLM Evaluator before planning that routes a step `executable | needs-work | needs-consumer` with a `missing[]` list, on by default at all depths; recursion requires it as a terminator. The `missing` gaps drive an additive, single-intent tool search (prompt-search ∪ needs-search) so a "review the program" prompt surfaces `GetProgram` while the needs surface `GetInclude`/`GetIncludesList`.
  - **Hallucination guards (Stepper executor):** an explicit no-capability error — when the Evaluator established a need but the toolset is empty after all seeding, the executor throws a clarify signal instead of fabricating an answer (`allowToolless` to opt out); and a token-grounding detector — a final answer produced with no tool calls, no grounding facts, and tools on offer is flagged (`hallucination_suspected`) with token evidence.
  - **New package `@mcp-abap-adt/llm-agent-server-libs`:** the SmartServer composition runtime is now an importable library (between the binary and core `llm-agent-libs`). It carries `SmartServer`, `buildFromComposition`/`buildStepperRoot`, `StepperCoordinatorHandler`, coordinator config parsing, session stores, and the **pipeline builder-factories** `LinearFactory`, `DagFactory`, `CyclicFactory`, `PlannedFactory`, `DeepStepperFactory` (each builds one pipeline's `coordinator` stage handler from a typed config + role-resolving deps). `buildFromComposition` accepts a `makeRoleLlm` callback so factories work without the server's config types. `@mcp-abap-adt/llm-agent-server` is now a thin binary that depends on it (behaviour unchanged).
  - **Clean plain-mode content:** tool-loop liveness markers (`[SmartAgent: Executing X]`) are now flagged `ephemeral` and excluded from non-streaming content accumulation, so `stream:false` responses (including DAG) no longer leak execution traces into the final answer. Streaming clients still receive them as liveness. The pipeline builder-factories also gained `build()` smoke coverage for all five plus an `execute()` integration test.

### Patch Changes

- Updated dependencies
  - @mcp-abap-adt/llm-agent@18.1.0
  - @mcp-abap-adt/llm-agent-mcp@18.1.0
  - @mcp-abap-adt/llm-agent-rag@18.1.0

## 12.0.3

### Patch Changes

- 108cd1d: Complete the v12 package split: introduce `@mcp-abap-adt/llm-agent-mcp`, `@mcp-abap-adt/llm-agent-rag`, and `@mcp-abap-adt/llm-agent-libs`. `@mcp-abap-adt/llm-agent-server` becomes binary-only — composition surface lives in `llm-agent-libs`, MCP in `llm-agent-mcp`, RAG/embedder in `llm-agent-rag`, interfaces and DTOs in `llm-agent`. Top-level `makeLlm` / `makeDefaultLlm` / `makeRag` are now async (`Promise<...>`); `resolveEmbedder` remains synchronous and uses the existing prefetch contract. `SmartAgentBuilder.build()` was already async — consumers using only the builder are unaffected. Closes #125.
- Updated dependencies [108cd1d]
  - @mcp-abap-adt/llm-agent@12.0.1
  - @mcp-abap-adt/llm-agent-mcp@12.0.1
  - @mcp-abap-adt/llm-agent-rag@12.0.1
