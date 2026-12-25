import { randomUUID } from 'node:crypto';
import type {
  CallOptions,
  IClientAdapter,
  IContextAssembler,
  IHistoryMemory,
  IHistorySummarizer,
  ILlm,
  ILlmCallStrategy,
  IMcpClient,
  IMcpFailureClassifier,
  IQueryEmbedder,
  IRag,
  IRagProviderRegistry,
  IRagRegistry,
  IRequestLogger,
  ISkillManager,
  ISubpromptClassifier,
  IToolCache,
  IToolCatalogReporter,
  IToolLoopContextStrategy,
  IToolNamespace,
  IToolRecordKey,
  LlmCallRecord,
  LlmFinishReason,
  LlmStreamChunk,
  LlmTool,
  LlmUsageAttribution,
  McpTool,
  Message,
  ModelUsageEntry,
  RagAccess,
  RagResult,
  Result,
  StreamHookContext,
  Subprompt,
  TimingEntry,
  ToolCatalogStatus,
  ToolLoopContextStrategyFactory,
} from '@mcp-abap-adt/llm-agent';
import {
  type AgentCallOptions,
  addCacheTokenUsage,
  contextExceededError,
  type IQueryExpander,
  isReadinessReporter,
  type LlmUsage,
  mergeOfferedTools,
  NoopQueryExpander,
  NoopToolCache,
  normalizeExternalTools,
  OrchestratorError,
  QueryEmbedding,
  type SmartAgentResponse,
  type StopReason,
  StreamingLlmCallStrategy,
  TextOnlyEmbedding,
  toModelToolMessages,
  toolNameFromRecord,
  toToolCallDelta,
} from '@mcp-abap-adt/llm-agent';
import { RagOrchestrator } from './agent/rag-orchestrator.js';
import { normalizeRequestOptions } from './agent-request-options.js';
import type { LlmClassifierConfig } from './classifier/llm-classifier.js';
import { LlmClassifier } from './classifier/llm-classifier.js';
import { normalizeLoopLimit } from './config/normalize-max-iterations.js';
import { validateTimeZone, withRequestTime } from './context/request-time.js';
import { withSubmitReport } from './coordinator/dialogue/submit-report-tool.js';
import { buildAgentHealthSnapshot } from './health/agent-health.js';
import type { IMcpConnectionStrategy } from './interfaces/mcp-connection-strategy.js';
import { ToolResponseRound } from './pipeline/handlers/tool-response-round.js';
import {
  type CallerResolution,
  callerIdentityKey,
  readCallerResolution,
  resolveCallerIdentity,
  withResolvedCaller,
} from './policy/caller-identity.js';
import type { OwnedRagStore } from './rag/owner-bound-query.js';
import { denyRagAccess, ownerBoundQuery } from './rag/owner-bound-query.js';

export {
  type AgentCallOptions,
  OrchestratorError,
  type SmartAgentResponse,
  type StopReason,
} from '@mcp-abap-adt/llm-agent';

import type { IPipeline } from './interfaces/pipeline.js';
import type { ILogger } from './logger/index.js';
import {
  errorUsage,
  llmWithChatUsage,
  mergeUsageCalls,
  withUsageAttribution,
  withUsageCalls,
} from './logger/llm-call-usage.js';
import { NoopRequestLogger } from './logger/noop-request-logger.js';
import { summaryToUsage } from './logger/session-request-logger.js';
import {
  logToolLoopAttempt,
  recordThrownLlmUsage,
  StreamAttemptUsage,
} from './logger/stream-attempt-usage.js';
import { WorkerRequestLogger } from './logger/worker-request-logger.js';
import { type IMcpToolRegistry, McpToolRegistry } from './mcp/tool-registry.js';
import { NoopMetrics } from './metrics/noop-metrics.js';
import type { IMetrics } from './metrics/types.js';
import { LegacyAccumulateContextStrategy } from './pipeline/context/tool-loop-context/index.js';
import { ToolLoopControlHistory } from './pipeline/context/tool-loop-control-history.js';
import { normalizeHeartbeatMs } from './pipeline/handlers/normalize-heartbeat-ms.js';
import { runPassThrough } from './pipeline/handlers/pass-through.js';
import {
  checkToolLoopResult,
  classifyToolCalls,
  executeToolBatchWithHeartbeat,
  filterAvailableTools,
  guardToolRound,
  injectPendingResults,
  injectToolPriority,
  pendingSourceMessages,
  readTaskFinish,
  runOutputValidationReprompt,
} from './pipeline/handlers/tool-loop-core.js';
import { pipelineToStream } from './pipeline/pipeline-to-stream.js';
import { fireInternalToolsAsync } from './policy/mixed-tool-call-handler.js';
import { PendingToolResultsRegistry } from './policy/pending-tool-results-registry.js';
import { ToolAvailabilityRegistry } from './policy/tool-availability-registry.js';
import type {
  IPromptInjectionDetector,
  IToolPolicy,
  SessionPolicy,
} from './policy/types.js';
import { NoopReranker } from './reranker/noop-reranker.js';
import type { IReranker } from './reranker/types.js';
import { NoopSessionManager } from './session/noop-session-manager.js';
import type { ISessionManager } from './session/types.js';
import { NoopTracer } from './tracer/noop-tracer.js';
import type { ISpan, ITracer } from './tracer/types.js';
import { NoopValidator } from './validator/noop-validator.js';
import type { IOutputValidator } from './validator/types.js';

const captureWorkerUsage = Symbol('captureWorkerUsage');
type InternalAgentCallOptions = AgentCallOptions & {
  [captureWorkerUsage]?: (calls: readonly LlmCallRecord[]) => void;
};

export type SmartAgentRagStores<K extends string = string> = Record<
  K,
  OwnedRagStore
>;

export interface SmartAgentDeps {
  mainLlm: ILlm;
  helperLlm?: ILlm;
  mcpClients: IMcpClient[];
  ragAccess?: RagAccess;
  ragStores: SmartAgentRagStores;
  classifier: ISubpromptClassifier;
  classifierLlm?: ILlm;
  classifierConfig?: LlmClassifierConfig;
  assembler: IContextAssembler;
  reranker?: IReranker;
  queryExpander?: IQueryExpander;
  logger?: ILogger;
  requestLogger?: IRequestLogger;
  toolPolicy?: IToolPolicy;
  injectionDetector?: IPromptInjectionDetector;
  tracer?: ITracer;
  metrics?: IMetrics;
  toolCache?: IToolCache;
  /** Shared tool availability state; injectable for embedded agents and tests. */
  toolAvailabilityRegistry?: ToolAvailabilityRegistry;
  outputValidator?: IOutputValidator;
  sessionManager?: ISessionManager;
  skillManager?: ISkillManager;
  clientAdapters?: IClientAdapter[];
  /** Shared embedder for RAG queries. When set, creates memoized IQueryEmbedding per request. */
  embedder?: IQueryEmbedder;
  connectionStrategy?: IMcpConnectionStrategy;
  /** Reports the startup tool-catalog vectorization result to health checks. */
  toolCatalogStatus?: IToolCatalogReporter;
  /** Tool-record-key strategy, reused on reconnect revectorization. */
  toolRecordKey?: IToolRecordKey;
  /** Tool-namespace strategy for the internal registry (resolve() +
   *  reconnect revectorization). Default: {@link defaultToolNamespace}. */
  toolNamespace?: IToolNamespace;
  historyMemory?: IHistoryMemory;
  historySummarizer?: IHistorySummarizer;
  llmCallStrategy?: ILlmCallStrategy;
  pipeline?: IPipeline;
  /**
   * Names of RAG stores whose content is English-only (e.g. MCP tool descriptions).
   * The pipeline translates the query to English before searching these stores.
   */
  translateQueryStores?: Set<string>;
  /** Registry of RAG collections (v9.1+). When present, ragStores is a live projection. */
  ragRegistry?: IRagRegistry;
  /** Registry of RAG providers for dynamic collection creation (v9.1+). */
  ragProviderRegistry?: IRagProviderRegistry;
  /** Custom MCP failure classifier. When absent the shared core uses DefaultMcpFailureClassifier. */
  mcpFailureClassifier?: IMcpFailureClassifier;
  /** Factory for per-loop tool-loop context strategy. When absent, resolved to Legacy at point-of-use. */
  toolLoopContextStrategyFactory?: ToolLoopContextStrategyFactory;
}
export interface SmartAgentConfig {
  toolTrust?: import('@mcp-abap-adt/llm-agent').ToolTrust;
  /** Deployment IANA time zone for request dates. Default: UTC. */
  timeZone?: string;
  /** Positive maximum tool-loop iterations. Omitted, null or Infinity means unlimited. */
  maxIterations?: number | null;
  /** Non-negative maximum tool calls per request; 0 forbids calls. Omitted, null or Infinity means unlimited. */
  maxToolCalls?: number | null;
  toolUnavailableTtlMs?: number;
  timeoutMs?: number;
  tokenLimit?: number;
  ragQueryK?: number;
  contextBudgetTokens?: number;
  semanticHistoryEnabled?: boolean;
  historyRecencyWindow?: number;
  historyTurnSummaryPrompt?: string;
  smartAgentEnabled?: boolean;
  sessionPolicy?: SessionPolicy;
  showReasoning?: boolean;
  ragTranslatePrompt?: string;
  /** @deprecated history is no longer summarized; full history is kept */
  historySummaryPrompt?: string;
  /** @deprecated history is no longer summarized; full history is kept */
  historyAutoSummarizeLimit?: number;
  mode?: 'hard' | 'pass' | 'smart';
  queryExpansionEnabled?: boolean;
  toolResultCacheTtlMs?: number;
  /** @deprecated history is no longer summarized; full history is kept */
  sessionTokenBudget?: number;
  /** Interval (ms) for SSE heartbeat comments during MCP tool execution. Default: 5000. */
  heartbeatIntervalMs?: number;
  /** Timeout (ms) for health-check probes (LLM, RAG, MCP). Default: 5000. */
  healthTimeoutMs?: number;

  // -- Pipeline stage toggles -----------------------------------------------

  /**
   * Whether classification stage runs. Default: false.
   * When false, input is treated as a single action — LLM handles
   * multi-step requests via the tool loop.
   * Enable when using custom pipeline with multi-store routing.
   */
  classificationEnabled?: boolean;
  /** Whether to inject matched skills into the system prompt. Default: true (when skillManager is configured). */
  skillInjectionEnabled?: boolean;
  /**
   * Whether to re-fetch MCP tool list on each tool-loop iteration. Default: true.
   * @deprecated No-op since 2.15.0 — tool lists are cached in McpClientAdapter.
   */
  refreshToolsPerIteration?: boolean;
  /** Re-select tools via RAG on each tool-loop iteration. Default: false. */
  toolReselectPerIteration?: boolean;
  /** Whether to translate non-ASCII RAG queries to English before retrieval. Default: true. */
  ragTranslateEnabled?: boolean;
  /**
   * Enable two-phase tool retrieval: other RAG stores are queried first, then
   * `build-tool-query` composes an enriched query from RAG snippets and
   * selected skills, which drives a second `rag-query` against the tools
   * store (and the `tool-select` fallback). Lets skills and domain facts
   * steer MCP tool discovery. Default: false (single-phase tool retrieval).
   */
  enrichedToolSearch?: boolean;
  /** Override the builder's retry policy. 429 retries remain abortable and unlimited. */
  retry?: {
    maxAttempts?: number;
    backoffMs?: number;
    retryOn?: number[];
    retryOnMidStream?: string[];
  };
  /**
   * Streaming behavior for multi-iteration tool loops.
   * - `'full'` (default): stream all chunks immediately, including intermediate iterations.
   * - `'final'`: buffer intermediate iterations; only stream the final response.
   * External tool calls and heartbeats are always streamed regardless of mode.
   */
  streamMode?: 'full' | 'final';
  /** Called before streaming the final response. Consumer can transform or pass through. */
  onBeforeStream?: (
    content: string,
    ctx: StreamHookContext,
  ) => AsyncIterable<string>;
}
function createTimeoutSignal(ms: number): {
  signal: AbortSignal;
  clear: () => void;
} {
  const ctrl = new AbortController();
  const id = setTimeout(
    () => ctrl.abort(new DOMException('Request timed out', 'TimeoutError')),
    ms,
  );
  return { signal: ctrl.signal, clear: () => clearTimeout(id) };
}

export interface SmartAgentReconfigureOptions {
  mainLlm?: ILlm;
  classifierLlm?: ILlm;
  helperLlm?: ILlm;
}

/** Validated runtime config: unlimited limits are represented by undefined. */
export type NormalizedSmartAgentConfig = Omit<
  SmartAgentConfig,
  'maxIterations' | 'maxToolCalls'
> & {
  maxIterations?: number;
  maxToolCalls?: number;
};

export class SmartAgent {
  private readonly config: NormalizedSmartAgentConfig;
  private readonly toolAvailabilityRegistry: ToolAvailabilityRegistry;
  private readonly tracer: ITracer;
  private readonly metrics: IMetrics;
  private readonly reranker: IReranker;
  private readonly queryExpander: IQueryExpander;
  private readonly toolCache: IToolCache;
  private readonly outputValidator: IOutputValidator;
  private readonly sessionManager: ISessionManager;
  private readonly pendingToolResults: PendingToolResultsRegistry;
  // Include injected request registries and custom history implementations that
  // only expose clear(key), so the public session lifecycle can release them.
  private readonly sessionState = new Map<
    string,
    {
      callerKeys: Set<string>;
      pending: Set<PendingToolResultsRegistry>;
      availability: Set<ToolAvailabilityRegistry>;
    }
  >();
  private readonly requestLogger: IRequestLogger;
  private readonly defaultLlmCallStrategy: ILlmCallStrategy;
  private readonly mcpToolRegistry: IMcpToolRegistry;
  private _mainLlm: ILlm;
  private _classifierLlm: ILlm | undefined;
  private _helperLlm: ILlm | undefined;
  private _classifier: ISubpromptClassifier;

  get maxToolCalls(): number | undefined {
    return this.config.maxToolCalls;
  }

  constructor(
    private readonly deps: SmartAgentDeps,
    config: SmartAgentConfig,
  ) {
    // Preserve the config reference shared with the builder's pipeline.
    this.config = Object.assign(config, {
      maxIterations: normalizeLoopLimit(config.maxIterations, 'maxIterations'),
      maxToolCalls: normalizeLoopLimit(config.maxToolCalls, 'maxToolCalls'),
    });
    validateTimeZone(this.config.timeZone ?? 'UTC');
    this.toolAvailabilityRegistry =
      deps.toolAvailabilityRegistry ??
      new ToolAvailabilityRegistry(this.config.toolUnavailableTtlMs);
    this.tracer = deps.tracer ?? new NoopTracer();
    this.metrics = deps.metrics ?? new NoopMetrics();
    this.reranker = deps.reranker ?? new NoopReranker();
    this.queryExpander = deps.queryExpander ?? new NoopQueryExpander();
    this.toolCache = deps.toolCache ?? new NoopToolCache();
    this.outputValidator = deps.outputValidator ?? new NoopValidator();
    this.sessionManager = deps.sessionManager ?? new NoopSessionManager();
    this.pendingToolResults = new PendingToolResultsRegistry();
    this.requestLogger = deps.requestLogger ?? new NoopRequestLogger();
    // Embedding usage is metered by `wrapEmbedder` on the IEmbedder underneath
    // the query embedder (`symmetricEmbedder(wrapEmbedder(e))`).
    this.defaultLlmCallStrategy =
      deps.llmCallStrategy ?? new StreamingLlmCallStrategy();
    this.mcpToolRegistry = new McpToolRegistry(
      deps.mcpClients,
      deps.connectionStrategy,
      deps.ragStores,
      {
        requestLogger: this.requestLogger,
        logger: deps.logger,
        toolRecordKey: deps.toolRecordKey,
        toolNamespace: deps.toolNamespace,
      },
    );
    this._mainLlm = deps.mainLlm;
    this._helperLlm = deps.helperLlm;
    this._classifier = deps.classifier;
    this._classifierLlm = deps.classifierLlm;
  }

  /** Current main LLM instance. Use this for direct LLM calls that should respect hot-swap. */
  get currentMainLlm(): ILlm {
    return this._mainLlm;
  }

  /** Apply a partial config update at runtime (hot-reload). */
  applyConfigUpdate(update: Partial<SmartAgentConfig>): void {
    const nextConfig = {
      ...this.config,
      ...update,
      maxIterations: normalizeLoopLimit(
        'maxIterations' in update
          ? update.maxIterations
          : this.config.maxIterations,
        'maxIterations',
      ),
      maxToolCalls: normalizeLoopLimit(
        'maxToolCalls' in update
          ? update.maxToolCalls
          : this.config.maxToolCalls,
        'maxToolCalls',
      ),
    };
    // Validate the entire patch before publishing it to all config consumers.
    Object.assign(this.config, nextConfig);
  }

  /**
   * Replace active LLM instances at runtime.
   * Changes apply to new requests only — in-flight requests continue
   * using the dependency snapshot captured at request start.
   * Reconfigured LLMs do not inherit builder-time wrappers (retry, circuit breaker, rate limiter).
   *
   * **Important:** This is the only supported way to hot-swap LLMs.
   * Direct mutation of `deps` fields has no effect — SmartAgent copies
   * deps into private fields at construction time.
   *
   * @example
   * ```typescript
   * // built by your composition root, e.g. new LlmAdapter(new LlmProviderBridge(provider))
   * const newLlm: ILlm = await myComposition.makeLlm({ model: 'gpt-5.4-pro' });
   * handle.agent.reconfigure({ mainLlm: newLlm });
   * // handle.chat() and handle.streamChat() now use the new LLM
   * ```
   */
  reconfigure(update: SmartAgentReconfigureOptions): void {
    if (update.mainLlm) {
      this._mainLlm = update.mainLlm;
    }
    if (update.helperLlm) {
      this._helperLlm = update.helperLlm;
    }
    if (update.classifierLlm) {
      this._classifierLlm = update.classifierLlm;
      this._classifier = new LlmClassifier(
        update.classifierLlm,
        this.deps.classifierConfig,
        this.requestLogger,
      );
    }
    // Propagate the swap into the structured pipeline (when configured via the
    // Builder). The pipeline keeps its own deps snapshot and derives the usage
    // `byModel` key from `ctx.mainLlm.model`; without this, post-swap requests
    // would keep being logged under the INITIAL model (issue #164).
    this.deps.pipeline?.reconfigure?.({
      mainLlm: update.mainLlm,
      helperLlm: update.helperLlm,
      classifierLlm: update.classifierLlm,
    });
  }

  /**
   * Add a custom RAG store at runtime. Takes effect on the next request.
   * Built-in store names ('tools', 'history') cannot be overwritten.
   *
   * @param options.translateQuery — when true, the pipeline translates the
   *   query to English before searching this store (useful for stores with
   *   English-only content like MCP tool descriptions).
   */
  addRagStore(
    name: string,
    store: IRag,
    options?: { translateQuery?: boolean },
  ): void {
    if (name === 'tools' || name === 'history') {
      throw new Error(
        `Cannot overwrite built-in RAG store "${name}" via addRagStore()`,
      );
    }
    if (this.deps.ragRegistry) {
      // Route through registry so the ragStores projection (and any listeners)
      // see the change. Deployment stores are globals.
      if (this.deps.ragRegistry.get(name, 'global')) {
        this.deps.ragRegistry.unregister(name, 'global');
      }
      this.deps.ragRegistry.register(name, store, undefined, {
        displayName: name,
        scope: 'global',
      });
    } else {
      // Fallback for consumers that built SmartAgentDeps without a registry.
      this.deps.ragStores[name] = {
        name,
        owner: { scope: 'global' },
        rag: store,
      };
    }
    if (options?.translateQuery) {
      if (!this.deps.translateQueryStores) {
        this.deps.translateQueryStores = new Set();
      }
      this.deps.translateQueryStores.add(name);
    }
    this.deps.pipeline?.rebuildStages?.();
  }

  /**
   * Remove a custom RAG store at runtime. Takes effect on the next request.
   * Built-in store names ('tools', 'history') cannot be removed.
   */
  removeRagStore(name: string): void {
    if (name === 'tools' || name === 'history') {
      throw new Error(
        `Cannot remove built-in RAG store "${name}" via removeRagStore()`,
      );
    }
    if (this.deps.ragRegistry) {
      this.deps.ragRegistry.unregister(name, 'global');
    } else {
      delete this.deps.ragStores[name];
    }
    this.deps.translateQueryStores?.delete(name);
    this.deps.pipeline?.rebuildStages?.();
  }

  /**
   * Close a session: remove session-scoped RAG collections for the given
   * sessionId and flush all caller-scoped in-memory state for that session.
   * Supplying a caller limits in-memory clearing to that identity.
   * Errors from registry cleanup are logged but not thrown — best-effort.
   */
  async closeSession(sessionId: string, options?: CallOptions): Promise<void> {
    if (this.deps.ragRegistry) {
      const res = await this.deps.ragRegistry.closeSession(sessionId);
      if (!res.ok) {
        this.deps.logger?.log({
          type: 'warning',
          traceId: 'close_session',
          message: `closeSession(${sessionId}) failed: ${res.error.message}`,
        });
      }
    }
    const identity = resolveCallerIdentity(options, sessionId);
    const key =
      identity.kind === 'caller'
        ? callerIdentityKey(identity.caller)
        : undefined;
    if (identity.kind === 'caller' && key !== undefined) {
      this.deps.historyMemory?.clear(key);
      this.pendingToolResults.clear(identity.caller);
      this.toolAvailabilityRegistry.clear(key);
      const state = this.sessionState.get(sessionId);
      for (const registry of state?.pending ?? [])
        registry.clear(identity.caller);
      for (const registry of state?.availability ?? []) registry.clear(key);
      state?.callerKeys.delete(key);
    } else if (options === undefined) {
      const state = this.sessionState.get(sessionId);
      this.deps.historyMemory?.clearSession?.(sessionId);
      for (const callerKey of state?.callerKeys ?? [])
        this.deps.historyMemory?.clear(callerKey);
      this.pendingToolResults.clearSession(sessionId);
      this.toolAvailabilityRegistry.clearSession(sessionId);
      for (const registry of state?.pending ?? [])
        registry.clearSession(sessionId);
      for (const registry of state?.availability ?? [])
        registry.clearSession(sessionId);
      this.sessionState.delete(sessionId);
    }
  }

  /** Returns the model identifiers of the currently active LLM instances. */
  getActiveConfig(): {
    mainModel?: string;
    classifierModel?: string;
    helperModel?: string;
  } {
    return {
      mainModel: this._mainLlm.model,
      classifierModel: this._classifierLlm?.model,
      helperModel: this._helperLlm?.model,
    };
  }

  /** Returns whitelisted runtime-safe agent config fields (for HTTP DTO). */
  getAgentConfig(): {
    maxIterations?: number;
    maxToolCalls?: number;
    ragQueryK?: number;
    toolUnavailableTtlMs?: number;
    showReasoning?: boolean;
    /** @deprecated history is no longer summarized; full history is kept */
    historyAutoSummarizeLimit?: number;
    classificationEnabled?: boolean;
  } {
    return {
      maxIterations: this.config.maxIterations,
      maxToolCalls: this.config.maxToolCalls,
      ragQueryK: this.config.ragQueryK,
      toolUnavailableTtlMs: this.config.toolUnavailableTtlMs,
      showReasoning: this.config.showReasoning,
      historyAutoSummarizeLimit: this.config.historyAutoSummarizeLimit,
      classificationEnabled: this.config.classificationEnabled,
    };
  }

  /**
   * Readiness (implements `IReadinessReporter`): delegate to the MCP connection
   * strategy when it reports readiness, else `true` (no strategy / non-reporting ⇒
   * readiness unknown → ready). Consumers (e.g. a server's `/health` + request
   * gate) detect this via `isReadinessReporter(agent)` — no growth of `ISmartAgent`.
   */
  isReady(): boolean {
    const strategy = this.deps.connectionStrategy;
    return isReadinessReporter(strategy) ? strategy.isReady() : true;
  }

  /**
   * Tool-catalog status (implements `IToolCatalogReporter`): delegate to the
   * holder the builder populated. `undefined` means nothing was vectorized.
   * Consumers detect this via `isToolCatalogReporter(agent)` — no growth of
   * `ISmartAgent`.
   */
  getToolCatalogStatus(): ToolCatalogStatus | undefined {
    return this.deps.toolCatalogStatus?.getToolCatalogStatus();
  }

  async healthCheck(options?: CallOptions): Promise<
    Result<
      {
        llm: boolean;
        rag: boolean;
        mcp: { name: string; ok: boolean; error?: string }[];
      },
      OrchestratorError
    >
  > {
    const HEALTH_TIMEOUT_MS = this.config.healthTimeoutMs ?? 5_000;
    const { signal: timeoutSignal, clear: clearTimeout_ } =
      createTimeoutSignal(HEALTH_TIMEOUT_MS);
    const healthOptions: CallOptions = {
      ...options,
      signal: AbortSignal.any(
        options?.signal ? [timeoutSignal, options.signal] : [timeoutSignal],
      ),
      maxTokens: 1,
    };

    try {
      const snapshot = await buildAgentHealthSnapshot(
        this._mainLlm,
        this.deps.ragStores,
        this.mcpToolRegistry.getActiveClients(),
        healthOptions,
      );
      return { ok: true, value: snapshot };
    } finally {
      clearTimeout_();
    }
  }

  async process(
    textOrMessages: string | Message[],
    options?: AgentCallOptions,
  ): Promise<Result<SmartAgentResponse, OrchestratorError>> {
    let content = '';
    let progressContent = '';
    let finalIteration = false;
    const totalUsage: {
      promptTokens: number;
      completionTokens: number;
      totalTokens: number;
      models?: Record<string, ModelUsageEntry>;
    } = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
    let stopReason: StopReason = 'stop';
    let stopped: true | undefined;
    let budget: {
      budgetExhausted?: boolean;
      maxToolCalls?: number;
      toolCallCount?: number;
    } = {};
    const collectedToolCalls: Array<{
      id: string;
      type: 'function';
      function: { name: string; arguments: string };
    }> = [];
    // Map streaming index → position in collectedToolCalls for delta correlation
    const indexToPosition = new Map<number, number>();
    let executedToolCallCount: number | undefined;
    let workerCalls: readonly LlmCallRecord[] = [];
    let streamError: OrchestratorError | undefined;
    const returnedCalls = new Map<string, LlmCallRecord>();
    const streamOptions: InternalAgentCallOptions = {
      ...options,
      [captureWorkerUsage]: (calls) => {
        workerCalls = calls;
      },
      onToolCallCount: (count, max) => {
        executedToolCallCount = count;
        options?.onToolCallCount?.(count, max);
      },
    };
    for await (const chunk of this.streamProcess(
      textOrMessages,
      streamOptions,
    )) {
      if (!chunk.ok) {
        streamError = chunk.error;
        break;
      }
      for (const call of chunk.value.usageCalls ?? []) {
        if (!returnedCalls.has(call.callId))
          returnedCalls.set(call.callId, call);
      }
      if (chunk.value.content && !chunk.value.ephemeral)
        content += chunk.value.content;
      if (chunk.value.iterationEnd === 'tool_calls') {
        progressContent += content;
        content = '';
        finalIteration = false;
      } else if (chunk.value.iterationEnd === 'retry') {
        content = '';
        finalIteration = false;
      } else if (chunk.value.iterationEnd === 'final') {
        finalIteration = true;
      }
      if (chunk.value.toolCalls) {
        for (const tc of chunk.value.toolCalls) {
          const delta = toToolCallDelta(tc, collectedToolCalls.length);
          // Try to find existing entry by index first (streaming deltas),
          // then by id (non-streaming / first delta with id).
          const posByIndex = indexToPosition.get(delta.index);
          const existing =
            posByIndex !== undefined
              ? collectedToolCalls[posByIndex]
              : delta.id
                ? collectedToolCalls.find((c) => c.id === delta.id)
                : undefined;
          if (existing) {
            if (delta.arguments) existing.function.arguments += delta.arguments;
          } else if (delta.name) {
            const pos = collectedToolCalls.length;
            collectedToolCalls.push({
              id: delta.id || '',
              type: 'function',
              function: {
                name: delta.name,
                arguments: delta.arguments || '',
              },
            });
            indexToPosition.set(delta.index, pos);
          }
        }
      }
      if (chunk.value.budgetExhausted)
        budget = {
          budgetExhausted: true,
          maxToolCalls: chunk.value.maxToolCalls,
          toolCallCount: chunk.value.toolCallCount,
        };
      if (chunk.value.stopped) {
        stopped = true;
        stopReason = 'stop';
      }
      if (chunk.value.finishReason === 'tool_calls') {
        stopReason = 'tool_calls';
      }
      if (chunk.value.usage) {
        Object.assign(
          totalUsage,
          addCacheTokenUsage(totalUsage, chunk.value.usage),
        );
        totalUsage.promptTokens += chunk.value.usage.promptTokens;
        totalUsage.completionTokens += chunk.value.usage.completionTokens;
        totalUsage.totalTokens += chunk.value.usage.totalTokens;
        if (chunk.value.usage.models) {
          totalUsage.models = chunk.value.usage.models;
        }
      }
    }
    const usageCalls = mergeUsageCalls(workerCalls, [
      ...returnedCalls.values(),
    ]);
    if (streamError) {
      return { ok: false, error: withUsageCalls(streamError, usageCalls) };
    }
    return {
      ok: true,
      value: {
        content: finalIteration ? content : progressContent + content,
        iterations: 1,
        // Executed internal tool calls; when none executed, calls surfaced to the caller.
        toolCallCount: executedToolCallCount ?? collectedToolCalls.length,
        ...budget,
        stopReason,
        ...(stopped ? { stopped } : {}),
        ...(collectedToolCalls.length > 0
          ? { toolCalls: collectedToolCalls }
          : {}),
        usage: totalUsage,
        ...(usageCalls.length > 0 ? { usageCalls } : {}),
      },
    };
  }

  async *streamProcess(
    textOrMessages: string | Message[],
    options?: AgentCallOptions,
  ): AsyncIterable<Result<LlmStreamChunk, OrchestratorError>> {
    if (this.config.smartAgentEnabled === false) {
      yield {
        ok: false,
        error: new OrchestratorError('SmartAgent is disabled', 'DISABLED'),
      };
      return;
    }
    this.metrics.requestCount.add();
    const requestStart = Date.now();
    const traceId = options?.trace?.traceId ?? randomUUID();
    const rootSpan = this.tracer.startSpan('smart_agent.process', {
      traceId,
      attributes: { 'smart_agent.mode': this.config.mode || 'smart' },
    });
    let timeoutCleanup: (() => void) | undefined;
    let opts: CallOptions | undefined = options;
    if (this.config.timeoutMs) {
      const { signal, clear } = createTimeoutSignal(this.config.timeoutMs);
      timeoutCleanup = clear;
      opts = {
        ...options,
        signal: AbortSignal.any(
          options?.signal ? [options.signal, signal] : [signal],
        ),
      };
    }
    // Normalize AFTER the timeout-merge (which rebuilds opts from the original
    // options): write the generated traceId into opts.trace and attach the
    // per-request logger, so every downstream logLlmCall is request-scoped and
    // the embedder-boundary wrapper can attribute embedding spend.
    const workerLogger = options?.parentRequestLogger
      ? new WorkerRequestLogger(this.requestLogger, options.parentRequestLogger)
      : undefined;
    const requestLogger = workerLogger ?? this.requestLogger;
    const internalOptions: InternalAgentCallOptions | undefined = options;
    opts = normalizeRequestOptions(opts, traceId, requestLogger);
    // Message-array callers own their context, including request time, unless
    // they explicitly request insertion through call options.
    opts = {
      ...opts,
      requestStartedAt:
        options?.requestStartedAt ??
        (typeof textOrMessages === 'string' ? requestStart : undefined),
    };

    const mode = this.config.mode || 'smart';

    // Per-request client adapter detection from system prompt
    let detectedAdapter: IClientAdapter | undefined;
    const messages =
      typeof textOrMessages === 'string' ? undefined : textOrMessages;
    if (messages && this.deps.clientAdapters?.length) {
      const systemMsg = messages.find((m) => m.role === 'system');
      if (systemMsg?.content) {
        detectedAdapter = this.deps.clientAdapters.find((a) =>
          a.detect(
            typeof systemMsg.content === 'string' ? systemMsg.content : '',
          ),
        );
      }
    }
    const ephemeralSession =
      options?.sessionId === undefined &&
      options?.caller?.sessionId === undefined;
    const sessionId =
      options?.sessionId ?? options?.caller?.sessionId ?? randomUUID();
    const pipelinePendingResults =
      opts.pendingToolResults instanceof PendingToolResultsRegistry
        ? opts.pendingToolResults
        : this.pendingToolResults;
    const pipelineToolAvailability =
      opts.toolAvailability instanceof ToolAvailabilityRegistry
        ? opts.toolAvailability
        : this.toolAvailabilityRegistry;
    opts = withResolvedCaller(opts, sessionId);
    const identity = readCallerResolution(opts);
    if (!ephemeralSession && identity.kind === 'caller') {
      let state = this.sessionState.get(sessionId);
      if (!state) {
        state = {
          callerKeys: new Set(),
          pending: new Set(),
          availability: new Set(),
        };
        this.sessionState.set(sessionId, state);
      }
      const key = callerIdentityKey(identity.caller);
      if (key !== undefined) state.callerKeys.add(key);
      state.pending.add(pipelinePendingResults);
      state.availability.add(pipelineToolAvailability);
    }
    const externalTools = normalizeExternalTools(options?.externalTools);
    opts?.sessionLogger?.logStep('external_tools_normalized', {
      rawCount: options?.externalTools?.length ?? 0,
      normalizedCount: externalTools.length,
      normalizedNames: externalTools.map((t) => t.name),
    });
    opts?.sessionLogger?.logStep('pipeline_start', { mode, textOrMessages });
    requestLogger.startRequest(traceId);

    try {
      if (identity.kind === 'caller')
        textOrMessages = await (this.deps.pipeline
          ? pipelinePendingResults
          : this.pendingToolResults
        ).prepareInput(
          identity.caller,
          textOrMessages,
          options?.externalResults,
        );
      if (mode === 'pass') {
        const passPendingResults = this.deps.pipeline
          ? pipelinePendingResults
          : this.pendingToolResults;
        const inputMessages: Message[] =
          typeof textOrMessages === 'string'
            ? [{ role: 'user' as const, content: textOrMessages }]
            : textOrMessages;
        const passMessages = await injectPendingResults(
          withRequestTime(
            inputMessages,
            opts.requestStartedAt,
            this.config.timeZone,
          ),
          passPendingResults,
          identity,
          opts,
          options?.externalResults,
          textOrMessages,
        );
        opts?.sessionLogger?.logStep('client_request', { textOrMessages });
        for await (const chunk of runPassThrough(
          this._mainLlm,
          requestLogger,
          passMessages,
          externalTools,
          opts,
          this.config.toolTrust,
          passPendingResults,
          identity,
        )) {
          yield chunk;
        }
        rootSpan.setStatus('ok');
        rootSpan.end();
        return;
      }

      // Pipeline path (when configured via Builder)
      if (this.deps.pipeline) {
        const stream = pipelineToStream(
          this.deps.pipeline,
          textOrMessages,
          externalTools,
          {
            ...opts,
            pendingToolResults: pipelinePendingResults,
            toolAvailability: pipelineToolAvailability,
          },
          detectedAdapter,
          workerLogger ? this.requestLogger : undefined,
        );
        for await (const chunk of stream) yield chunk;
        rootSpan.setStatus('ok');
        rootSpan.end();
        return;
      }

      // Default hardcoded flow: RAG fan-out + context assembly. The orchestrator
      // is constructed PER REQUEST so it reads the LIVE _mainLlm/_helperLlm/
      // _classifier (hot-swap via reconfigure() keeps working — see issue #164).
      const orchestrator = new RagOrchestrator({
        mainLlm: this._mainLlm,
        helperLlm: this._helperLlm,
        classifier: this._classifier,
        config: this.config,
        tracer: this.tracer,
        metrics: this.metrics,
        reranker: this.reranker,
        queryExpander: this.queryExpander,
        sessionManager: this.sessionManager,
        toolAvailabilityRegistry: this.toolAvailabilityRegistry,
        mcpToolRegistry: this.mcpToolRegistry,
        requestLogger,
        ragStores: this.deps.ragStores,
        ragAccess: this.deps.ragAccess,
        embedder: this.deps.embedder,
        assembler: this.deps.assembler,
        skillManager: this.deps.skillManager,
        translateQueryStores: this.deps.translateQueryStores,
      });
      const orchResult = await orchestrator.orchestrate(textOrMessages, {
        opts,
        identity,
        rootSpan,
        sessionId,
        mode,
        externalTools,
      });
      if (!orchResult.ok) {
        rootSpan.setStatus('error', orchResult.error.message);
        rootSpan.end();
        yield orchResult;
        return;
      }
      // skillContent is NOT destructured — the caller doesn't use it; it is
      // already baked into assembledMessages inside orchestrate(). Destructuring
      // it unused would trip noUnusedLocals.
      const {
        retrieved,
        finalTools,
        toolsAvailable,
        assembledMessages,
        mainAction,
        toolClientMap,
      } = orchResult.value;

      // 4. Single Streaming Loop
      const stream = this._runStreamingToolLoop(
        requestLogger,
        mainAction,
        retrieved,
        assembledMessages,
        toolClientMap,
        opts,
        identity,
        rootSpan,
        sessionId,
        externalTools,
        finalTools,
        toolsAvailable,
        textOrMessages,
        detectedAdapter,
      );
      for await (const chunk of stream) yield chunk;
      rootSpan.setStatus('ok');
    } catch (error) {
      const calls = workerLogger?.usageCalls ?? [];
      const terminal = contextExceededError(error);
      if (!terminal) throw withUsageCalls(error, calls);
      yield {
        ok: false,
        error: withUsageCalls(
          withUsageAttribution(terminal, errorUsage(error)),
          calls,
        ),
      };
    } finally {
      if (ephemeralSession && identity.kind === 'caller') {
        const pendingResults = this.deps.pipeline
          ? pipelinePendingResults
          : this.pendingToolResults;
        const toolAvailability = this.deps.pipeline
          ? pipelineToolAvailability
          : this.toolAvailabilityRegistry;
        pendingResults.clear(identity.caller);
        toolAvailability.clear(callerIdentityKey(identity.caller));
      }
      requestLogger.endRequest(traceId);
      if (workerLogger) {
        internalOptions?.[captureWorkerUsage]?.(workerLogger.usageCalls);
        workerLogger.dropRequest(traceId);
      }
      rootSpan.end();
      timeoutCleanup?.();
      this.metrics.requestLatency.record(Date.now() - requestStart);
    }
  }

  private async *_runStreamingToolLoop(
    requestLogger: IRequestLogger,
    _action: Subprompt,
    _retrieved: {
      ragResults: Record<string, RagResult[]>;
      tools: McpTool[];
    },
    initialMessages: Message[],
    toolClientMap: Map<string, IMcpClient>,
    opts: AgentCallOptions | undefined,
    identity: CallerResolution,
    parentSpan: ISpan,
    sessionId: string,
    externalTools: LlmTool[],
    activeTools: LlmTool[],
    toolsAvailable: number,
    sourceInput: string | Message[],
    clientAdapter?: IClientAdapter,
  ): AsyncIterable<Result<LlmStreamChunk, OrchestratorError>> {
    const toolLoopSpan = this.tracer.startSpan('smart_agent.tool_loop', {
      parent: parentSpan,
    });
    let toolCallCount = 0;
    let lastToolsSelected: number | undefined;
    let lastToolsAvailable: number | undefined;
    let available = toolsAvailable;
    let messages = initialMessages;
    // Retain tool-round text that has not been streamed until a cooperative stop.
    let stoppedContent = '';
    const bufferedFallback = (): string =>
      stoppedContent.trim()
        ? clientAdapter
          ? clientAdapter.wrapResponse(stoppedContent)
          : stoppedContent
        : '';
    const usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
    const externalToolNames = new Set(externalTools.map((t) => t.name));
    const timingLog: TimingEntry[] = [];
    const loopStart = Date.now();
    let currentTools = activeTools;
    const localBlocks = new Set<string>();

    messages = injectToolPriority(messages, externalTools);
    // staticPrefix is immutable across all iterations — re-emitted every round.
    const staticPrefix = await injectPendingResults(
      messages,
      this.pendingToolResults,
      identity,
      opts,
      opts?.externalResults,
      sourceInput,
    );
    const strategy: IToolLoopContextStrategy = (
      this.deps.toolLoopContextStrategyFactory ??
      (() => new LegacyAccumulateContextStrategy())
    )({ run: undefined });
    // Preserve validation exchanges between their original tool rounds.
    const controlHistory = new ToolLoopControlHistory(staticPrefix.length);

    messages = controlHistory.restore(
      await strategy.form({
        prefix: staticPrefix,
        toolTrust: this.config.toolTrust,
        queryText: _action.text,
      }),
    );

    const finalize = async function* (
      this: SmartAgent,
      content: string,
      finishReason: LlmFinishReason | undefined,
    ): AsyncIterable<Result<LlmStreamChunk, OrchestratorError>> {
      opts?.sessionLogger?.logStep('final_response', { content, usage });

      // onBeforeStream hook — consumer transforms content before streaming
      if (this.config.onBeforeStream) {
        const hookCtx: StreamHookContext = { messages };
        for await (const chunk of this.config.onBeforeStream(
          content,
          hookCtx,
        )) {
          if (clientAdapter) {
            yield {
              ok: true,
              value: { content: clientAdapter.wrapResponse(chunk) },
            };
          } else {
            yield { ok: true, value: { content: chunk } };
          }
        }
      } else if (clientAdapter && content) {
        yield {
          ok: true,
          value: { content: clientAdapter.wrapResponse(content) },
        };
      }

      yield { ok: true, value: { content: '', iterationEnd: 'final' } };
      opts?.onPartial?.({ kind: 'iteration-end', outcome: 'final' });

      timingLog.push({ phase: 'total', duration: Date.now() - loopStart });
      toolLoopSpan.setStatus('ok');
      toolLoopSpan.end();
      const summary = requestLogger.getSummary(opts?.trace?.traceId);
      yield {
        ok: true,
        value: {
          content: '',
          finishReason: finishReason || 'stop',
          usage: {
            ...summaryToUsage(summary),
            models: summary.byModel,
          },
          timing: timingLog,
        },
      };
      return;
    }.bind(this);
    for (let iteration = 0; ; iteration++) {
      let iterationBuffer = '';
      if (opts?.signal?.aborted) {
        toolLoopSpan.setStatus('error', 'Aborted');
        toolLoopSpan.end();
        yield { ok: false, error: new OrchestratorError('Aborted', 'ABORTED') };
        return;
      }
      const earlyTaskFinish = readTaskFinish(opts, iteration);
      if (earlyTaskFinish) {
        // Task output is authoritative: validation reprompts must not restart a finished task.
        opts?.onPartial?.({ kind: 'content', delta: earlyTaskFinish.output });
        if (!clientAdapter && !this.config.onBeforeStream) {
          yield { ok: true, value: { content: earlyTaskFinish.output } };
        }
        yield* finalize(earlyTaskFinish.output, 'stop');
        return;
      }
      if (iteration > 0 && opts?.stopSignal?.aborted) {
        timingLog.push({ phase: 'total', duration: Date.now() - loopStart });
        toolLoopSpan.end();
        const summary = requestLogger.getSummary(opts?.trace?.traceId);
        yield {
          ok: true,
          value: {
            content: bufferedFallback(),
            finishReason: 'stop',
            stopped: true,
            usage: { ...summaryToUsage(summary), models: summary.byModel },
            timing: timingLog,
          },
        };
        return;
      }
      if (
        this.config.maxIterations !== undefined &&
        iteration >= this.config.maxIterations
      ) {
        timingLog.push({ phase: 'total', duration: Date.now() - loopStart });
        toolLoopSpan.addEvent('iteration_limit_reached');
        toolLoopSpan.end();
        {
          const summary = requestLogger.getSummary(opts?.trace?.traceId);
          yield {
            ok: true,
            value: {
              content: bufferedFallback(),
              finishReason: 'length',
              usage: {
                ...summaryToUsage(summary),
                models: summary.byModel,
              },
              timing: timingLog,
            },
          };
        }
        return;
      }
      // Refresh MCP tools on each iteration (when enabled)
      if (iteration > 0 && this.config.refreshToolsPerIteration !== false) {
        const refreshSpan = this.tracer.startSpan('smart_agent.refresh_tools', {
          parent: toolLoopSpan,
          attributes: { 'llm.iteration': iteration + 1 },
        });
        const refreshed = await this.mcpToolRegistry.resolve(opts);
        available = refreshed.tools.length + externalTools.length;
        const prevNames = [...toolClientMap.keys()];
        toolClientMap.clear();
        for (const [name, client] of refreshed.toolClientMap) {
          toolClientMap.set(name, client);
        }
        currentTools = mergeOfferedTools(
          refreshed.tools as LlmTool[],
          externalTools,
        );
        opts?.sessionLogger?.logStep('tools_refreshed', {
          iteration: iteration + 1,
          previous: prevNames,
          current: currentTools.map((t) => t.name),
        });
        refreshSpan.end();
      }

      // Per-iteration RAG tool re-selection (when enabled)
      if (
        iteration > 0 &&
        this.config.toolReselectPerIteration &&
        this.deps.ragStores?.tools
      ) {
        const reselectSpan = this.tracer.startSpan(
          'smart_agent.tool_reselect',
          {
            parent: toolLoopSpan,
            attributes: { 'llm.iteration': iteration + 1 },
          },
        );

        try {
          // Extract last tool calls
          const lastAssistant = [...messages]
            .reverse()
            .find((m) => m.role === 'assistant');
          const toolCallNames: string[] = [];
          if (lastAssistant && 'tool_calls' in lastAssistant) {
            const tcs = lastAssistant.tool_calls;
            if (Array.isArray(tcs)) {
              for (const tc of tcs) {
                const name = tc?.function?.name || '';
                if (name) toolCallNames.push(name);
              }
            }
          }

          // Skip for read-only tools — they rarely need different tools on retry
          const readOnlyPrefixes = [
            'Search',
            'Read',
            'Get',
            'List',
            'Describe',
          ];
          const allReadOnly =
            toolCallNames.length > 0 &&
            toolCallNames.every((n) =>
              readOnlyPrefixes.some((p) => n.startsWith(p)),
            );

          if (!allReadOnly) {
            // Build context-aware query from error/result context
            const lastToolMsg = [...messages]
              .reverse()
              .find((m) => m.role === 'tool');
            const toolResult =
              typeof lastToolMsg?.content === 'string'
                ? lastToolMsg.content.slice(0, 200)
                : '';
            const isError =
              toolResult.toLowerCase().includes('error') ||
              toolResult.toLowerCase().includes('already exist') ||
              toolResult.toLowerCase().includes('failed');

            const inputText = _action.text;
            let reSelectQuery: string;
            if (toolCallNames.length > 0 && isError) {
              const updateHints = toolCallNames
                .filter((n) => n.startsWith('Create'))
                .map((n) => n.replace(/^Create/, 'Update'))
                .join(', ');
              const hints = updateHints ? ` Need ${updateHints}.` : '';
              reSelectQuery = `${toolCallNames.join(', ')} failed: ${toolResult.slice(0, 150)}.${hints} ${inputText.slice(0, 200)}`;
            } else if (toolCallNames.length > 0) {
              reSelectQuery = `After ${toolCallNames.join(', ')}: ${toolResult}\n${inputText.slice(0, 200)}`;
            } else {
              reSelectQuery = inputText;
            }

            // Query tools RAG
            const embedding = this.deps.embedder
              ? new QueryEmbedding(reSelectQuery, this.deps.embedder, opts)
              : new TextOnlyEmbedding(reSelectQuery);

            const ragK = this.config.ragQueryK ?? 20;
            const ragResult = await ownerBoundQuery(
              this.deps.ragStores.tools,
              embedding,
              ragK,
              opts ?? {},
              this.deps.ragAccess ?? denyRagAccess,
            );
            if (!ragResult.ok) {
              yield ragResult;
              return;
            }

            if (ragResult.ok && ragResult.value.length > 0) {
              const newToolNames = new Set(
                ragResult.value
                  .map((r) => toolNameFromRecord(r.metadata))
                  .filter((n): n is string => n !== undefined),
              );

              if (newToolNames.size > 0) {
                const refreshed = await this.mcpToolRegistry.resolve(opts);
                available = refreshed.tools.length + externalTools.length;
                const newMcpTools = refreshed.tools.filter((t) =>
                  newToolNames.has(t.name),
                );
                currentTools = mergeOfferedTools(
                  newMcpTools as LlmTool[],
                  externalTools,
                );

                opts?.sessionLogger?.logStep('tools_reselected', {
                  iteration: iteration + 1,
                  query: reSelectQuery.slice(0, 100),
                  previousTools: toolCallNames,
                  newTools: [...newToolNames],
                });
              }
            }
          } else {
            opts?.sessionLogger?.logStep('tools_reselect_skipped', {
              iteration: iteration + 1,
              reason: 'read-only tools only',
              tools: toolCallNames,
            });
          }
        } finally {
          reselectSpan.end();
        }
      }

      currentTools = await withSubmitReport(
        currentTools,
        toolClientMap,
        opts,
        externalTools,
      );
      currentTools = filterAvailableTools(
        this.toolAvailabilityRegistry,
        identity,
        currentTools,
        iteration,
        opts,
        localBlocks,
      );
      if (
        this.config.maxToolCalls !== undefined &&
        toolCallCount >= this.config.maxToolCalls
      ) {
        currentTools = [];
        yield {
          ok: true,
          value: {
            content: '',
            budgetExhausted: true,
            toolCallCount,
            maxToolCalls: this.config.maxToolCalls,
          },
        };
      }
      opts?.sessionLogger?.logStep(
        `llm_request_iter_${iteration + 1}`,
        {
          messages,
          tools: currentTools,
        },
        'llm',
      );
      try {
        opts?.onActivity?.('llm call');
      } catch {
        // Supervision is informational: an observer must never fail the work.
      }
      if (
        currentTools.length !== lastToolsSelected ||
        available !== lastToolsAvailable
      ) {
        lastToolsSelected = currentTools.length;
        lastToolsAvailable = available;
        try {
          opts?.onToolsSelected?.(currentTools.length, available);
        } catch {
          /* Observers cannot affect execution. */
        }
      }
      const taskFinish = readTaskFinish(opts, iteration);
      if (taskFinish) {
        // Task output is authoritative: validation reprompts must not restart a finished task.
        opts?.onPartial?.({ kind: 'content', delta: taskFinish.output });
        if (!clientAdapter && !this.config.onBeforeStream) {
          yield { ok: true, value: { content: taskFinish.output } };
        }
        yield* finalize(taskFinish.output, 'stop');
        return;
      }
      const llmSpan = this.tracer.startSpan('smart_agent.llm_call', {
        parent: toolLoopSpan,
        attributes: { 'llm.iteration': iteration + 1 },
      });
      this.metrics.llmCallCount.add();
      const llmCallStart = Date.now();
      const stream = () =>
        this.defaultLlmCallStrategy.call(
          llmWithChatUsage(this._mainLlm, 'tool-loop'),
          toModelToolMessages(messages, this.config.toolTrust),
          currentTools,
          { ...opts, includeStreamRetryUsage: true },
        );
      let content = '';
      let finishReason: LlmFinishReason | undefined;
      let providerOutput: Message['providerOutput'];
      const toolCallsMap = new Map<
        number,
        { id: string; name: string; arguments: string }
      >();
      const attemptUsage = new StreamAttemptUsage();
      const addUsage = (attempt: LlmUsage): void => {
        Object.assign(usage, addCacheTokenUsage(usage, attempt));
        usage.promptTokens += attempt.promptTokens;
        usage.completionTokens += attempt.completionTokens;
        usage.totalTokens += attempt.totalTokens;
        this.sessionManager.addTokens(attempt.totalTokens);
      };
      const logAttempt = (
        reported?: LlmUsageAttribution,
        countEmpty = true,
      ) => {
        const calls = attemptUsage.records(
          'tool-loop',
          this._mainLlm.model,
          reported,
          opts?.signal,
          countEmpty,
        );
        logToolLoopAttempt(
          requestLogger,
          calls,
          opts?.trace?.traceId,
          addUsage,
        );
        return calls;
      };
      // Track which streaming indices belong to external tools so that
      // argument-only continuation deltas (no name field) are forwarded too.
      for await (const result of recordThrownLlmUsage(stream, logAttempt)) {
        const chunkResult = checkToolLoopResult(
          result,
          attemptUsage,
          this._mainLlm.model,
        );
        if (!chunkResult.ok) {
          const failure: typeof chunkResult.error & LlmUsageAttribution =
            chunkResult.error;
          const error = withUsageCalls(failure, logAttempt(failure, false));
          llmSpan.setStatus('error', chunkResult.error.message);
          llmSpan.end();
          toolLoopSpan.setStatus('error', chunkResult.error.message);
          toolLoopSpan.end();
          yield { ok: false, error };
          return;
        }
        const chunk = chunkResult.value;
        // Mid-stream retry: discard accumulated state and restart accumulation
        if (chunk.reset) {
          logAttempt(chunk.retryUsage);
          attemptUsage.reset();
          yield { ok: true, value: { content: '', iterationEnd: 'retry' } };
          opts?.onPartial?.({ kind: 'iteration-end', outcome: 'retry' });
          content = '';
          iterationBuffer = '';
          toolCallsMap.clear();
          finishReason = undefined;
          providerOutput = undefined;
          continue;
        }
        attemptUsage.add(chunk.usage, this._mainLlm.model, chunk.usageCalls);
        if (chunk.content) {
          content += chunk.content;
          // When a client adapter is detected, buffer content — it will be wrapped after the stream completes
          if (!clientAdapter) {
            if (this.config.streamMode === 'final') {
              iterationBuffer += chunk.content;
            } else {
              yield { ok: true, value: { content: chunk.content } };
            }
          }
        }
        if (chunk.toolCalls) {
          // Buffer calls until the complete response can be classified atomically.
          for (const [
            fallbackIndex,
            rawToolCall,
          ] of chunk.toolCalls.entries()) {
            const tc = toToolCallDelta(rawToolCall, fallbackIndex);
            if (!toolCallsMap.has(tc.index)) {
              toolCallsMap.set(tc.index, {
                id: tc.id || '',
                name: tc.name || '',
                arguments: tc.arguments || '',
              });
            } else {
              const ex = toolCallsMap.get(tc.index);
              if (ex) {
                if (tc.id) ex.id = tc.id;
                if (tc.name) ex.name = tc.name;
                if (tc.arguments) ex.arguments += tc.arguments;
              }
            }
          }
        }
        if (chunk.finishReason) finishReason = chunk.finishReason;
        providerOutput = chunk.providerOutput ?? providerOutput;
      }
      llmSpan.setStatus('ok');
      llmSpan.end();
      const llmCallDuration = Date.now() - llmCallStart;
      this.metrics.llmCallLatency.record(llmCallDuration);
      timingLog.push({
        phase: `llm_call_${iteration + 1}`,
        duration: llmCallDuration,
      });
      logAttempt();
      const hasToolCalls =
        finishReason === 'tool_calls' && toolCallsMap.size > 0;
      const responseRound = new ToolResponseRound(
        content,
        toolCallsMap.values(),
        (name) => externalToolNames.has(name) && !toolClientMap.has(name),
        undefined,
        providerOutput,
      );
      const toolCalls = hasToolCalls ? responseRound.executableCalls() : [];
      opts?.sessionLogger?.logStep(
        `llm_response_iter_${iteration + 1}`,
        { content, ...responseRound.diagnostics(toolCalls), finishReason },
        'llm',
      );
      if (finishReason === 'length') {
        const error = new OrchestratorError(
          'LLM response was truncated at a token limit.',
          'LLM_OUTPUT_TRUNCATED',
        );
        toolLoopSpan.setStatus('error', error.message);
        toolLoopSpan.end();
        yield { ok: false, error };
        return;
      }
      const val = hasToolCalls
        ? { reprompt: false, messages }
        : await runOutputValidationReprompt(
            this.outputValidator,
            content,
            messages,
            currentTools,
            opts,
            this.config.toolTrust,
          );
      const iterationEnd = hasToolCalls
        ? 'tool_calls'
        : val.reprompt
          ? 'retry'
          : 'final';
      if (iterationEnd !== 'retry') {
        opts?.onAssistantResponse?.(content);
      }
      // In 'final' mode: yield buffered content only if this is the last iteration
      if (this.config.streamMode === 'final' && iterationBuffer) {
        if (iterationEnd === 'final') {
          // Final iteration — stream the buffered content
          yield { ok: true, value: { content: iterationBuffer } };
        }
        iterationBuffer = '';
      }
      if (iterationEnd !== 'final') {
        yield { ok: true, value: { content: '', iterationEnd } };
        opts?.onPartial?.({ kind: 'iteration-end', outcome: iterationEnd });
      }
      if (
        finishReason === 'tool_calls' &&
        (clientAdapter || this.config.streamMode === 'final')
      )
        stoppedContent += content;
      if (!hasToolCalls) {
        // Output validation
        if (val.reprompt) {
          // Anchor the rejected reply and correction before any newer tool rounds.
          const appended = val.messages.slice(messages.length);
          controlHistory.append(appended);
          messages = controlHistory.restore(
            await strategy.form({
              prefix: staticPrefix,
              toolTrust: this.config.toolTrust,
              queryText: _action.text,
            }),
          );
          continue;
        }
        yield* finalize(content, finishReason);
        return;
      }
      const roundRejections =
        guardToolRound(toolCalls, opts) ?? new Map<number, string>();
      const {
        internalCalls,
        validExternalCalls,
        blockedCalls,
        hallucinations,
      } = classifyToolCalls(
        toolCalls,
        toolClientMap,
        externalToolNames,
        this.toolAvailabilityRegistry,
        identity,
        localBlocks,
      );
      for (const tc of blockedCalls) {
        responseRound.resolve(
          tc,
          `Error: Tool "${tc.name}" is temporarily unavailable in this session.`,
          true,
        );
      }
      for (const tc of hallucinations) {
        responseRound.resolve(tc, `Error: Tool "${tc.name}" not found.`, true);
      }
      const externalCalls = validExternalCalls.filter((tc) => {
        const rejection = roundRejections.get(toolCalls.indexOf(tc));
        if (rejection === undefined) return true;
        responseRound.resolve(tc, `Error: ${rejection}`, true);
        return false;
      });

      // Truncate batch to remaining budget
      const remaining =
        this.config.maxToolCalls !== undefined
          ? this.config.maxToolCalls - toolCallCount
          : internalCalls.length;
      const batch = internalCalls.slice(0, Math.max(0, remaining));
      const skipped = internalCalls.slice(batch.length);

      if (externalCalls.length > 0) {
        // Mixed calls: fire internal tools async, store pending results
        const pending = fireInternalToolsAsync(
          content,
          batch,
          this.pendingToolResults,
          identity,
          {
            toolClientMap,
            toolCache: this.toolCache,
            metrics: this.metrics,
            options: opts,
            roundCalls: toolCalls,
            roundRejections,
            skippedCalls: skipped,
            maxToolCalls: this.config.maxToolCalls,
            assistantMessage: responseRound.assistant,
            resolvedResults: responseRound.resolved(),
            precedingMessages: messages,
            sourceMessages: pendingSourceMessages(
              sourceInput,
              staticPrefix,
              messages,
            ),
            externalCalls,
          },
        );
        toolCallCount += batch.length;
        if (batch.length > 0) {
          try {
            opts?.onToolCallCount?.(toolCallCount, this.config.maxToolCalls);
          } catch {
            /* Observers cannot affect execution. */
          }
        }
        if (
          this.config.maxToolCalls !== undefined &&
          toolCallCount >= this.config.maxToolCalls
        ) {
          yield {
            ok: true,
            value: {
              content: '',
              budgetExhausted: true,
              toolCallCount,
              maxToolCalls: this.config.maxToolCalls,
            },
          };
        }
        opts?.sessionLogger?.logStep('mixed_tool_calls', {
          internal: internalCalls.map((tc) => tc.name),
          external: externalCalls.map((tc) => tc.name),
        });

        yield {
          ok: true,
          value: {
            content: '',
            toolCalls: externalCalls.map((tc, index) => ({
              index,
              id: pending.externalCalls[index].returnedId,
              name: tc.name,
              arguments: JSON.stringify(tc.arguments),
            })),
          },
        };

        timingLog.push({ phase: 'total', duration: Date.now() - loopStart });
        toolLoopSpan.setStatus('ok');
        toolLoopSpan.end();
        {
          const summary = requestLogger.getSummary(opts?.trace?.traceId);
          yield {
            ok: true,
            value: {
              content: bufferedFallback(),
              finishReason: 'tool_calls',
              usage: {
                ...summaryToUsage(summary),
                models: summary.byModel,
              },
              timing: timingLog,
            },
          };
        }
        return;
      }
      // Capture the assistant message now; record the full round (assistant +
      // tool results) atomically after the batch completes so the strategy
      // always sees a complete ToolRound.
      const heartbeatMs = normalizeHeartbeatMs(this.config.heartbeatIntervalMs);

      // Yield all progress messages before execution
      for (const tc of batch) {
        yield {
          ok: true,
          value: {
            content: `\n\n[SmartAgent: Executing ${tc.name}...]\n`,
            ephemeral: true,
          },
        };
      }

      // Execute all tool calls concurrently with heartbeat (shared core).
      const outcome = yield* executeToolBatchWithHeartbeat({
        callerResolution: identity,
        localBlocks,
        batch,
        roundCalls: toolCalls,
        roundRejections,
        toolClientMap,
        toolCache: this.toolCache,
        tracer: this.tracer,
        metrics: this.metrics,
        parentSpan: toolLoopSpan,
        toolAvailabilityRegistry: this.toolAvailabilityRegistry,
        sessionId,
        externalToolNames,
        currentTools,
        toolCallCount,
        timingLog,
        heartbeatMs,
        options: opts,
        onBatchComplete: async (outcome) => {
          outcome.toolMessages.forEach((message, index) => {
            responseRound.add(message, outcome.resultMeta[index]);
          });
          for (const tc of skipped) {
            responseRound.resolve(
              tc,
              `Error: not executed: tool-call budget of ${this.config.maxToolCalls} for this request is exhausted; return what you have and report what is missing`,
              true,
            );
          }
          const batchRound = responseRound.finish();
          await strategy.record(controlHistory.record(batchRound));
        },
        mcpFailureClassifier: this.deps.mcpFailureClassifier,
        maxToolCalls: this.config.maxToolCalls,
        onToolExecuted: (r) => {
          const traceId = opts?.trace?.traceId ?? 'agent-tool-loop';
          const isError = !r.res?.ok || (r.res.ok && !!r.res.value.isError);
          this.deps.logger?.log({
            type: 'tool_call',
            traceId,
            toolName: r.tc.name,
            isError,
            durationMs: r.duration,
          });
          opts?.sessionLogger?.logStep(
            'mcp_tool_call',
            {
              toolName: r.tc.name,
              durationMs: r.duration,
              isError,
            },
            'mcp',
          );
        },
      });

      if (outcome.escalated) return;
      if (outcome.toolCallCount !== toolCallCount) {
        toolCallCount = outcome.toolCallCount;
        try {
          opts?.onToolCallCount?.(toolCallCount, this.config.maxToolCalls);
        } catch {
          /* Observers cannot affect execution. */
        }
      }
      currentTools = outcome.currentTools;
      if (
        this.config.maxToolCalls !== undefined &&
        toolCallCount >= this.config.maxToolCalls
      ) {
        yield {
          ok: true,
          value: {
            content: '',
            budgetExhausted: true,
            toolCallCount,
            maxToolCalls: this.config.maxToolCalls,
          },
        };
      }
      messages = controlHistory.restore(
        await strategy.form({
          prefix: staticPrefix,
          toolTrust: this.config.toolTrust,
          queryText: _action.text,
        }),
      );
    }
  }
}
