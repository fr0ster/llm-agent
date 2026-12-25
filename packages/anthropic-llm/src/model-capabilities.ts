import { LlmError, type ReasoningEffort } from '@mcp-abap-adt/llm-agent';

type AnthropicEffort = Exclude<ReasoningEffort, 'none' | 'minimal'>;

interface ModelCapabilities {
  thinking: 'adaptive-always' | 'adaptive-optional' | 'budget' | 'none';
  efforts: readonly AnthropicEffort[];
  sampling: boolean;
}

const always: ModelCapabilities = {
  thinking: 'adaptive-always',
  efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
  sampling: false,
};
const optional: ModelCapabilities = {
  ...always,
  thinking: 'adaptive-optional',
};
const adaptive46: ModelCapabilities = {
  ...optional,
  efforts: ['low', 'medium', 'high', 'max'],
  sampling: true,
};
const budget: ModelCapabilities = {
  thinking: 'budget',
  efforts: [],
  sampling: true,
};
const legacy: ModelCapabilities = { ...budget, thinking: 'none' };

// https://platform.claude.com/docs/en/build-with-claude/thinking/reference/configuration
// https://platform.claude.com/docs/en/build-with-claude/effort
const families = new Map<string, ModelCapabilities>([
  ['claude-opus-5-6', always],
  ['claude-sonnet-5-6', always],
  ['claude-opus-5-5', always],
  ['claude-sonnet-5-5', always],
  ['claude-haiku-5-5', optional],
  ['claude-fable-5-2', always],
  ['claude-fable-5-1', always],
  ['claude-fable-5', always],
  ['claude-mythos-5-2', always],
  ['claude-mythos-5-1', always],
  ['claude-mythos-5', always],
  [
    'claude-mythos-preview',
    { ...adaptive46, thinking: 'adaptive-always', sampling: false },
  ],
  ['claude-opus-5', optional],
  ['claude-sonnet-5', optional],
  ['claude-opus-4-8', optional],
  ['claude-opus-4-7', optional],
  ['claude-opus-4-6', adaptive46],
  ['claude-sonnet-4-6', adaptive46],
  ['claude-opus-4-5', { ...budget, efforts: ['low', 'medium', 'high'] }],
  ['claude-sonnet-4-5', budget],
  ['claude-haiku-4-5', budget],
  ['claude-opus-4-1', budget],
  ['claude-opus-4', budget],
  ['claude-sonnet-4', budget],
  ['claude-sonnet-3-7', budget],
  ['claude-sonnet-3-5', legacy],
  ['claude-haiku-3-5', legacy],
  ['claude-opus-3', legacy],
  ['claude-sonnet-3', legacy],
  ['claude-haiku-3', legacy],
]);

export function modelCapabilities(model: string) {
  // SAP puts the version first (claude-5.6-sonnet). Bedrock can append
  // a dated revision and an inference version such as -20250929-v1:0.
  const family = model
    .replace(/^(?:anthropic--|(?:[a-z]+\.)?anthropic\.)/, '')
    .replace(/(?:-v\d+)?:\d+$/, '')
    .replace(/-(?:\d{8}|latest|v\d+)$/, '')
    .replace(/(\d)\.(\d)/, '$1-$2')
    .replace(/^claude-(\d+(?:-\d+)?)-([a-z]+)$/, 'claude-$2-$1');
  return families.get(family);
}

export function resolveModelOptions(
  model: string,
  requested?: ReasoningEffort,
) {
  const capabilities = modelCapabilities(model);
  const effort = capabilities?.efforts.find((level) => level === requested);
  if (capabilities && requested !== undefined && effort === undefined) {
    const allowed =
      capabilities.efforts.join(', ') || 'no values (omit reasoningEffort)';
    throw new LlmError(
      `Invalid reasoningEffort "${requested}" for ${model}. Allowed values: ${allowed}.`,
      'INVALID_REASONING_EFFORT',
    );
  }
  const adaptive =
    effort !== undefined && capabilities?.thinking === 'adaptive-optional';
  // On 4.6, enabling adaptive thinking also restricts sampling.
  const sampling = capabilities?.sampling !== false && !adaptive;
  return { effort, adaptive, sampling };
}
