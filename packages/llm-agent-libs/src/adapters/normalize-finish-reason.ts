import {
  LlmError,
  type LlmFinishReason,
  type LlmUsage,
  type ProviderStop,
} from '@mcp-abap-adt/llm-agent';

export function responseFinishError(
  stop: ProviderStop = { reason: 'error' },
  usage?: LlmUsage,
): LlmError {
  const category = stop.refusalCategory ? ` (${stop.refusalCategory})` : '';
  const error = new LlmError(
    `Model stopped with ${stop.reason}${category}. Response discarded.`,
    'LLM_RESPONSE_ERROR',
  );
  error.providerStop = stop;
  if (usage) error.usage = usage;
  return error;
}

export function normalizeFinishReason(reason: string): LlmFinishReason {
  switch (reason) {
    case 'tool_use':
    case 'tool_calls':
    case 'function_call':
      return 'tool_calls';
    case 'max_tokens':
    case 'model_context_window_exceeded':
    case 'length':
      return 'length';
    case 'error':
    case 'refusal':
    case 'schema_enforcement_failed':
      return 'error';
    default:
      return 'stop';
  }
}
