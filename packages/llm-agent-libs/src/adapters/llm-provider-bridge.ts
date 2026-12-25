/**
 * LlmProviderBridge — wraps a legacy LLMProvider as BaseAgentLlmBridge.
 *
 * This adapter bridges the old LLMProvider interface (returns LLMResponse directly)
 * to the BaseAgentLlmBridge interface expected by LlmAdapter (returns Result<LlmResponse>).
 *
 * It handles OpenAI-style tool format conversion (MCP tools → { type: 'function', function: {...} }).
 */

import type {
  AgentCallOptions,
  AgentStreamChunk,
  BaseAgentLlmBridge,
  LLMProvider,
  Message,
  ProviderOutput,
  ProviderStop,
} from '@mcp-abap-adt/llm-agent';

import { parseToolArguments } from '../pipeline/handlers/tool-response-round.js';
import { normalizeFinishReason } from './normalize-finish-reason.js';

/**
 * Convert MCP-style tools to OpenAI function-call format.
 * This is the same conversion that OpenAIAgent/DeepSeekAgent used to do.
 */
function convertToolsToFunctions(
  tools: unknown[],
): Array<Record<string, unknown>> {
  return tools.map((rawTool) => {
    const tool = rawTool as {
      name?: string;
      description?: string;
      inputSchema?: Record<string, unknown>;
    };
    return {
      type: 'function',
      function: {
        name: tool.name ?? '',
        description: tool.description || '',
        parameters: tool.inputSchema || {
          type: 'object',
          properties: {},
        },
      },
    };
  });
}

/**
 * Wraps a LLMProvider as a BaseAgentLlmBridge, enabling LlmAdapter to use it.
 *
 * Usage:
 *   const provider = new OpenAIProvider({ ... });
 *   const bridge = new LlmProviderBridge(provider);
 *   const llm = new LlmAdapter(bridge, { model: provider.model });
 */
export class LlmProviderBridge implements BaseAgentLlmBridge {
  constructor(private readonly provider: LLMProvider) {}

  async callWithTools(
    messages: Message[],
    tools: unknown[],
    options?: AgentCallOptions,
  ): ReturnType<BaseAgentLlmBridge['callWithTools']> {
    const functions = convertToolsToFunctions(tools);
    return this.provider.chat(
      messages,
      functions.length > 0 ? functions : undefined,
      options,
    );
  }

  async *streamWithTools(
    messages: Message[],
    tools: unknown[],
    options?: AgentCallOptions,
  ): AsyncGenerator<
    { content: string; raw?: unknown } | AgentStreamChunk,
    void,
    unknown
  > {
    const functions = convertToolsToFunctions(tools);

    const toolCallMap = new Map<
      number,
      { id: string; name: string; arguments: string }
    >();
    let finishReason: 'stop' | 'tool_calls' | 'length' | 'error' = 'stop';
    let providerOutput: ProviderOutput | undefined;
    let providerStop: ProviderStop | undefined;

    for await (const chunk of this.provider.streamChat(
      messages,
      functions.length > 0 ? functions : undefined,
      options,
    )) {
      // Yield text deltas
      if (chunk.content) {
        yield { type: 'text', delta: chunk.content } as AgentStreamChunk;
      }

      // Yield normalized usage from the chunk (provider populates this).
      if (chunk.usage) {
        yield {
          type: 'usage',
          ...chunk.usage,
          promptTokens: chunk.usage.promptTokens ?? 0,
          completionTokens: chunk.usage.completionTokens ?? 0,
        } as AgentStreamChunk;
      }

      // Accumulate tool-call deltas from the provider-normalized field.
      // Each provider (OpenAI/DeepSeek, Anthropic, SAP AI SDK) populates
      // chunk.toolCalls with a uniform LlmToolCallDelta shape, so the bridge
      // no longer needs to reach into provider-specific raw payloads.
      if (chunk.toolCalls) {
        for (const tc of chunk.toolCalls) {
          const index = tc.index;
          if (!toolCallMap.has(index)) {
            toolCallMap.set(index, {
              id: tc.id ?? '',
              name: tc.name ?? '',
              arguments: '',
            });
          }
          const accumulated = toolCallMap.get(index);
          if (accumulated) {
            if (tc.id && !accumulated.id) accumulated.id = tc.id;
            if (tc.name && !accumulated.name) accumulated.name = tc.name;
            if (tc.arguments) accumulated.arguments += tc.arguments;
          }
        }
      }

      // Track finish reason
      if (chunk.finishReason && finishReason !== 'error') {
        finishReason = normalizeFinishReason(chunk.finishReason);
        if (finishReason === 'error') {
          providerStop = chunk.providerStop ?? { reason: chunk.finishReason };
        }
      }
      providerOutput = chunk.providerOutput ?? providerOutput;
    }

    // Emit accumulated tool calls
    if (finishReason !== 'error' && toolCallMap.size > 0) {
      const toolCalls = [...toolCallMap.entries()]
        .sort(([a], [b]) => a - b)
        .map(([, tc]) => {
          const args = parseToolArguments(tc.arguments);
          return {
            id: tc.id,
            name: tc.name,
            arguments: args ?? {},
            ...(args === undefined ? { rawArguments: tc.arguments } : {}),
          };
        });
      yield { type: 'tool_calls', toolCalls } as AgentStreamChunk;
    }

    yield {
      type: 'done',
      finishReason,
      ...(providerStop ? { providerStop } : {}),
      ...(providerOutput ? { providerOutput } : {}),
    };
  }
}
