import assert from 'node:assert/strict';
import { describe, it, test } from 'node:test';
import type {
  AgentStreamChunk,
  IModelInfo,
  LLMProvider,
  LLMResponse,
  Message,
  ProviderOutput,
} from '@mcp-abap-adt/llm-agent';
import { LlmError } from '@mcp-abap-adt/llm-agent';
import { SmartAgent } from '../../agent.js';
import { llmWithChatUsage } from '../../logger/llm-call-usage.js';
import {
  makeAssembler,
  makeDefaultDeps,
  makeMcpClient,
  testCallOptions,
} from '../../testing/index.js';
import { LlmAdapter } from '../llm-adapter.js';
import { LlmProviderBridge } from '../llm-provider-bridge.js';

class StubProvider implements LLMProvider {
  readonly model = 'stub';
  constructor(private readonly chunks: LLMResponse[]) {}
  async chat(): Promise<LLMResponse> {
    return { content: '' };
  }
  async *streamChat(_m: Message[]): AsyncIterable<LLMResponse> {
    for (const c of this.chunks) yield c;
  }
  async getModels(): Promise<IModelInfo[]> {
    return [];
  }
  async getEmbeddingModels(): Promise<IModelInfo[]> {
    return [];
  }
}

describe('LlmProviderBridge — streaming tool_calls aggregation (#119)', () => {
  it('aggregates provider-normalized toolCalls deltas across chunks', async () => {
    // Simulates SAP / Anthropic / OpenAI style: provider yields chunks with
    // a normalized `toolCalls` field. The bridge must accumulate by index
    // regardless of provider-specific raw shape.
    const provider = new StubProvider([
      {
        content: '',
        toolCalls: [
          { index: 0, id: 'call_abc', name: 'get_weather', arguments: '' },
        ],
      },
      {
        content: '',
        toolCalls: [{ index: 0, arguments: '{"city":' }],
      },
      {
        content: '',
        toolCalls: [{ index: 0, arguments: '"Kyiv"}' }],
      },
      { content: '', finishReason: 'tool_calls' },
    ]);
    const bridge = new LlmProviderBridge(provider);

    const out: AgentStreamChunk[] = [];
    for await (const c of bridge.streamWithTools(
      [{ role: 'user', content: 'hi' }],
      [],
    )) {
      out.push(c as AgentStreamChunk);
    }

    const toolCallsChunk = out.find((c) => c.type === 'tool_calls');
    assert.ok(toolCallsChunk, 'expected a tool_calls chunk');
    assert.equal(toolCallsChunk.type, 'tool_calls');
    if (toolCallsChunk.type === 'tool_calls') {
      assert.equal(toolCallsChunk.toolCalls.length, 1);
      assert.equal(toolCallsChunk.toolCalls[0].id, 'call_abc');
      assert.equal(toolCallsChunk.toolCalls[0].name, 'get_weather');
      assert.deepEqual(toolCallsChunk.toolCalls[0].arguments, { city: 'Kyiv' });
    }

    const done = out.find((c) => c.type === 'done');
    assert.ok(done && done.type === 'done');
    if (done && done.type === 'done')
      assert.equal(done.finishReason, 'tool_calls');
  });

  it('does not emit tool_calls chunk when provider yields none', async () => {
    const provider = new StubProvider([
      { content: 'hello', finishReason: 'stop' },
    ]);
    const bridge = new LlmProviderBridge(provider);
    const out: AgentStreamChunk[] = [];
    for await (const c of bridge.streamWithTools(
      [{ role: 'user', content: 'hi' }],
      [],
    )) {
      out.push(c as AgentStreamChunk);
    }
    assert.equal(
      out.find((c) => c.type === 'tool_calls'),
      undefined,
    );
  });
});

test('non-streaming refusal reports its category and records the failed call once', async () => {
  const provider: LLMProvider = {
    async chat() {
      return {
        content: '',
        finishReason: 'error',
        raw: {
          stop_reason: 'refusal',
          stop_details: { category: 'safety' },
          usage: { input_tokens: 3, output_tokens: 5 },
        },
      };
    },
    streamChat() {
      assert.fail('unexpected stream');
    },
  };
  const adapter = new LlmAdapter(new LlmProviderBridge(provider), {
    model: 'claude-sonnet-5-6',
  });
  const result = await llmWithChatUsage(adapter, 'planner').chat([]);
  assert.ok(!result.ok);
  assert.ok(result.error instanceof LlmError);
  assert.equal(result.error.code, 'LLM_RESPONSE_ERROR');
  assert.match(result.error.message, /refusal.*safety/);
  assert.deepEqual(result.error.providerStop, {
    reason: 'refusal',
    refusalCategory: 'safety',
  });
  assert.equal(result.error.usageCalls?.length, 1);
  const [call] = result.error.usageCalls;
  assert.equal(call.totalTokens, 8);
  assert.equal(call.model, 'claude-sonnet-5-6');
  assert.equal(call.component, 'planner');
});

test('rejects a normalized error even without a raw provider payload', async () => {
  const provider: LLMProvider = {
    async chat() {
      return {
        content: '',
        finishReason: 'error',
        providerStop: { reason: 'policy_blocked' },
      };
    },
    streamChat() {
      assert.fail('unexpected stream');
    },
  };
  const result = await new LlmAdapter(new LlmProviderBridge(provider)).chat([]);
  assert.ok(!result.ok);
  assert.equal(result.error.code, 'LLM_RESPONSE_ERROR');
  assert.match(result.error.message, /policy_blocked/);
});

for (const reason of ['refusal', 'schema_enforcement_failed', 'error']) {
  test(`rejects ${reason} without reconstructing or dispatching discarded calls`, async () => {
    const calls = [{ index: 0, id: 'tc', name: 'Lookup', arguments: '{}' }];
    const providerStop =
      reason === 'refusal' ? { reason, refusalCategory: 'safety' } : { reason };
    const usage = {
      promptTokens: 2,
      completionTokens: 4,
      totalTokens: 6,
      reasoningTokens: 3,
    };
    const provider: LLMProvider = {
      async chat() {
        return {
          content: 'invalid',
          usage,
          raw: {
            stop_reason: reason,
            content: [
              { type: 'tool_use', id: 'tc', name: 'Lookup', input: {} },
            ],
          },
        };
      },
      async *streamChat() {
        yield { content: '', toolCalls: calls };
        yield { content: '', finishReason: 'error', providerStop, usage };
        yield {
          content: '',
          usage: { promptTokens: 0, completionTokens: 1, totalTokens: 1 },
        };
      },
    };
    const llm = new LlmAdapter(new LlmProviderBridge(provider));
    const response = await llm.chat([]);
    assert.ok(!response.ok);
    assert.ok(response.error instanceof LlmError);
    assert.equal(response.error.code, 'LLM_RESPONSE_ERROR');
    assert.equal(response.error.providerStop?.reason, reason);
    assert.deepEqual(response.error.usage, usage);
    const client = makeMcpClient([
      { name: 'Lookup', description: 'Look up', inputSchema: {} },
    ]);
    const { deps } = makeDefaultDeps({ mcpClients: [client] });
    deps.mainLlm = llm;
    const result = await new SmartAgent(deps, {}).process(
      'Look up the result.',
      testCallOptions(),
    );
    assert.equal(client.callCount, 0);
    assert.ok(!result.ok);
    assert.ok(result.error instanceof LlmError);
    assert.equal(result.error.code, 'LLM_RESPONSE_ERROR');
    assert.deepEqual(result.error.providerStop, providerStop);
    assert.ok(result.error.message.includes(reason));
    if (reason === 'refusal') assert.match(result.error.message, /safety/);
    assert.equal(result.error.usageCalls?.length, 1);
    assert.equal(result.error.usageCalls[0].totalTokens, 7);
    assert.equal(result.error.usageCalls[0].reasoningTokens, 3);
  });
}

test('carries provider output and reasoning effort through an agent tool round', async () => {
  const providerOutput: ProviderOutput = {
    protocol: 'openai.responses',
    items: [
      { type: 'reasoning', id: 'rs_1', encrypted_content: 'encrypted' },
      {
        type: 'function_call',
        call_id: 'call_1',
        name: 'Lookup',
        arguments: '{}',
      },
    ],
  };
  const toolResponse: LLMResponse = {
    content: '',
    toolCalls: [{ index: 1, id: 'call_1', name: 'Lookup', arguments: '{}' }],
    finishReason: 'tool_calls',
    providerOutput,
  };
  const requests: Message[][] = [];
  const provider: LLMProvider = {
    async chat(_messages, _tools, options) {
      assert.equal(options?.reasoningEffort, 'low');
      return toolResponse;
    },
    async *streamChat(messages, _tools, options) {
      assert.equal(options?.reasoningEffort, 'high');
      requests.push(structuredClone(messages));
      if (requests.length === 1) yield toolResponse;
      else yield { content: 'Done', finishReason: 'stop' };
    },
  };
  const llm = new LlmAdapter(new LlmProviderBridge(provider));
  const response = await llm.chat([], [], { reasoningEffort: 'low' });
  assert.ok(response.ok);
  assert.deepEqual(response.value.providerOutput, providerOutput);
  assert.deepEqual(response.value.toolCalls, [
    { id: 'call_1', name: 'Lookup', arguments: {} },
  ]);

  const { deps } = makeDefaultDeps({
    assembler: makeAssembler([
      { role: 'user', content: 'Look up the result.' },
    ]),
    mcpClients: [
      {
        async listTools() {
          return {
            ok: true,
            value: [
              { name: 'Lookup', description: 'Look up', inputSchema: {} },
            ],
          };
        },
        async callTool() {
          return { ok: true, value: { content: 'Found' } };
        },
      },
    ],
  });
  deps.mainLlm = llm;
  const result = await new SmartAgent(deps, {
    refreshToolsPerIteration: false,
  }).process('Look up the result.', {
    ...testCallOptions(),
    reasoningEffort: 'high',
  });
  assert.ok(result.ok);
  assert.equal(result.value.content, 'Done');
  assert.equal(requests.length, 2);
  const assistant = requests[1].find((message) => message.role === 'assistant');
  const output = requests[1].find((message) => message.role === 'tool');
  assert.deepEqual(assistant?.providerOutput, providerOutput);
  assert.notEqual(assistant?.tool_calls?.[0].id, 'call_1');
  assert.equal(output?.tool_call_id, assistant?.tool_calls?.[0].id);
  assert.equal(output?.content, 'Found');
});
