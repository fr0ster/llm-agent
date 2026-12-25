import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  type LLMCallOptions,
  LlmError,
  staticApiKey,
} from '@mcp-abap-adt/llm-agent';
import { AnthropicProvider } from '../anthropic-provider.js';
import {
  AnthropicStreamMapper,
  chatResponse,
  requestBody,
} from '../messages-wire.js';

const sampling = { temperature: 0.2, topP: 0.8 };
function body(
  model: string,
  reasoningEffort?: LLMCallOptions['reasoningEffort'],
) {
  return requestBody(
    [],
    undefined,
    undefined,
    {
      model,
      maxTokens: 200,
      ...sampling,
      reasoningEffort,
      promptCaching: false,
    },
    'anthropic',
  );
}

for (const model of [
  'claude-opus-5-6',
  'claude-sonnet-5-6',
  'claude-opus-5-5',
  'claude-sonnet-5-5',
  'claude-fable-5-1',
  'claude-fable-5-2',
  'anthropic.claude-sonnet-5-6-v1:0',
  'global.anthropic.claude-opus-5-6',
  'anthropic--claude-5.6-sonnet',
]) {
  test(`${model} leaves adaptive thinking and unset effort to the service`, () => {
    const base = { messages: [], max_tokens: 200 };
    assert.deepEqual(body(model), base);
    for (const effort of ['low', 'medium', 'high', 'xhigh', 'max'] as const) {
      assert.deepEqual(body(model, effort), {
        ...base,
        output_config: { effort },
      });
    }
  });
}

test('only enables optional adaptive thinking when effort is supplied', () => {
  assert.deepEqual(body('claude-opus-4-7'), { messages: [], max_tokens: 200 });
  assert.deepEqual(body('anthropic--claude-4.6-sonnet', 'max'), {
    messages: [],
    max_tokens: 200,
    thinking: { type: 'adaptive' },
    output_config: { effort: 'max' },
  });
  assert.throws(
    () => body('claude-sonnet-4-6', 'xhigh'),
    /Allowed values: low, medium, high, max\./,
  );
});

test('keeps sampling on older models and leaves unrecognized models unchanged', () => {
  const expected = {
    messages: [],
    max_tokens: 200,
    temperature: 0.2,
    top_p: 0.8,
  };
  assert.deepEqual(body('claude-3-5-sonnet-20241022'), expected);
  assert.deepEqual(body('claude-sonnet-4-6'), expected);
  assert.deepEqual(body('claude-opus-5-60', 'minimal'), expected);
  assert.deepEqual(body('custom-claude-opus-5-6', 'max'), expected);
  assert.deepEqual(body('claude-opus-4-5-20251101', 'high'), {
    ...expected,
    output_config: { effort: 'high' },
  });
  assert.throws(() => body('claude-haiku-4-5', 'low'), /omit reasoningEffort/);
});

test('direct requests use the effective model and per-call effort before the configured effort', async (t) => {
  const provider = new AnthropicProvider({
    model: 'claude-opus-5-6',
    credential: staticApiKey('test'),
    maxTokens: 200,
    reasoningEffort: 'high',
    temperature: 0.1,
    promptCaching: false,
  });
  const post = t.mock.method(
    provider.client,
    'post',
    async (_path: string, _body: object) => ({ data: { content: [] } }),
  );
  const tools = [{ name: 'lookup' }];
  await provider.chat([], tools, { topP: 0.9 });
  await provider.chat([], tools, {
    model: 'claude-sonnet-4-6',
    reasoningEffort: 'low',
  });
  const base = {
    messages: [],
    max_tokens: 200,
    tools: [
      { name: 'lookup', input_schema: { type: 'object', properties: {} } },
    ],
  };
  assert.deepEqual(
    post.mock.calls.map((call) => call.arguments[1]),
    [
      { ...base, model: 'claude-opus-5-6', output_config: { effort: 'high' } },
      {
        ...base,
        model: 'claude-sonnet-4-6',
        thinking: { type: 'adaptive' },
        output_config: { effort: 'low' },
      },
    ],
  );
});

test('direct Sonnet 5.6 stream applies the call override and reports thinking on the final delta', async (t) => {
  const provider = new AnthropicProvider({
    model: 'claude-sonnet-5-6',
    credential: staticApiKey('test'),
    maxTokens: 200,
    reasoningEffort: 'medium',
    temperature: 0.1,
  });
  t.mock.method(
    globalThis,
    'fetch',
    async (_url: string, init: RequestInit) => {
      assert.deepEqual(JSON.parse(String(init.body)), {
        model: 'claude-sonnet-5-6',
        messages: [],
        max_tokens: 200,
        output_config: { effort: 'max' },
        cache_control: { type: 'ephemeral' },
        stream: true,
      });
      return new Response(
        'event: message_start\ndata: {"message":{"usage":{"input_tokens":2,"output_tokens":1}}}\n\n' +
          'event: message_delta\ndata: {"delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":8,"output_tokens_details":{"thinking_tokens":6}}}\n\n',
      );
    },
  );
  const chunks = [];
  for await (const chunk of provider.streamChat([], undefined, {
    reasoningEffort: 'max',
    topP: 0.8,
  }))
    chunks.push(chunk);
  assert.deepEqual(
    chunks.map((chunk) => chunk.usage),
    [
      { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
      {
        promptTokens: 0,
        completionTokens: 7,
        totalTokens: 7,
        reasoningTokens: 6,
      },
    ],
  );
  assert.equal(chunks.at(-1)?.finishReason, 'stop');
});

test('invalid configured and per-call effort fail before model discovery or inference', async (t) => {
  const provider = new AnthropicProvider({
    model: 'claude-sonnet-5-6',
    credential: staticApiKey('test'),
    reasoningEffort: 'none',
  });
  const get = t.mock.method(provider.client, 'get', async () =>
    assert.fail('unexpected lookup'),
  );
  const post = t.mock.method(provider.client, 'post', async () =>
    assert.fail('unexpected inference'),
  );
  for (const options of [
    undefined,
    { maxTokens: 200, reasoningEffort: 'minimal' as const },
  ]) {
    await assert.rejects(provider.chat([], undefined, options), (error) => {
      assert.ok(error instanceof LlmError);
      assert.equal(error.code, 'INVALID_REASONING_EFFORT');
      assert.match(
        error.message,
        /claude-sonnet-5-6.*low, medium, high, xhigh, max/,
      );
      assert.ok(error.message.includes(options?.reasoningEffort ?? 'none'));
      return true;
    });
  }
  assert.equal(get.mock.callCount() + post.mock.callCount(), 0);
});

for (const stop_reason of ['refusal', 'schema_enforcement_failed']) {
  test(`${stop_reason} rejects output and tool calls and preserves usage`, () => {
    const stop = { stop_reason, stop_details: { category: 'safety' } };
    const expectedStop =
      stop_reason === 'refusal'
        ? { reason: stop_reason, refusalCategory: 'safety' }
        : { reason: stop_reason };
    const usage = {
      input_tokens: 3,
      output_tokens: 9,
      output_tokens_details: { thinking_tokens: 5 },
    };
    const result = chatResponse({
      ...stop,
      usage,
      content: [
        { type: 'text', text: 'invalid' },
        { type: 'tool_use', id: 'tool', name: 'lookup', input: {} },
      ],
    });
    assert.equal(result.finishReason, 'error');
    assert.deepEqual(result.providerStop, expectedStop);
    assert.equal(result.content, '');
    assert.equal(result.toolCalls, undefined);
    assert.deepEqual(result.usage, {
      promptTokens: 3,
      completionTokens: 9,
      totalTokens: 12,
      reasoningTokens: 5,
    });
    const mapper = new AnthropicStreamMapper();
    mapper.map({
      type: 'message_start',
      message: { usage: { input_tokens: 3, output_tokens: 1 } },
    });
    const delta = { type: 'message_delta', delta: stop, usage };
    const chunk = mapper.map(delta);
    assert.equal(chunk?.finishReason, 'error');
    assert.deepEqual(chunk?.providerStop, expectedStop);
    assert.deepEqual(chunk?.usage, {
      promptTokens: 0,
      completionTokens: 8,
      totalTokens: 8,
      reasoningTokens: 5,
    });
    assert.equal(mapper.map(delta)?.usage, undefined);
  });
}

test('reports late thinking details even if output tokens were already counted', () => {
  const mapper = new AnthropicStreamMapper();
  mapper.map({
    type: 'message_start',
    message: { usage: { output_tokens: 9 } },
  });
  const delta = mapper.map({
    type: 'message_delta',
    usage: { output_tokens: 9, output_tokens_details: { thinking_tokens: 4 } },
  });
  assert.deepEqual(delta?.usage, {
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    reasoningTokens: 4,
  });
});
