/**
 * Shared setup-phase helpers for the two tool-loop implementations
 * (SmartAgent._runStreamingToolLoop and ToolLoopHandler.execute).
 *
 * These helpers are INTERNAL to llm-agent-libs and are NOT exported from
 * the package barrel (src/index.ts).
 */
import type {
  CallOptions,
  IMcpClient,
  IMcpFailureClassifier,
  IToolCache,
  LlmStreamChunk,
  LlmTool,
  McpToolResult,
  Message,
  Result,
  TimingEntry,
} from '@mcp-abap-adt/llm-agent';
import {
  contextExceededError,
  type LlmError,
  markExternalTraceUnavailable,
  OrchestratorError,
  recordToolInvocation,
  scopedUsage,
  type ToolTrust,
  toModelToolMessages,
} from '@mcp-abap-adt/llm-agent';
import { responseFinishError } from '../../adapters/normalize-finish-reason.js';
import type { StreamAttemptUsage } from '../../logger/stream-attempt-usage.js';
import type { IMetrics } from '../../metrics/types.js';
import {
  type CallerResolution,
  callerResolutionKey,
} from '../../policy/caller-identity.js';
import {
  findPendingAssistant,
  type PendingSourceMessages,
  type PendingToolResultsRegistry,
} from '../../policy/pending-tool-results-registry.js';
import {
  isToolContextUnavailableError,
  type ToolAvailabilityRegistry,
} from '../../policy/tool-availability-registry.js';
import type { ISpan, ITracer } from '../../tracer/types.js';
import type { IOutputValidator } from '../../validator/types.js';
import { classifyToolResult } from './escalate-if-unavailable.js';

export type ParsedToolCall = {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
};

/** A terminal error can arrive after buffered tool deltas, even on HTTP 200. */
export function checkToolLoopResult(
  result: Result<LlmStreamChunk, LlmError>,
  attempt: StreamAttemptUsage,
  model?: string,
): Result<LlmStreamChunk, LlmError> {
  if (!result.ok || result.value.finishReason !== 'error') return result;
  attempt.add(result.value.usage, model, result.value.usageCalls);
  return {
    ok: false,
    error: responseFinishError(
      result.value.providerStop,
      attempt.resolve(model).usage,
    ),
  };
}

/** Shared boundary: honor this run's finish before every LLM call. */
export function readTaskFinish(
  options: CallOptions | undefined,
  _iteration: number,
) {
  return options?.dialogueTask?.readFinish();
}

/** Evaluate the complete round before dispatch, including calls outside the batch. */
export function guardToolRound(
  calls: ParsedToolCall[],
  options?: CallOptions,
): ReadonlyMap<number, string> | undefined {
  try {
    return options?.toolRoundGuard?.(calls);
  } catch (error) {
    const terminal = contextExceededError(error);
    if (terminal) throw terminal;
    const message = error instanceof Error ? error.message : String(error);
    return new Map(calls.map((_, index) => [index, message]));
  }
}

export interface IClassifiedToolCalls {
  internalCalls: ParsedToolCall[];
  validExternalCalls: ParsedToolCall[];
  blockedCalls: ParsedToolCall[];
  hallucinations: ParsedToolCall[];
}

/** Partition tool calls into internal / valid-external / blocked / hallucinated. */
export function classifyToolCalls(
  toolCalls: ParsedToolCall[],
  toolClientMap: Map<string, IMcpClient>,
  externalToolNames: Set<string>,
  toolAvailabilityRegistry: ToolAvailabilityRegistry,
  identity: CallerResolution,
  localBlocks: ReadonlySet<string> = new Set(),
): IClassifiedToolCalls {
  const blockedToolNames =
    identity.kind === 'caller'
      ? toolAvailabilityRegistry.getBlockedToolNames(
          callerResolutionKey(identity),
        )
      : new Set<string>();
  for (const name of localBlocks) blockedToolNames.add(name);
  const internalCalls = toolCalls.filter(
    (tc) => !blockedToolNames.has(tc.name) && toolClientMap.has(tc.name),
  );
  const validExternalCalls = toolCalls.filter(
    (tc) =>
      !blockedToolNames.has(tc.name) &&
      !toolClientMap.has(tc.name) &&
      externalToolNames.has(tc.name),
  );
  const blockedCalls = toolCalls.filter((tc) => blockedToolNames.has(tc.name));
  const hallucinations = toolCalls.filter(
    (tc) =>
      !blockedToolNames.has(tc.name) &&
      !toolClientMap.has(tc.name) &&
      !externalToolNames.has(tc.name),
  );
  return { internalCalls, validExternalCalls, blockedCalls, hallucinations };
}

/** Append the client-tool priority instruction to the system message when
 *  external tools are present. Returns messages unchanged otherwise. */
export function injectToolPriority(
  messages: Message[],
  externalTools: LlmTool[],
): Message[] {
  if (externalTools.length > 0) {
    const systemIdx = messages.findIndex((m) => m.role === 'system');
    if (systemIdx >= 0) {
      const sys = messages[systemIdx];
      const next = [...messages];
      next[systemIdx] = {
        ...sys,
        content: `${sys.content}\n\nIMPORTANT: You have internal tools and client-provided tools (marked [client-provided] in their description). Always prefer internal tools when they can accomplish the task. Use client-provided tools only when no internal tool can do the job.`,
      };
      return next;
    }
  }
  return messages;
}

/** Filter out session-blocked tools; log the blocked set when non-empty.
 *  Returns the allowed subset. */
export function filterAvailableTools(
  registry: ToolAvailabilityRegistry,
  identity: CallerResolution,
  currentTools: LlmTool[],
  iteration: number,
  options: CallOptions | undefined,
  localBlocks: ReadonlySet<string> = new Set(),
): LlmTool[] {
  const filtered =
    identity.kind === 'caller'
      ? registry.filterTools(callerResolutionKey(identity), currentTools)
      : { allowed: currentTools, blocked: [] };
  if (filtered.blocked.length > 0) {
    options?.sessionLogger?.logStep('active_tools_filtered_in_iteration', {
      iteration: iteration + 1,
      blocked: filtered.blocked,
    });
  }
  return filtered.allowed.filter((tool) => !localBlocks.has(tool.name));
}

/**
 * Restore the complete suspended round in assembled context. Keep the round
 * intact even when an explicit history window excluded part or all of it.
 */
export async function injectPendingResults(
  messages: Message[],
  pendingToolResults: PendingToolResultsRegistry,
  identity: CallerResolution,
  options: CallOptions | undefined,
  externalResults?: ReadonlyMap<string, string>,
  sourceInput?: string | Message[],
): Promise<Message[]> {
  if (identity.kind !== 'caller') return messages;
  const { caller } = identity;
  const pending = await pendingToolResults.consume(caller);
  if (!pending) return messages;
  if (pending.externalCalls.length > 0)
    markExternalTraceUnavailable(options?.onToolTrace);

  const input: Message[] =
    typeof sourceInput === 'string'
      ? [{ role: 'user', content: sourceInput }]
      : (sourceInput ?? messages);
  const preceding = pending.precedingMessages ?? [];
  const assistantIndex = findPendingAssistant(input, pending.externalCalls);
  const results = (pending.assistantMessage.tool_calls ?? []).map(
    (call): Message => {
      const external = pending.externalCalls.find(
        (candidate) => candidate.toolCallId === call.id,
      );
      const local = pending.results.find(
        (result) => result.toolCallId === call.id,
      );
      return {
        role: 'tool',
        tool_call_id: call.id,
        content: external
          ? (input.find(
              (message, index) =>
                index > assistantIndex &&
                message.role === 'tool' &&
                message.tool_call_id === external.returnedId,
            )?.content ??
            externalResults?.get(external.returnedId) ??
            'Error: external tool result was not provided.')
          : (local?.text ?? 'Error: tool result was not provided.'),
      };
    },
  );
  pendingToolResults.complete(caller, pending, results);
  options?.sessionLogger?.logStep('pending_tool_results_injected', {
    exchangeId: pending.exchangeId,
    toolNames: pending.results.map((result) => result.toolName),
  });
  if (assistantIndex >= 0) {
    const ids = new Set([
      ...pending.externalCalls.map((call) => call.returnedId),
      ...(pending.assistantMessage.tool_calls ?? []).map((call) => call.id),
    ]);
    const assembledIndex = findPendingAssistant(
      messages,
      pending.externalCalls,
    );
    const isRoundResult = (message: Message): boolean =>
      message.role === 'tool' && ids.has(message.tool_call_id ?? '');
    const firstResult = messages.findIndex(isRoundResult);
    let inputEnd = assistantIndex + 1;
    while (input[inputEnd]?.role === 'tool') inputEnd++;
    const tailLength = input
      .slice(inputEnd)
      .filter((message) => message.role !== 'system').length;
    const firstHistory = messages.findIndex(
      (message) => message.role !== 'system',
    );
    const insertAt =
      assembledIndex >= 0
        ? assembledIndex
        : firstResult >= 0
          ? firstResult
          : Math.max(
              firstHistory < 0 ? messages.length : firstHistory,
              messages.length - tailLength,
            );
    let end = insertAt + (assembledIndex >= 0 ? 1 : 0);
    while (messages[end]?.role === 'tool' && isRoundResult(messages[end]))
      end++;
    const before = messages.slice(0, insertAt);
    const after = messages.slice(end);
    return [...before, pending.assistantMessage, ...results, ...after];
  }
  return [...preceding, pending.assistantMessage, ...results, ...input];
}

/** Retain logical history for a later delta, without recycling assembled RAG. */
export function pendingSourceMessages(
  source: string | Message[],
  prefix: readonly Message[],
  messages: readonly Message[],
): PendingSourceMessages {
  return {
    input:
      typeof source === 'string' ? [{ role: 'user', content: source }] : source,
    continuation: messages.slice(prefix.length),
  };
}

export type SyntheticToolGroup = { assistant: Message; results: Message[] };

/** Build an assistant(tool_calls=blocked) + per-blocked tool-error messages;
 *  log the interception. Returns a `{ assistant, results }` group — the
 *  caller appends `group.assistant, ...group.results` to its message list. */
export function buildBlockedToolMessages(
  content: string,
  blockedCalls: ParsedToolCall[],
  options?: CallOptions | undefined,
): SyntheticToolGroup {
  const assistant: Message = {
    role: 'assistant' as const,
    content: content || null,
    tool_calls: blockedCalls.map((tc) => ({
      id: tc.id,
      type: 'function' as const,
      function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
    })),
  };
  const results: Message[] = blockedCalls.map((blocked) => ({
    role: 'tool' as const,
    content: `Error: Tool "${blocked.name}" is temporarily unavailable in this session.`,
    tool_call_id: blocked.id,
  }));
  options?.sessionLogger?.logStep('blocked_tool_calls_intercepted', {
    toolNames: blockedCalls.map((tc) => tc.name),
  });
  return { assistant, results };
}

/** Build an assistant(tool_calls=hallucinations) + per-hallucination "not found"
 *  tool messages. Returns a `{ assistant, results }` group — the caller
 *  appends `group.assistant, ...group.results` to its message list. */
export function buildHallucinatedToolMessages(
  content: string,
  _toolCalls: ParsedToolCall[],
  hallucinations: ParsedToolCall[],
): SyntheticToolGroup {
  const assistant: Message = {
    role: 'assistant' as const,
    content: content || null,
    tool_calls: hallucinations.map((tc) => ({
      id: tc.id,
      type: 'function' as const,
      function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
    })),
  };
  const results: Message[] = hallucinations.map((h) => ({
    role: 'tool' as const,
    content: `Error: Tool "${h.name}" not found.`,
    tool_call_id: h.id,
  }));
  return { assistant, results };
}

export type ToolExecResult = {
  tc: ParsedToolCall;
  text: string;
  res: Result<McpToolResult, { message: string }> | null;
  duration: number;
  cached: boolean;
};

export type ToolResultMeta = { identityKey?: string; isError: boolean };

export type BatchOutcome = {
  escalated: boolean;
  currentTools: LlmTool[];
  toolCallCount: number;
  toolMessages: Message[];
  resultMeta: ToolResultMeta[];
};

export interface IExecuteToolBatchArgs {
  batch: ParsedToolCall[];
  roundCalls?: ParsedToolCall[];
  roundRejections?: ReadonlyMap<number, string>;
  toolClientMap: Map<string, IMcpClient>;
  toolCache: IToolCache;
  tracer: ITracer;
  metrics: IMetrics;
  parentSpan: ISpan; // toolLoopSpan (A) / parentSpan (B)
  toolAvailabilityRegistry: ToolAvailabilityRegistry;
  sessionId: string;
  callerResolution?: CallerResolution;
  localBlocks?: Set<string>;
  externalToolNames: Set<string>;
  currentTools: LlmTool[];
  toolCallCount: number;
  timingLog: TimingEntry[]; // pushed into (per-tool timing)
  maxToolCalls?: number;
  heartbeatMs: number | null;
  options: CallOptions | undefined;
  onBatchComplete?: (outcome: BatchOutcome) => Promise<void>;
  onToolExecuted?: (r: ToolExecResult) => void; // B: logToolCall; A: omitted
  mcpFailureClassifier?: IMcpFailureClassifier;
}

/** Execute a batch of internal tool calls concurrently, yielding heartbeat
 *  chunks while they run; on an MCP-availability escalation yield an error
 *  chunk and return `{ escalated: true }`; otherwise return the updated
 *  currentTools / toolCallCount / tool messages. */
export async function* executeToolBatchWithHeartbeat(
  args: IExecuteToolBatchArgs,
): AsyncGenerator<Result<LlmStreamChunk, OrchestratorError>, BatchOutcome> {
  const {
    batch,
    toolClientMap,
    toolCache,
    tracer,
    metrics,
    parentSpan,
    toolAvailabilityRegistry,
    externalToolNames,
    timingLog,
    heartbeatMs,
    options,
    onToolExecuted,
  } = args;
  let currentTools = args.currentTools;
  let toolCallCount = args.toolCallCount;

  const round = args.roundCalls ?? batch;
  const rejections = args.roundRejections ?? guardToolRound(round, options);
  const toolExecPromises = batch.map(async (tc): Promise<ToolExecResult> => {
    const rejection = rejections?.get(round.indexOf(tc));
    if (rejection !== undefined) {
      return {
        tc,
        text: rejection,
        res: {
          ok: true,
          value: {
            content: [{ type: 'text', text: rejection }],
            isError: true,
          },
        },
        duration: 0,
        cached: false,
      };
    }
    try {
      options?.onActivity?.(`tool ${tc.name}`);
    } catch {
      // Supervision is informational: an observer must never fail the work.
    }
    const toolStart = Date.now();
    options?.sessionLogger?.logStep(
      `mcp_call_${tc.name}`,
      {
        arguments: tc.arguments,
      },
      'mcp',
    );
    const client = toolClientMap.get(tc.name);
    if (!client)
      return {
        tc,
        text: `Error: Tool "${tc.name}" is unavailable.`,
        res: {
          ok: false,
          error: { message: `Tool "${tc.name}" is unavailable.` },
        },
        duration: 0,
        cached: false,
      };
    const toolSpan = tracer.startSpan('smart_agent.tool_call', {
      parent: parentSpan,
      attributes: { 'tool.name': tc.name },
    });
    const cacheable = client.cacheable !== false;
    const cachedValue = cacheable
      ? toolCache.get(tc.name, tc.arguments)
      : undefined;
    const wasCached = !!cachedValue;
    const res = cachedValue
      ? (() => {
          try {
            options?.usage?.with({ component: 'tool-loop' }).record({
              kind: 'tool.call',
              context: {},
              tool: tc.name,
              dispatched: false,
              embedded: false,
              outcome: cachedValue.isError ? 'error' : 'ok',
              transportOutcome: 'ok',
              toolOutcome: cachedValue.isError ? 'error' : 'ok',
              durationMs: Date.now() - toolStart,
            });
          } catch {
            /* Analytics must not affect cache hits. */
          }
          metrics.toolCacheHitCount.add();
          toolSpan.setAttribute('cache', 'hit');
          return { ok: true as const, value: cachedValue };
        })()
      : await (async () => {
          const r = await recordToolInvocation(
            options?.onToolTrace,
            tc.name,
            tc.arguments,
            () =>
              client.callTool(tc.name, tc.arguments, {
                ...options,
                usage: scopedUsage(options?.usage, { component: 'tool-loop' }),
              }),
            (result) => ({
              failed: !result.ok || !!result.value.isError,
              value: result.ok ? result.value : result.error,
              error: result.ok
                ? 'MCP tool returned isError'
                : result.error.message,
            }),
          );
          if (r.ok && cacheable) toolCache.set(tc.name, tc.arguments, r.value);
          return r;
        })();
    const text = !res.ok
      ? res.error.message
      : typeof res.value.content === 'string'
        ? res.value.content
        : JSON.stringify(res.value.content);
    toolSpan.setStatus(res.ok ? 'ok' : 'error', res.ok ? undefined : text);
    toolSpan.end();
    if (!res.ok) {
      const terminal = contextExceededError(res.error);
      if (terminal) throw terminal;
    }
    return {
      tc,
      text,
      res,
      duration: Date.now() - toolStart,
      cached: wasCached,
    };
  });

  const allDone = Promise.all(toolExecPromises);
  const pendingTools = new Set(batch.map((tc) => tc.name));
  const toolStartTime = Date.now();
  let results: ToolExecResult[] = [];
  let settled = false;

  for (const [i, p] of toolExecPromises.entries()) {
    // Bookkeeping branch only: a rejection is surfaced through `allDone`, so
    // swallow it here instead of leaving an unhandled rejection behind.
    p.then(
      () => pendingTools.delete(batch[i].name),
      () => undefined,
    );
  }

  if (heartbeatMs === null) {
    // #246: keep-alive disabled → no heartbeat timer, just await completion.
    // Prevents a 0/NaN interval from busy-looping the tick race.
    results = await allDone;
  } else {
    while (!settled) {
      // The tick timer must not outlive the race: clear it whether the batch
      // resolves, rejects, or the tick fires (a pending timer keeps the
      // process alive after every tool batch).
      let tickTimer: ReturnType<typeof setTimeout> | undefined;
      let winner: { tag: 'done'; results: ToolExecResult[] } | { tag: 'tick' };
      try {
        winner = await Promise.race([
          allDone.then((r) => ({ tag: 'done' as const, results: r })),
          new Promise<{ tag: 'tick' }>((resolve) => {
            tickTimer = setTimeout(() => resolve({ tag: 'tick' }), heartbeatMs);
          }),
        ]);
      } finally {
        clearTimeout(tickTimer);
      }
      if (winner.tag === 'done') {
        results = winner.results;
        settled = true;
      } else {
        for (const tool of pendingTools) {
          yield {
            ok: true,
            value: {
              content: '',
              heartbeat: { tool, elapsed: Date.now() - toolStartTime },
            },
          };
        }
      }
    }
  }

  for (const r of results) {
    timingLog.push({ phase: `tool_${r.tc.name}`, duration: r.duration });
  }

  const toolMessages: Message[] = [];
  const resultMeta: ToolResultMeta[] = [];
  let escalation: string | undefined;
  for (const r of results) {
    const { tc, text, res } = r;
    if (!res) continue;
    // FAIL LOUD on an MCP availability failure — yield an error chunk (→ the
    // caller returns ok:false) instead of feeding "MCP error" to the LLM.
    const tcClient = toolClientMap.get(tc.name);
    const healthCheck = tcClient?.healthCheck?.bind(tcClient);
    const probe = healthCheck
      ? () => healthCheck(options).then((hr) => (hr.ok ? hr.value : false))
      : undefined;
    const decision = await classifyToolResult(
      res,
      args.mcpFailureClassifier,
      probe,
    );
    if (decision.escalate) escalation ??= decision.escalate.message;
    if (
      !res.ok &&
      isToolContextUnavailableError(text) &&
      !externalToolNames.has(tc.name)
    ) {
      args.localBlocks?.add(tc.name);
      const identity = args.callerResolution ?? { kind: 'anonymous' };
      const entry =
        identity.kind === 'caller'
          ? toolAvailabilityRegistry.block(
              callerResolutionKey(identity),
              tc.name,
              text,
            )
          : undefined;
      currentTools = currentTools.filter((t) => t.name !== tc.name);
      options?.sessionLogger?.logStep(`tool_blacklisted_${tc.name}`, {
        reason: text,
        blockedUntil: entry?.blockedUntil,
      });
    }
    options?.sessionLogger?.logStep(
      `mcp_result_${tc.name}`,
      { result: text },
      'mcp',
    );
    toolCallCount++;
    metrics.toolCallCount.add();
    toolMessages.push({
      role: 'tool' as const,
      content: text,
      tool_call_id: tc.id,
    });
    resultMeta.push({
      isError: !res.ok || (res.ok && !!res.value.isError),
    });
    onToolExecuted?.(r);
  }
  const outcome: BatchOutcome = {
    escalated: escalation !== undefined,
    currentTools,
    toolCallCount,
    toolMessages,
    resultMeta,
  };
  // Commit the complete exchange before exposing a terminal error: a consumer
  // may close the generator as soon as it receives that error.
  await args.onBatchComplete?.(outcome);
  if (escalation !== undefined) {
    try {
      options?.onToolCallCount?.(toolCallCount, args.maxToolCalls);
    } catch {
      /* Observer only. */
    }
    yield {
      ok: false,
      error: new OrchestratorError(escalation, 'MCP_UNAVAILABLE'),
    };
  }
  return outcome;
}

export interface IReprompt {
  reprompt: boolean;
  messages: Message[];
}

/** Validate the no-tool-call output; on invalid, append the assistant reply +
 *  a correction user message and signal a reprompt. Otherwise pass through. */
export async function runOutputValidationReprompt(
  outputValidator: IOutputValidator,
  content: string,
  messages: Message[],
  currentTools: LlmTool[],
  options: CallOptions | undefined,
  toolTrust?: ToolTrust,
): Promise<IReprompt> {
  const valResult = await outputValidator.validate(
    content,
    { messages: toModelToolMessages(messages, toolTrust), tools: currentTools },
    options,
  );
  if (valResult.ok && !valResult.value.valid) {
    const correction =
      valResult.value.correctedContent ?? valResult.value.reason;
    return {
      reprompt: true,
      messages: [
        ...messages,
        { role: 'assistant' as const, content },
        {
          role: 'user' as const,
          content: `Your previous response was rejected by validation: ${correction}. Please try again.`,
        },
      ],
    };
  }
  return { reprompt: false, messages };
}
