import type { IUsageRecorder, UsageOperation } from './interfaces/usage.js';
/**
 * Core types for LLM Proxy
 */

import type { IThrottleStrategy } from './interfaces/throttle-strategy.js';
import type { CallOptions, LlmUsage } from './interfaces/types.js';

export type MessageMetadataValue =
  | string
  | number
  | boolean
  | null
  | MessageMetadataValue[]
  | { [key: string]: MessageMetadataValue | undefined };

/** Output items owned by a provider protocol and replayed as conversation history. */
export interface ProviderOutput {
  protocol: string;
  items: ReadonlyArray<{ [key: string]: MessageMetadataValue | undefined }>;
}

/** Generic reasoning levels; each model accepts its own subset. */
export const REASONING_EFFORTS = [
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const;

export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

export function isReasoningEffort(value: string): value is ReasoningEffort {
  return REASONING_EFFORTS.some((effort) => effort === value);
}

export interface Message {
  /**
   * Message role
   * - 'user': User input
   * - 'assistant': LLM response
   * - 'system': System instructions
   * - 'tool': Tool/function result
   */
  role: 'user' | 'assistant' | 'system' | 'tool';
  content: string | null;
  /** Protocol-specific output retained on assistant messages. */
  providerOutput?: ProviderOutput;
  /** Optional application metadata. */
  metadata?: {
    [key: string]: MessageMetadataValue | undefined;
  };
  /** For role='tool': ID of the tool call this result corresponds to (OpenAI/DeepSeek protocol) */
  tool_call_id?: string;
  /** For role='assistant': tool calls requested by the LLM (OpenAI/DeepSeek protocol) */
  tool_calls?: Array<{
    id: string;
    type: 'function';
    function: { name: string; arguments: string };
  }>;
}

export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  /** Original JSON when argument decoding failed; execution must reject it. */
  rawArguments?: string;
}

export interface ToolResult {
  toolCallId: string;
  name: string;
  result: unknown;
  error?: string;
  /** Tool-level error flag from the MCP `CallToolResult.isError` — a tool that
   *  RAN and FAILED (e.g. a locked SAP object). Preserved from the wire so the
   *  caller can distinguish a failed call from a delivered result (#213/#231);
   *  dropping it made an executor retry an unrecoverable failure forever. */
  isError?: boolean;
}

export interface AgentResponse {
  message: string;
  raw?: unknown;
  error?: string;
}

/** Original provider diagnostics for a normalized error finish. */
export interface ProviderStop {
  reason: string;
  refusalCategory?: string;
}

export interface LLMResponse {
  content: string;
  raw?: unknown;
  providerOutput?: ProviderOutput;
  providerStop?: ProviderStop;
  finishReason?: string;
  /**
   * Streaming tool-call deltas emitted by the underlying provider, normalized
   * across providers (SAP AI SDK, OpenAI/DeepSeek, Anthropic). In a stream,
   * consumers should accumulate these by `index` to reconstruct full tool calls.
   */
  toolCalls?: Array<{
    index: number;
    id?: string;
    name?: string;
    arguments?: string;
  }>;
  /**
   * Normalized token usage in camelCase (LlmUsage). Providers MUST map their
   * SDK-specific shape (e.g. OpenAI's snake_case `prompt_tokens`, Anthropic's
   * `input_tokens`/`output_tokens`, SAP AI SDK's `prompt_tokens`) to this
   * canonical shape so downstream consumers (tool-loop accumulator,
   * /v1/usage capture, RAG cost metering) can read it uniformly.
   */
  usage?: LlmUsage;
}

export interface LLMProviderConfig extends PromptCacheOptions {
  /** Recorder used when a call does not supply its own recorder. */
  usage?: IUsageRecorder;
  /**
   * Which 429 gate this provider's calls share, when the default is not what you
   * meant.
   *
   * A rate limit is per account, so by default two providers holding different
   * credentials get separate gates — see `BaseLLMProvider.credentialScope`. Two
   * providers wrapping the same account in separate credential objects also get
   * separate gates, which is safe but loses the coordination; naming the same
   * scope on both puts them back on one. Not a secret: a label you choose.
   */
  quotaScope?: string;
  baseURL?: string;
  model?: string;
  temperature?: number;
  maxTokens?: number;
  reasoningEffort?: ReasoningEffort;
  /**
   * What this provider does when a server throttles it.
   *
   * Omit and nothing waits: the failure comes back carrying what the server
   * said, and the caller decides. This is the strategy itself, not a policy
   * with our numbers in it — a bound set out here would overrule a strategy
   * that had decided otherwise.
   */
  whenThrottled?: IThrottleStrategy;
}

/** Provider-agnostic switch; each provider owns its caching mechanism. */
export interface PromptCacheOptions {
  /** Default: true. False disables client-controlled prompt caching. */
  promptCaching?: boolean;
}

export interface LLMCallOptions extends PromptCacheOptions {
  apiKey?: CallOptions['apiKey'];
  usage?: IUsageRecorder;
  usageOp?: UsageOperation;
  /** Per-request model override. */
  model?: string;
  temperature?: number;
  maxTokens?: number;
  reasoningEffort?: ReasoningEffort;
  topP?: number;
  stop?: string[];
  /**
   * The caller's deadline, and the only one there is.
   *
   * 24.0.0 removed the library's wait budget on the grounds that a deadline
   * belongs to whoever knows who is waiting — and then offered this in its
   * place without wiring it, which left a consumer who had used the budget with
   * nothing at all.
   *
   * Honoured while waiting out a server's throttling and by the request itself,
   * so an abort ends both rather than only the part that had not started.
   */
  signal?: AbortSignal;
}

// ---------------------------------------------------------------------------
// Streaming types (used by BaseAgent subclasses)
// ---------------------------------------------------------------------------

export type AgentStreamChunk =
  | { type: 'text'; delta: string }
  | { type: 'tool_calls'; toolCalls: ToolCall[] }
  | {
      type: 'usage';
      promptTokens: number;
      completionTokens: number;
      cachedInputTokens?: number;
      cacheCreationInputTokens?: number;
      reasoningTokens?: number;
    }
  | {
      type: 'done';
      finishReason: 'stop' | 'tool_calls' | 'length' | 'error';
      providerStop?: ProviderStop;
      providerOutput?: ProviderOutput;
    };
