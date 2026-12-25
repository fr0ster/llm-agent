import type { IDialogueTaskContext } from './dialogue-task-context.js';
import type { RagCollectionOwner } from './rag.js';
import type { RagCaller } from './rag-access.js';
import type { ToolTraceEntry } from './tool-trace.js';
import type { IUsageRecorder, UsageOperation } from './usage.js';
/**
 * Shared types for Smart Orchestrated Agent contracts.
 */

import type {
  Message,
  PromptCacheOptions,
  ProviderOutput,
  ProviderStop,
  ReasoningEffort,
} from '../types.js';
import type { StepStatus } from './adaptive-plan.js';
import type { IRequestLogger, LlmCallRecord } from './request-logger.js';
import type { OnPartial } from './streaming.js';

// ---------------------------------------------------------------------------
// Result envelope
// ---------------------------------------------------------------------------

export type Result<T, E> = { ok: true; value: T } | { ok: false; error: E };

// ---------------------------------------------------------------------------
// Trace & call options
// ---------------------------------------------------------------------------

export interface TraceContext {
  traceId: string;
  spanId?: string;
  baggage?: Record<string, string>;
}

export interface CallOptions extends PromptCacheOptions {
  /**
   * Credential for this call that overrides the provider's configured key.
   * Keep it out of persistent state, diagnostics, and errors.
   */
  apiKey?: string;
  /** Current report worker accepted text, read only when submit_report omits result. */
  dialogueReportText?: () => string;
  /** Accepted assistant content, including tool-call rounds; excludes discarded replies. */
  onAssistantResponse?: (content: string) => void;
  dialogueTask?: IDialogueTaskContext;
  onToolTrace?: (entry: ToolTraceEntry) => void;
  /** Owning request start in epoch milliseconds; preserved across tool rounds and queued tasks. */
  requestStartedAt?: number;
  usage?: IUsageRecorder;
  usageOp?: UsageOperation;
  /** Include usage information for stream retries, including attempts that emitted no chunks. */
  includeStreamRetryUsage?: boolean;
  trace?: TraceContext;
  caller?: RagCaller;
  sessionId?: string;
  userId?: string;
  signal?: AbortSignal;
  /** Stored document embeddings must receive the complete input fragment. */
  preserveEmbeddingInput?: boolean;
  /** Stop between tool-loop iterations without aborting in-flight calls. */
  stopSignal?: AbortSignal;
  /** Called once before any tool in a round executes. Each returned call index
   * rejects that call with an error result instead of executing it. A thrown
   * error rejects every call with its message. Absent: every call executes. */
  toolRoundGuard?: (
    calls: ReadonlyArray<{ name: string; arguments: Record<string, unknown> }>,
  ) => ReadonlyMap<number, string> | undefined;
  temperature?: number;
  maxTokens?: number;
  reasoningEffort?: ReasoningEffort;
  topP?: number;
  stop?: string[];
  stream?: boolean;
  /** Per-request model override. Applies to the main working LLM path (the
   *  controller executor still receives the full `CallOptions`, unchanged).
   *  It does NOT reach the reviewer, finalizer, planner, or target-state
   *  evaluator roles — those receive only a diagnostic-only subset
   *  (`sessionLogger`/`trace`/`sessionId`/`signal`) so a client-supplied
   *  override can never corrupt their internal structured output (JSON plans,
   *  verdicts). Same for temperature / maxTokens / reasoningEffort / topP / stop. */
  model?: string;
  /** Filter RAG results by namespace or other metadata. Every `IRag` store
   *  honours `sessionId` and `userId` as an identity scope (see `IRag.query`). */
  ragFilter?: {
    /** Positive owner scope and required identity, applied before top-k. */
    owner?: RagCollectionOwner;
    namespace?: string;
    userId?: string;
    caller?: RagCaller;
    sessionId?: string;

    [key: string]: unknown;
  };
  /** Detailed session debugger logger. */
  sessionLogger?: {
    logStep(name: string, data: unknown, area?: string): void;
  };
  /** Per-request logger used by the embedder-boundary usage wrapper to attribute
   *  embedding spend to this request. Optional; absent outside a request. */
  requestLogger?: IRequestLogger;
  /** Per-session sessionId-keyed registries injected by the SessionGraph.
   *  Untyped here (structural) to avoid a contracts→libs cycle; libs narrows. */
  toolAvailability?: unknown;
  pendingToolResults?: unknown;
  /**
   * Optional partial-output callback. When present, the tool-loop stage
   * forwards streaming content deltas and tool-call events as `StreamChunk`
   * values so the calling layer can render live progress.
   */
  onPartial?: OnPartial;
  /** Called when the request's executed tool-call count changes (the result's
   *  toolCallCount), with configured maxToolCalls. Fire-and-forget; callback
   *  exceptions must never break the run. */
  /** Short content-free activity label, e.g. llm call or tool GetProgram. */
  onActivity?: (action: string) => void;
  onToolCallCount?: (count: number, max?: number) => void;
  /** Reports tool definitions offered per round and all available MCP plus external
   * tools before selection/filters, only when either count changes. Fire-and-forget;
   * observer exceptions never interrupt execution. */
  onToolsSelected?: (selected: number, available: number) => void;
}

export interface ToolHeartbeat {
  /** Tool name currently being executed. */
  tool: string;
  /** Milliseconds elapsed since tool execution started. */
  elapsed: number;
}

export interface TimingEntry {
  /** Phase label, e.g. 'llm_call_1', 'tool_get_order'. */
  phase: string;
  /** Duration in milliseconds. */
  duration: number;
}

export interface LlmStreamChunk {
  /** Individual calls behind the returned usage, when available. */
  usageCalls?: readonly LlmCallRecord[];
  /** Retroactive boundary for this iteration's text. Tool-round text is progress.
   * Retain it only as a fallback if the call ends without a final iteration.
   * Retry boundaries discard rejected text, including from fallback content. */
  iterationEnd?: 'tool_calls' | 'retry' | 'final';
  budgetExhausted?: boolean;
  maxToolCalls?: number;
  toolCallCount?: number;

  content: string;
  providerOutput?: ProviderOutput;
  /** Progress event with empty content; ignored by non-streaming accumulation. */
  status?: StepStatus;
  toolCalls?: StreamToolCall[];
  finishReason?: LlmFinishReason;
  providerStop?: ProviderStop;
  /** Cooperative termination, independent of the provider finish reason. */
  stopped?: true;
  usage?: LlmUsage & {
    models?: Record<string, ModelUsageEntry>;
    components?: Record<string, ModelUsageEntry>;
    categories?: Record<string, ModelUsageEntry>;
  };
  /** Periodic heartbeat emitted while an MCP tool is executing. */
  heartbeat?: ToolHeartbeat;
  /** End-of-request timing breakdown for all phases. */
  timing?: TimingEntry[];
  /** When true, consumer must discard previously accumulated chunks — stream is being retried from scratch. */
  reset?: boolean;
  /** Attribution supplied by the failed attempt when this chunk is a retry reset. */
  retryUsage?: LlmUsageAttribution;
  /** Liveness/progress chunk (e.g. "[SmartAgent: Executing X]"). Streaming clients
   *  see it; non-streaming accumulation MUST skip it so it never lands in the final answer. */
  ephemeral?: boolean;
}

// ---------------------------------------------------------------------------
// Typed errors
// ---------------------------------------------------------------------------

export class SmartAgentError extends Error {
  declare usageCalls?: readonly LlmCallRecord[];

  constructor(
    message: string,
    public readonly code: string,
  ) {
    super(message);
    this.name = 'SmartAgentError';
  }
}

export const MODEL_CONTEXT_EXCEEDED = 'MODEL_CONTEXT_EXCEEDED';
export const EMBEDDING_CONTEXT_EXCEEDED = 'EMBEDDING_CONTEXT_EXCEEDED';

export class LlmError extends SmartAgentError {
  declare providerStop?: ProviderStop;
  declare usage?: LlmUsage;

  constructor(message: string, code = 'LLM_ERROR') {
    super(message, code);
    this.name = 'LlmError';
  }
}

export class McpError extends SmartAgentError {
  constructor(message: string, code = 'MCP_ERROR') {
    super(message, code);
    this.name = 'McpError';
  }
}

/**
 * McpError codes that mean the MCP transport/endpoint is UNAVAILABLE (not that a
 * tool ran and returned an error). Only these escalate to fail-loud / NOT_READY;
 * a plain `MCP_ERROR` (tool-level) stays LLM feedback.
 */
export const MCP_UNAVAILABLE_CODES = [
  'MCP_NOT_CONNECTED',
  'MCP_TIMEOUT',
  'MCP_TRANSPORT',
  'MCP_HTTP_403',
  'MCP_HTTP_404',
  'MCP_HTTP_502',
  'MCP_HTTP_503',
  'MCP_NO_RESPONSE',
] as const;

const MCP_UNAVAILABLE_SET = new Set<string>(MCP_UNAVAILABLE_CODES);

/** True iff `err` is an McpError whose code marks the endpoint unavailable. */
export function isMcpUnavailable(err: unknown): boolean {
  return err instanceof McpError && MCP_UNAVAILABLE_SET.has(err.code);
}

export class RagError extends SmartAgentError {
  constructor(message: string, code = 'RAG_ERROR') {
    super(message, code);
    this.name = 'RagError';
  }
}

export class ClassifierError extends SmartAgentError {
  constructor(message: string, code = 'CLASSIFIER_ERROR') {
    super(message, code);
    this.name = 'ClassifierError';
  }
}

export class AssemblerError extends SmartAgentError {
  constructor(message: string, code = 'ASSEMBLER_ERROR') {
    super(message, code);
    this.name = 'AssemblerError';
  }
}

export class SkillError extends SmartAgentError {
  constructor(message: string, code = 'SKILL_ERROR') {
    super(message, code);
    this.name = 'SkillError';
  }
}

// ---------------------------------------------------------------------------
// Subprompt
// ---------------------------------------------------------------------------

export type SubpromptType = 'action' | 'chat' | (string & {});

export interface Subprompt {
  type: SubpromptType;
  text: string;
  /** Semantic context: 'sap-abap', 'math', 'general', etc. */
  context?: string;
  /** ID of a subprompt this one depends on, or 'independent' / 'sequential'. */
  dependency?: string | 'independent' | 'sequential';
}

// ---------------------------------------------------------------------------
// LLM types
// ---------------------------------------------------------------------------

export interface LlmTool {
  name: string;
  description: string;
  /** JSON Schema describing the tool's input parameters. */
  inputSchema: Record<string, unknown>;
}

export interface LlmToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  /** Original JSON when argument decoding failed; execution must reject it. */
  rawArguments?: string;
}

export interface LlmToolCallDelta {
  index: number;
  id?: string;
  name?: string;
  arguments?: string;
}

export type StreamToolCall = LlmToolCall | LlmToolCallDelta;

export type LlmFinishReason = 'stop' | 'tool_calls' | 'length' | 'error';

export interface LlmUsage {
  cachedInputTokens?: number;
  cacheCreationInputTokens?: number;
  /** Reasoning tokens included in completionTokens. */
  reasoningTokens?: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export interface LlmUsageAttribution {
  /** Complete call records. Takes precedence over aggregated usage. */
  usageCalls?: readonly LlmCallRecord[];
  usage?: LlmUsage;
  /** Model that produced this usage, when resolved per call. */
  model?: string;
  /** Complete usage breakdown for multiple calls. Takes precedence over flat usage. */
  usageByModel?: Record<string, ModelUsageEntry>;
}

export interface TokenUsage extends LlmUsage {
  models?: Record<string, ModelUsageEntry>;
}

export interface ModelUsageEntry extends LlmUsage {
  requests: number;
}

export interface LlmResponse extends LlmUsageAttribution {
  content: string;
  providerOutput?: ProviderOutput;
  toolCalls?: LlmToolCall[];
  finishReason: LlmFinishReason;
  raw?: unknown;
}

// ---------------------------------------------------------------------------
// MCP types
// ---------------------------------------------------------------------------

export interface McpTool {
  name: string;
  description: string;
  /** JSON Schema describing the tool's input parameters. */
  inputSchema: Record<string, unknown>;
}

/**
 * A single MCP tool-result content block. The MCP spec models a tool result's
 * `content` as an ARRAY of these (`[{ type:'text', text }, …]`). The text block
 * is the one this codebase unwraps for the LLM (mcpContentToText, #267); other
 * block kinds (image/resource/…) are carried structurally via the index
 * signature and stringified unchanged.
 */
export interface McpContentBlock {
  type: string;
  /** Present on `type: 'text'` blocks — the kind unwrapped for the LLM. */
  text?: string;
  [key: string]: unknown;
}

export interface McpToolResult {
  /**
   * The tool's output. Per the MCP spec this is an array of content blocks
   * (`[{ type:'text', text }, …]`); a bare string or a structured object is also
   * accepted (embedded / legacy handlers). Flattened for the LLM by
   * mcpContentToText (#267): the canonical text envelope → its text, anything
   * else → JSON.stringify.
   */
  content: string | Record<string, unknown> | McpContentBlock[];
  isError?: boolean;
}

/**
 * The flattened result of a `callMcp` bridge dispatch: the tool's text output
 * plus whether it was a tool-level ERROR. `isError` MUST be preserved end to
 * end — dropping it (returning only the text) makes an error indistinguishable
 * from a delivered result, so a caller retries an unrecoverable failure forever
 * (issue #213: a locked SAP object returns `isError:true` that used to be lost
 * at the bridge, so the controller looped on it).
 */
export interface McpCallResult {
  text: string;
  isError: boolean;
}

export interface ToolCallRecord {
  call: LlmToolCall;
  result: McpToolResult;
}

// ---------------------------------------------------------------------------
// RAG types
// ---------------------------------------------------------------------------

export interface RagMetadata {
  /** Positive ownership discriminant; absent legacy tags never match owner queries. */
  ownerScope?: RagCollectionOwner['scope'] | 'invalid';
  id?: string;
  /** Unix timestamp (seconds) after which this record is considered expired. */
  ttl?: number;
  /** Logical namespace, e.g. "tenant/user/session". */
  namespace?: string;
  [key: string]: unknown;
}

export interface RagResult {
  text: string;
  metadata: RagMetadata;
  /** Cosine similarity score in [0, 1]. */
  score: number;
}

// ---------------------------------------------------------------------------
// Context frame
// ---------------------------------------------------------------------------

export interface ContextFrame {
  action: Subprompt;
  facts: RagResult[];
  feedback: RagResult[];
  state: RagResult[];
  tools: McpTool[];
  toolResults: ToolCallRecord[];
  constraints: {
    maxIterations?: number;
    tokenLimit?: number;
    timeoutMs?: number;
  };
}

// ---------------------------------------------------------------------------
// Stream hook
// ---------------------------------------------------------------------------

export interface StreamHookContext {
  messages: Message[];
}

// ---------------------------------------------------------------------------
// Agent config
// ---------------------------------------------------------------------------

export interface AgentConfig {
  maxIterations?: number;
  timeoutMs?: number;
  maxToolCalls?: number;
  tokenLimit?: number;
}
