import type {
  CallOptions,
  ILlm,
  LlmError,
  LlmResponse,
  LlmStreamChunk,
  LlmTool,
  LlmUsage,
  Message,
  Result,
} from '@mcp-abap-adt/llm-agent';
import { addCacheTokenUsage, startOperation } from '@mcp-abap-adt/llm-agent';

/**
 * An ILlm decorator that reports token usage after every `chat` or `streamChat`
 * call via an injected `logUsage` callback. This is the authoritative path for
 * per-role usage logging in the Stepper runtime — it ensures every role's LLM
 * call is captured in the request-scoped byComponent breakdown regardless of
 * whether the role is the executor, planner, reviewer, or finalizer.
 *
 * Usage:
 *   const logged = new LoggingLlm(innerLlm, (u, d) =>
 *     requestLogger.logLlmCall({ component: 'planner', model, ...u, durationMs: d })
 *   );
 *
 * For `streamChat`, usage is accumulated from stream chunks and logged once the
 * stream ends.
 */
export class LoggingLlm implements ILlm {
  constructor(
    private readonly inner: ILlm,
    /** Called once per LLM invocation with the accumulated usage and duration. */
    private readonly logUsage: (usage: LlmUsage, durationMs: number) => void,
  ) {}

  get model(): string | undefined {
    return this.inner.model;
  }

  async chat(
    messages: Message[],
    tools?: LlmTool[],
    options?: CallOptions,
  ): Promise<Result<LlmResponse, LlmError>> {
    const start = Date.now();
    const result = await this.inner.chat(messages, tools, {
      ...options,
      usageOp: { ...startOperation(options) },
    });
    const durationMs = Date.now() - start;
    const usage = result.ok ? result.value.usage : result.error.usage;
    if (usage) this.logUsage(usage, durationMs);
    return result;
  }

  async *streamChat(
    messages: Message[],
    tools?: LlmTool[],
    options?: CallOptions,
  ): AsyncIterable<Result<LlmStreamChunk, LlmError>> {
    const start = Date.now();
    let cache: ReturnType<typeof addCacheTokenUsage> = {};
    let accPrompt = 0;
    let accCompletion = 0;
    let accTotal = 0;
    let hasUsage = false;

    for await (const chunk of this.inner.streamChat(messages, tools, {
      ...options,
      usageOp: { ...startOperation(options) },
    })) {
      if (chunk.ok && chunk.value.usage) {
        cache = addCacheTokenUsage(cache, chunk.value.usage);
        accPrompt += chunk.value.usage.promptTokens;
        accCompletion += chunk.value.usage.completionTokens;
        accTotal += chunk.value.usage.totalTokens;
        hasUsage = true;
      }
      yield chunk;
    }

    if (hasUsage) {
      this.logUsage(
        {
          ...cache,
          promptTokens: accPrompt,
          completionTokens: accCompletion,
          totalTokens: accTotal,
        },
        Date.now() - start,
      );
    }
  }

  healthCheck?(options?: CallOptions): Promise<Result<boolean, LlmError>> {
    // Optional passthrough: this method exists on the decorator only to forward
    // to the inner LLM's optional healthCheck. `?.` is not usable (the return
    // type is non-optional), so assert — the decorator's method is only invoked
    // when the inner implements it.
    // biome-ignore lint/style/noNonNullAssertion: decorator passthrough to inner's optional method
    return this.inner.healthCheck!(options);
  }

  getModels?(
    options?: CallOptions,
  ): Promise<Result<import('@mcp-abap-adt/llm-agent').IModelInfo[], LlmError>> {
    // biome-ignore lint/style/noNonNullAssertion: decorator passthrough to inner's optional method
    return this.inner.getModels!(options);
  }
}
