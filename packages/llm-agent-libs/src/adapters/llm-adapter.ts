/**
 * LlmAdapter — wraps a bridge object implementing callWithTools/streamWithTools as ILlm.
 */

import type {
  AgentCallOptions,
  BaseAgentLlmBridge,
  AgentStreamChunk as CoreAgentStreamChunk,
  ILlm,
  IModelFilter,
  IModelInfo,
  IModelProvider,
  JsonValue,
  Message,
} from '@mcp-abap-adt/llm-agent';
import {
  type CallOptions,
  LlmError,
  type LlmResponse,
  type LlmStreamChunk,
  type LlmTool,
  type LlmToolCall,
  type LlmToolCallDelta,
  type Result,
} from '@mcp-abap-adt/llm-agent';
import { parseToolArguments } from '../pipeline/handlers/tool-response-round.js';
import { withAbort } from '../utils/with-abort.js';
import {
  normalizeFinishReason,
  responseFinishError,
} from './normalize-finish-reason.js';

export type { AgentCallOptions, BaseAgentLlmBridge };

type ParseStage = 'response' | 'stream';
type ParseDiagnostic = {
  stage: ParseStage;
  code: string;
  message: string;
  details?: Record<string, unknown>;
};
type ParseDiagnosticSink = (event: ParseDiagnostic) => void;

// ---------------------------------------------------------------------------
// Module-private helper
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// parseProviderResponse
// ---------------------------------------------------------------------------

interface WireUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
  prompt_cache_hit_tokens?: number;
  prompt_tokens_details?: {
    cached_tokens?: number;
    cache_creation_tokens?: number;
    cache_write_tokens?: number;
  };
}

type WireToolCall = {
  id: string;
  function: { name: string; arguments?: JsonValue };
};

interface WireResponse {
  usage?: WireUsage;
  stop_reason?: string | null;
  stop_details?: { category?: string | null } | null;
  content?: Array<{
    type: string;
    id: string;
    name: string;
    input?: JsonValue;
  }>;
  choices?: Array<{
    finish_reason?: string | null;
    message?: { tool_calls?: WireToolCall[] };
    delta?: {
      content?: string | null;
      tool_calls?: Array<{
        index?: number;
        id?: string;
        function?: { name?: string; arguments?: string };
      }>;
    };
  }>;
}

/** Normalize legacy bridge payloads; provider bridges supply normalized usage directly. */
function normalizeWireUsage(
  usage: WireUsage,
): NonNullable<LlmResponse['usage']> {
  const cachedInputTokens =
    usage.cache_read_input_tokens ??
    usage.prompt_tokens_details?.cached_tokens ??
    usage.prompt_cache_hit_tokens;
  const cacheCreationInputTokens =
    usage.cache_creation_input_tokens ??
    usage.prompt_tokens_details?.cache_creation_tokens ??
    usage.prompt_tokens_details?.cache_write_tokens;
  const promptTokens =
    usage.prompt_tokens ??
    (usage.input_tokens ?? 0) +
      (usage.cache_read_input_tokens ?? 0) +
      (usage.cache_creation_input_tokens ?? 0);
  const completionTokens = usage.completion_tokens ?? usage.output_tokens ?? 0;
  return {
    ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    ...(cacheCreationInputTokens !== undefined
      ? { cacheCreationInputTokens }
      : {}),
    promptTokens,
    completionTokens,
    totalTokens: usage.total_tokens || promptTokens + completionTokens,
  };
}

/**
 * Extracts tool calls and usage from the raw provider response.
 *
 * OpenAI / DeepSeek: raw.choices[0].message.tool_calls, raw.usage
 * Anthropic:         raw.content[].type === 'tool_use', raw.usage
 */
function parseProviderResponse(
  raw: Awaited<ReturnType<BaseAgentLlmBridge['callWithTools']>>,
  onDiagnostic?: ParseDiagnosticSink,
): Result<LlmResponse, LlmError> {
  const providerRaw = raw.raw as WireResponse | undefined;
  const providerOutput = raw.providerOutput
    ? { providerOutput: raw.providerOutput }
    : {};

  const toolCalls: LlmToolCall[] = [];
  let usage = raw.usage;

  // Extract usage
  if (!usage && providerRaw?.usage) {
    usage = normalizeWireUsage(providerRaw.usage);
  }

  // Reject failed responses before reconstructing discarded tool calls.
  const choice = providerRaw?.choices?.[0];
  const wireReason = providerRaw?.stop_reason ?? choice?.finish_reason;
  const reason = raw.finishReason ?? wireReason;
  const finishReason = reason ? normalizeFinishReason(reason) : undefined;
  if (
    finishReason === 'error' ||
    (wireReason &&
      wireReason !== reason &&
      normalizeFinishReason(wireReason) === 'error')
  ) {
    const original = wireReason ?? reason ?? 'error';
    const category =
      original === 'refusal' && providerRaw?.stop_details?.category;
    const stop = raw.providerStop ?? {
      reason: original,
      ...(category ? { refusalCategory: category } : {}),
    };
    return { ok: false, error: responseFinishError(stop, usage) };
  }

  // OpenAI / DeepSeek format
  if (raw.toolCalls || choice) {
    const calls =
      raw.toolCalls ??
      choice?.message?.tool_calls?.map((tc) => ({
        id: tc.id,
        name: tc.function.name,
        arguments: tc.function.arguments,
      })) ??
      [];
    for (const tc of calls) {
      const rawArguments = typeof tc.arguments === 'string' ? tc.arguments : '';
      const args = parseToolArguments(rawArguments);
      if (args === undefined) {
        onDiagnostic?.({
          stage: 'response',
          code: 'TOOL_ARGUMENTS_JSON_PARSE_FAILED',
          message: 'Failed to parse tool call arguments JSON',
          details: {
            toolId: tc.id,
            toolName: tc.name,
          },
        });
      }
      toolCalls.push({
        id: tc.id ?? '',
        name: tc.name ?? '',
        arguments: args ?? {},
        ...(args === undefined ? { rawArguments } : {}),
      });
    }
  } else if (Array.isArray(providerRaw?.content)) {
    // Anthropic format
    for (const block of providerRaw.content) {
      if (block.type === 'tool_use') {
        const rawArguments = JSON.stringify(block.input) ?? '';
        const args = parseToolArguments(rawArguments);
        toolCalls.push({
          id: block.id,
          name: block.name,
          arguments: args ?? {},
          ...(args === undefined ? { rawArguments } : {}),
        });
      }
    }
  }

  return {
    ok: true,
    value: {
      ...providerOutput,
      content: raw.content,
      finishReason:
        finishReason ??
        ((raw.toolCalls || choice) && toolCalls.length ? 'tool_calls' : 'stop'),
      ...(toolCalls.length ? { toolCalls } : {}),
      ...(usage ? { usage } : {}),
      ...(providerRaw ? { raw: providerRaw } : {}),
    },
  };
}

/**
 * parseStreamChunk
 *
 * Extracts content delta and other info from a stream chunk.
 */
function parseStreamChunk(
  raw:
    | {
        content: string;
        raw?: unknown;
      }
    | CoreAgentStreamChunk,
  onDiagnostic?: ParseDiagnosticSink,
): LlmStreamChunk {
  if ('type' in raw) {
    if (raw.type === 'text') {
      return { content: raw.delta };
    }
    if (raw.type === 'tool_calls') {
      return {
        content: '',
        toolCalls: raw.toolCalls,
      };
    }
    if (raw.type === 'usage') {
      return {
        content: '',
        usage: {
          ...(raw.cachedInputTokens !== undefined
            ? { cachedInputTokens: raw.cachedInputTokens }
            : {}),
          ...(raw.cacheCreationInputTokens !== undefined
            ? { cacheCreationInputTokens: raw.cacheCreationInputTokens }
            : {}),
          ...(raw.reasoningTokens !== undefined
            ? { reasoningTokens: raw.reasoningTokens }
            : {}),
          promptTokens: raw.promptTokens,
          completionTokens: raw.completionTokens,
          totalTokens: raw.promptTokens + raw.completionTokens,
        },
      };
    }
    return {
      content: '',
      finishReason: raw.finishReason,
      ...(raw.providerStop ? { providerStop: raw.providerStop } : {}),
      ...(raw.providerOutput ? { providerOutput: raw.providerOutput } : {}),
    };
  }

  const providerRaw = raw.raw as WireResponse | undefined;

  if (!providerRaw) {
    return { content: raw.content };
  }

  // OpenAI / DeepSeek usage-only chunk (stream_options: include_usage)
  const choice = providerRaw.choices?.[0];
  if (
    choice?.finish_reason &&
    normalizeFinishReason(choice.finish_reason) === 'error'
  ) {
    return {
      content: '',
      finishReason: 'error',
      providerStop: { reason: choice.finish_reason },
      ...(providerRaw.usage
        ? { usage: normalizeWireUsage(providerRaw.usage) }
        : {}),
    };
  }
  if (providerRaw.usage && !choice?.delta) {
    return {
      content: '',
      usage: normalizeWireUsage(providerRaw.usage),
    };
  }

  // OpenAI / DeepSeek format for chunks
  if (choice?.delta) {
    const delta = choice.delta;
    const toolCalls: LlmToolCallDelta[] = [];

    if (delta.tool_calls) {
      for (const tc of delta.tool_calls) {
        if (typeof tc.index !== 'number') {
          onDiagnostic?.({
            stage: 'stream',
            code: 'STREAM_TOOL_DELTA_MISSING_INDEX',
            message: 'Tool-call delta is missing numeric index',
          });
          continue;
        }
        toolCalls.push({
          index: tc.index,
          id: tc.id,
          name: tc.function?.name,
          arguments: tc.function?.arguments,
        });
      }
    }

    return {
      content: delta.content || '',
      ...(providerRaw.usage
        ? { usage: normalizeWireUsage(providerRaw.usage) }
        : {}),
      toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
      finishReason: choice.finish_reason
        ? normalizeFinishReason(choice.finish_reason)
        : undefined,
    };
  }

  return { content: raw.content };
}

// ---------------------------------------------------------------------------
// LlmAdapter
// ---------------------------------------------------------------------------

export interface LlmAdapterProviderInfo {
  model: string;
  getModels?(
    options?: Pick<CallOptions, 'apiKey' | 'signal'>,
  ): Promise<string[] | IModelInfo[]>;
  getEmbeddingModels?(
    options?: Pick<CallOptions, 'apiKey' | 'signal'>,
  ): Promise<string[] | IModelInfo[]>;
}

function normalizeModelEntry(entry: string | IModelInfo): IModelInfo {
  return typeof entry === 'string' ? { id: entry } : entry;
}

export class LlmAdapter implements ILlm, IModelProvider {
  constructor(
    private readonly agent: BaseAgentLlmBridge,
    private readonly provider?: LlmAdapterProviderInfo,
  ) {}

  getModel(): string {
    return this.provider?.model ?? 'unknown';
  }

  get model(): string {
    return this.getModel();
  }

  async getModels(
    options?: CallOptions & IModelFilter,
  ): Promise<Result<IModelInfo[], LlmError>> {
    if (!this.provider?.getModels) {
      return {
        ok: true,
        value: [{ id: this.provider?.model ?? 'unknown' }],
      };
    }
    try {
      const modelsPromise = this.provider.getModels({
        apiKey: options?.apiKey,
        signal: options?.signal,
      });
      const raw = options?.signal
        ? await withAbort(
            modelsPromise,
            options.signal,
            () => new LlmError('Aborted', 'ABORTED'),
          )
        : await modelsPromise;
      let models = raw.map(normalizeModelEntry);

      if (options?.excludeEmbedding && this.provider.getEmbeddingModels) {
        const embeddingModels = await this.provider.getEmbeddingModels({
          apiKey: options?.apiKey,
          signal: options?.signal,
        });
        const embeddingIds = new Set(
          embeddingModels.map((m) => (typeof m === 'string' ? m : m.id)),
        );
        models = models.filter((m) => !embeddingIds.has(m.id));
      }

      return { ok: true, value: models };
    } catch (err) {
      if (err instanceof LlmError) return { ok: false, error: err };
      return {
        ok: false,
        error: new LlmError(String(err), 'MODEL_LIST_FAILED'),
      };
    }
  }

  async getEmbeddingModels(
    options?: CallOptions,
  ): Promise<Result<IModelInfo[], LlmError>> {
    if (!this.provider?.getEmbeddingModels) {
      return { ok: true, value: [] };
    }
    try {
      const modelsPromise = this.provider.getEmbeddingModels({
        apiKey: options?.apiKey,
        signal: options?.signal,
      });
      const raw = options?.signal
        ? await withAbort(
            modelsPromise,
            options.signal,
            () => new LlmError('Aborted', 'ABORTED'),
          )
        : await modelsPromise;
      return { ok: true, value: raw.map(normalizeModelEntry) };
    } catch (err) {
      if (err instanceof LlmError) return { ok: false, error: err };
      return {
        ok: false,
        error: new LlmError(String(err), 'MODEL_LIST_FAILED'),
      };
    }
  }

  async chat(
    messages: Message[],
    tools?: LlmTool[],
    options?: CallOptions,
  ): Promise<Result<LlmResponse, LlmError>> {
    if (options?.signal?.aborted) {
      const error = new LlmError('Aborted', 'ABORTED');
      error.cause = options.signal.reason;
      return { ok: false, error };
    }
    try {
      const onDiagnostic: ParseDiagnosticSink | undefined =
        options?.sessionLogger
          ? (event) =>
              options.sessionLogger?.logStep(
                'llm_parse_diagnostic',
                event,
                'llm',
              )
          : undefined;
      const mcpTools =
        tools?.map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema,
        })) ?? [];

      const agentOptions = options
        ? {
            apiKey: options.apiKey,
            usage: options.usage,
            usageOp: options.usageOp,
            temperature: options.temperature,
            promptCaching: options.promptCaching,
            maxTokens: options.maxTokens,
            ...(options.reasoningEffort !== undefined
              ? { reasoningEffort: options.reasoningEffort }
              : {}),
            topP: options.topP,
            stop: options.stop,
            // The deadline goes down to the transport. Racing the promise
            // instead — which is all `withAbort` below can do — reports
            // promptly and leaves the HTTP request running, holding a socket
            // and a response nobody will read.
            signal: options.signal,
            // model intentionally NOT forwarded — the adapter's configured model
            // takes precedence. Client-facing model names (e.g. "smart-agent")
            // must not override the actual LLM provider model.
          }
        : undefined;

      const raw = await withAbort(
        this.agent.callWithTools(messages, mcpTools, agentOptions),
        options?.signal,
        () => new LlmError('Aborted', 'ABORTED'),
      );

      return parseProviderResponse(raw, onDiagnostic);
    } catch (err) {
      if (err instanceof LlmError) return { ok: false, error: err };
      return { ok: false, error: asLlmError(err) };
    }
  }

  async *streamChat(
    messages: Message[],
    tools?: LlmTool[],
    options?: CallOptions,
  ): AsyncIterable<Result<LlmStreamChunk, LlmError>> {
    if (options?.signal?.aborted) {
      const error = new LlmError('Aborted', 'ABORTED');
      error.cause = options.signal.reason;
      yield { ok: false, error };
      return;
    }
    try {
      const onDiagnostic: ParseDiagnosticSink | undefined =
        options?.sessionLogger
          ? (event) =>
              options.sessionLogger?.logStep(
                'llm_parse_diagnostic',
                event,
                'llm',
              )
          : undefined;
      const mcpTools =
        tools?.map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema,
        })) ?? [];

      const agentOptions = options
        ? {
            apiKey: options.apiKey,
            usage: options.usage,
            usageOp: options.usageOp,
            temperature: options.temperature,
            promptCaching: options.promptCaching,
            maxTokens: options.maxTokens,
            ...(options.reasoningEffort !== undefined
              ? { reasoningEffort: options.reasoningEffort }
              : {}),
            topP: options.topP,
            stop: options.stop,
            // The deadline goes down to the transport. Racing the promise
            // instead — which is all `withAbort` below can do — reports
            // promptly and leaves the HTTP request running, holding a socket
            // and a response nobody will read.
            signal: options.signal,
            // model intentionally NOT forwarded — the adapter's configured model
            // takes precedence. Client-facing model names (e.g. "smart-agent")
            // must not override the actual LLM provider model.
          }
        : undefined;

      const stream = this.agent.streamWithTools(
        messages,
        mcpTools,
        agentOptions,
      ) as AsyncIterable<
        | {
            content: string;
            raw?: unknown;
          }
        | CoreAgentStreamChunk
      >;

      for await (const chunk of stream) {
        if (options?.signal?.aborted) {
          throw new LlmError('Aborted', 'ABORTED');
        }
        yield { ok: true, value: parseStreamChunk(chunk, onDiagnostic) };
      }
    } catch (err) {
      if (err instanceof LlmError) yield { ok: false, error: err };
      else yield { ok: false, error: asLlmError(err) };
    }
  }

  async healthCheck(options?: CallOptions): Promise<Result<boolean, LlmError>> {
    if (!this.provider?.getModels) {
      return { ok: true, value: true };
    }
    try {
      const modelsPromise = this.provider.getModels({
        apiKey: options?.apiKey,
        signal: options?.signal,
      });
      const models = options?.signal
        ? await withAbort(
            modelsPromise,
            options.signal,
            () => new LlmError('Aborted', 'ABORTED'),
          )
        : await modelsPromise;
      // A reachable provider is healthy. The configured model may be a valid
      // alias or deployment name that the /models listing does not enumerate
      // (e.g. deepseek "deepseek-chat" vs listed "deepseek-v4-*"), so do NOT
      // gate health on the model literally appearing in the list — that
      // false-negatives a working LLM. Whether the model is listed is kept only
      // as a debug signal.
      const model = this.provider.model;
      const listed = models.some((m) =>
        typeof m === 'string'
          ? m === model || m.includes(model)
          : m.id === model || m.id.includes(model),
      );
      if (!listed) {
        options?.sessionLogger?.logStep(
          'llm_health_model_not_listed',
          {
            model,
            listedCount: models.length,
          },
          'llm',
        );
      }
      return { ok: true, value: true };
    } catch (err) {
      if (err instanceof LlmError) return { ok: false, error: err };
      return {
        ok: false,
        error: new LlmError(String(err), 'HEALTH_CHECK_FAILED'),
      };
    }
  }
}

/**
 * Wrap a thrown provider error as an `LlmError` without losing what it knew.
 *
 * `String(err)` keeps the message and throws away everything structured — the
 * HTTP status and rate-limit metadata. The retry decorator uses them to
 * classify the failure and honor the server's retry delay.
 */
function asLlmError(err: unknown): LlmError {
  const wrapped = new LlmError(String(err));
  if (typeof err === 'object' && err !== null) wrapped.cause = err;
  return wrapped;
}
