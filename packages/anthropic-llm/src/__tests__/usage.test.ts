import assert from 'node:assert/strict';
import { it } from 'node:test';
import {
  type IUsageRecorder,
  type Message,
  requestShape,
  resetQuotaGates,
  type ShapeMessage,
  staticApiKey,
  type UsageInput,
  WaitAsTold,
} from '@mcp-abap-adt/llm-agent';
import { AnthropicProvider } from '../anthropic-provider.js';
import { AnthropicStreamMapper } from '../messages-wire.js';

type Record = Extract<UsageInput, { kind: 'llm.call' }>;
function recorder(records: Record[]): IUsageRecorder {
  return {
    record(input) {
      if (input.kind === 'llm.call') records.push(input);
    },
    with() {
      return this;
    },
  };
}
function create(usage?: IUsageRecorder) {
  return new AnthropicProvider({
    maxTokens: 100,
    credential: staticApiKey('secret'),
    model: 'claude',
    usage,
    whenThrottled: new WaitAsTold(),
  });
}
const start =
  'event: message_start\ndata: {"message":{"usage":{"input_tokens":17,"cache_read_input_tokens":4}}}\n\n';
const delta =
  'event: content_block_delta\ndata: {"delta":{"type":"text_delta","text":"hello"}}\n\n';
const end =
  'event: message_delta\ndata: {"usage":{"output_tokens":9},"delta":{"stop_reason":"end_turn"}}\n\n';

it('records rejected responses once with provider usage in both modes', async (t) => {
  const records: Record[] = [];
  const provider = create(recorder(records));
  const stop = { stop_reason: 'refusal', stop_details: { category: 'safety' } };
  t.mock.method(provider.client, 'post', async () => ({
    data: {
      content: [],
      ...stop,
      usage: { input_tokens: 17, output_tokens: 9 },
    },
  }));
  t.mock.method(
    globalThis,
    'fetch',
    async () =>
      new Response(
        start +
          'event: message_delta\ndata: ' +
          JSON.stringify({ delta: stop, usage: { output_tokens: 9 } }) +
          '\n\n',
      ),
  );
  const chat = await provider.chat([]);
  assert.equal(chat.providerStop?.refusalCategory, 'safety');
  const chunks = [];
  for await (const chunk of provider.streamChat([])) chunks.push(chunk);
  assert.deepEqual(chunks.at(-1)?.providerStop, chat.providerStop);
  assert.equal(records.length, 2);
  for (const record of records) {
    assert.equal(record.outcome, 'error');
    assert.equal(record.errorCode, 'LLM_RESPONSE_ERROR');
    assert.equal(record.inputTokens, 17);
    assert.equal(record.outputTokens, 9);
  }
});

for (const type of ['message_delta', 'message_stop']) {
  it(`keeps positive cumulative counters when ${type} reports zero`, () => {
    const mapper = new AnthropicStreamMapper();
    const usage = {
      input_tokens: 17,
      output_tokens: 9,
      cache_read_input_tokens: 4,
      cache_creation_input_tokens: 2,
    };
    assert.deepEqual(
      mapper.map({ type: 'message_start', message: { usage } })?.usage,
      {
        promptTokens: 23,
        completionTokens: 9,
        totalTokens: 32,
        cachedInputTokens: 4,
        cacheCreationInputTokens: 2,
      },
    );
    const chunk = mapper.map({
      type,
      usage: {
        input_tokens: 0,
        output_tokens: 0,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      },
    });
    assert.equal(chunk?.usage, undefined);
    assert.deepEqual(mapper.tokenFacts(), {
      inputTokens: 17,
      outputTokens: 9,
      cachedInputTokens: 4,
      cacheCreationInputTokens: 2,
      tokensSource: 'provider',
    });
  });
}

it('emits only increases, and no usage for partial, empty, lower or repeated cumulative usage', () => {
  const mapper = new AnthropicStreamMapper();
  mapper.map({
    type: 'message_start',
    message: { usage: { input_tokens: 17, output_tokens: 1 } },
  });
  assert.deepEqual(
    mapper.map({ type: 'message_delta', usage: { output_tokens: 9 } })?.usage,
    { promptTokens: 0, completionTokens: 8, totalTokens: 8 },
  );
  for (const usage of [
    {},
    { input_tokens: 16, output_tokens: 8 },
    { input_tokens: 17, output_tokens: 9 },
  ]) {
    assert.equal(
      mapper.map({ type: 'message_delta', usage })?.usage,
      undefined,
    );
  }
  assert.equal(mapper.map({ type: 'message_stop' })?.usage, undefined);
  assert.equal(mapper.tokenFacts().inputTokens, 17);
  assert.equal(mapper.tokenFacts().outputTokens, 9);
});

it('emits no usage when a counter first appears as zero', () => {
  const mapper = new AnthropicStreamMapper();
  mapper.map({
    type: 'message_start',
    message: { usage: { input_tokens: 17, output_tokens: 9 } },
  });
  assert.equal(
    mapper.map({
      type: 'message_stop',
      usage: { cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    })?.usage,
    undefined,
  );
  assert.deepEqual(mapper.tokenFacts(), {
    inputTokens: 17,
    outputTokens: 9,
    cachedInputTokens: 0,
    cacheCreationInputTokens: 0,
    tokensSource: 'provider',
  });
});

for (const usage of [{ output_tokens: 0 }, undefined]) {
  const label = usage ? 'zero output' : 'missing usage';
  it(`merges final Bedrock metrics after a message_delta with ${label}`, () => {
    const mapper = new AnthropicStreamMapper();
    assert.deepEqual(
      mapper.map({
        type: 'message_start',
        message: { usage: { input_tokens: 123, output_tokens: 1 } },
      })?.usage,
      { promptTokens: 123, completionTokens: 1, totalTokens: 124 },
    );
    mapper.map({ type: 'message_delta', usage });
    assert.deepEqual(
      mapper.map({ type: 'message_stop' }, 'message_stop', {
        input_tokens: 123,
        output_tokens: 9,
      })?.usage,
      { promptTokens: 0, completionTokens: 8, totalTokens: 8 },
    );
    assert.equal(mapper.tokenFacts().inputTokens, 123);
    assert.equal(mapper.tokenFacts().outputTokens, 9);
  });
}

it('records exact usage and per-call override of a bound recorder', async (t) => {
  const records: Record[] = [];
  const overrides: Record[] = [];
  const p = create(recorder(records));
  t.mock.method(p.client, 'post', async () => ({
    data: {
      content: [{ type: 'text', text: 'answer' }],
      usage: { input_tokens: 5, output_tokens: 3, cache_read_input_tokens: 2 },
    },
  }));
  await p.chat([{ role: 'user', content: 'private prompt' }]);
  await p.chat([], undefined, { usage: recorder(overrides) });
  assert.equal(records.length, 1);
  assert.equal(overrides.length, 1);
  assert.equal(records[0].inputTokens, 5);
  assert.equal(records[0].outputTokens, 3);
  assert.equal(records[0].cachedInputTokens, 2);
  assert.ok(!JSON.stringify(records).includes('private prompt'));
});
it('records each physical throttle attempt', async (t) => {
  resetQuotaGates();
  const records: Record[] = [];
  const p = create(recorder(records));
  let calls = 0;
  t.mock.method(p.client, 'post', async () => {
    if (calls++ === 0)
      throw Object.assign(new Error('private body'), {
        status: 429,
        response: { status: 429, headers: { 'retry-after': '0.001' } },
      });
    return { data: { content: [] } };
  });
  await p.chat([]);
  assert.deepEqual(
    records.map((r) => [r.providerAttempt, r.outcome]),
    [
      [0, 'error'],
      [1, 'ok'],
    ],
  );
  assert.equal(records[0].operationId, records[1].operationId);
  assert.equal(records[0].errorCode, '429');
});
it('accumulates message_start and message_delta counts on complete streams', async (t) => {
  const records: Record[] = [];
  const p = create(recorder(records));
  t.mock.method(
    globalThis,
    'fetch',
    async () => new Response(start + delta + end),
  );
  for await (const _ of p.streamChat([])) {
    /* drain */
  }
  assert.equal(records.length, 1);
  assert.equal(records[0].outcome, 'ok');
  assert.equal(records[0].inputTokens, 17);
  assert.equal(records[0].outputTokens, 9);
  assert.equal(records[0].cachedInputTokens, 4);
  assert.equal(records[0].tokensSource, 'provider');
  assert.ok(records[0].firstTokenMs !== undefined);
});
it('streams usage chunks whose sum equals the final cumulative counts', async (t) => {
  const p = create();
  t.mock.method(
    globalThis,
    'fetch',
    async () =>
      new Response(
        'event: message_start\ndata: {"message":{"usage":{"input_tokens":17,"output_tokens":1,"cache_read_input_tokens":4}}}\n\n' +
          delta +
          'event: message_delta\ndata: {"usage":{"output_tokens":8}}\n\n' +
          'event: message_delta\ndata: {"usage":{"output_tokens":12},"delta":{"stop_reason":"end_turn"}}\n\n',
      ),
  );
  const sum = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
  for await (const chunk of p.streamChat([])) {
    if (!chunk.usage) continue;
    sum.promptTokens += chunk.usage.promptTokens;
    sum.completionTokens += chunk.usage.completionTokens;
    sum.totalTokens += chunk.usage.totalTokens;
  }
  assert.deepEqual(sum, {
    promptTokens: 21,
    completionTokens: 12,
    totalTokens: 33,
  });
});
it('keeps only known token counts on early close after message_start', async (t) => {
  const records: Record[] = [];
  const p = create(recorder(records));
  t.mock.method(
    globalThis,
    'fetch',
    async () => new Response(start + delta + end),
  );
  for await (const _ of p.streamChat([])) {
    break;
  }
  assert.equal(records.length, 1);
  assert.equal(records[0].outcome, 'aborted');
  assert.equal(records[0].closedEarly, true);
  assert.equal(records[0].inputTokens, 17);
  assert.equal(records[0].outputTokens, undefined);
});
it('records a stream throttle and subsequent early close once each', async (t) => {
  resetQuotaGates();
  const records: Record[] = [];
  const p = create(recorder(records));
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () =>
    calls++ === 0
      ? new Response('', { status: 429, headers: { 'retry-after': '0.001' } })
      : new Response(start + end),
  );
  for await (const _ of p.streamChat([])) {
    break;
  }
  assert.deepEqual(
    records.map((r) => [r.providerAttempt, r.outcome]),
    [
      [0, 'error'],
      [1, 'aborted'],
    ],
  );
  assert.equal(records[1].closedEarly, true);
  assert.equal(records[0].errorCode, '429');
  assert.equal(records[0].operationId, records[1].operationId);
});
it('records stream error and partial provider counts without provider message text', async (t) => {
  const records: Record[] = [];
  const p = create(recorder(records));
  t.mock.method(
    globalThis,
    'fetch',
    async () =>
      new Response(
        start +
          'event: error\ndata: {"error":{"message":"sensitive message"}}\n\n',
      ),
  );
  await assert.rejects(async () => {
    for await (const _ of p.streamChat([])) {
      /* drain */
    }
  });
  assert.equal(records[0].outcome, 'error');
  assert.equal(records[0].inputTokens, 17);
  assert.ok(!JSON.stringify(records).includes('sensitive message'));
});
it('records thrown errors and in-flight aborts', async (t) => {
  for (const abort of [false, true]) {
    const records: Record[] = [];
    const p = create(recorder(records));
    const controller = new AbortController();
    t.mock.method(p.client, 'post', async () => {
      if (abort) controller.abort();
      throw Object.assign(new Error('sensitive message'), {
        code: abort ? 'ERR_CANCELED' : 'E_NETWORK',
      });
    });
    await assert.rejects(p.chat([], undefined, { signal: controller.signal }));
    assert.equal(records.length, 1);
    assert.equal(records[0].outcome, abort ? 'aborted' : 'error');
    assert.equal(records[0].errorCode, abort ? 'ERR_CANCELED' : 'E_NETWORK');
  }
});
it('preserves response without a recorder', async (t) => {
  const p = create();
  t.mock.method(p.client, 'post', async () => ({
    data: { content: [{ type: 'text', text: 'answer' }] },
  }));
  assert.equal((await p.chat([])).content, 'answer');
});

it('records returned API error envelopes without copying provider messages', async (t) => {
  const records: Record[] = [];
  const p = create(recorder(records));
  t.mock.method(p.client, 'post', async () => ({
    data: {
      content: [],
      error: { type: 'overloaded_error', message: 'private provider body' },
    },
  }));
  await p.chat([]);
  assert.equal(records.length, 1);
  assert.equal(records[0].outcome, 'error');
  assert.equal(records[0].errorCode, 'overloaded_error');
  assert.ok(!JSON.stringify(records).includes('private provider body'));
});

it('treats an empty usage object as unknown token counts', async (t) => {
  const records: Record[] = [];
  const p = create(recorder(records));
  t.mock.method(p.client, 'post', async () => ({
    data: { content: [], usage: {} },
  }));
  await p.chat([]);
  assert.equal(records[0].tokensSource, 'unknown');
  assert.equal(records[0].inputTokens, undefined);
  assert.equal(records[0].outputTokens, undefined);
});

it('request shape matches captured payload on success, errors, retries and early close', async (t) => {
  for (const stream of [false, true]) {
    for (const mode of ['ok', 'error', 'retry', 'early']) {
      resetQuotaGates();
      const records: Record[] = [];
      const provider = create(recorder(records));
      const input: Message[] = [
        { role: 'system', content: 'first' },
        { role: 'system', content: 'second omitted only on Anthropic' },
        { role: 'user', content: 'question' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [
            {
              id: 'call',
              type: 'function',
              function: { name: 'lookup', arguments: '{}' },
            },
          ],
        },
        { role: 'tool', content: 'orphan' },
        { role: 'tool', content: 'result', tool_call_id: 'call' },
      ];
      const tools = [
        {
          type: 'function',
          function: { name: 'lookup', parameters: { type: 'object' } },
        },
      ];
      const payloads: Array<{
        messages: Array<{
          role: 'user' | 'assistant';
          content: string | object[];
        }>;
        tools?: Array<{
          name: string;
          description?: string;
          input_schema: object;
        }>;
        system?: string;
      }> = [];
      let attempts = 0;
      const fail = () => {
        if (mode === 'error') throw new Error('transport failed');
        if (mode === 'retry' && attempts++ === 0)
          throw {
            status: 429,
            response: { status: 429, headers: { 'retry-after': '0.001' } },
          };
      };
      if (stream) {
        t.mock.method(
          globalThis,
          'fetch',
          async (_url: Parameters<typeof fetch>[0], init?: RequestInit) => {
            const payload: (typeof payloads)[number] = JSON.parse(
              String(init?.body),
            );
            payloads.push(payload);
            if (mode === 'retry' && attempts++ === 0)
              return new Response('', {
                status: 429,
                headers: { 'retry-after': '0.001' },
              });
            if (mode === 'error') throw new Error('transport failed');
            return new Response(start + delta + end);
          },
        );
      } else {
        t.mock.method(
          provider.client,
          'post',
          async (_url: string, body: (typeof payloads)[number]) => {
            payloads.push(body);
            fail();
            return { data: { content: [] } };
          },
        );
      }
      let shapeComputations = 0;
      const stringify = JSON.stringify;
      const stringifySpy = t.mock.method(
        JSON,
        'stringify',
        (
          value: object | string | number | boolean | null,
          replacer?: (string | number)[] | null,
          space?: string | number,
        ) => {
          if (
            Array.isArray(value) &&
            value.length > 0 &&
            'input_schema' in value[0]
          )
            shapeComputations++;
          return stringify(value, replacer, space);
        },
      );
      const run = async () => {
        if (stream) {
          for await (const _ of provider.streamChat(input, tools)) {
            if (mode === 'early') break;
          }
        } else await provider.chat(input, tools);
      };
      if (mode === 'error') await assert.rejects(run());
      else await run();
      stringifySpy.mock.restore();
      assert.equal(
        shapeComputations,
        1,
        'shape is computed once across all attempts',
      );
      assert.equal(records.length, mode === 'retry' ? 2 : 1);
      assert.equal(payloads.length, records.length);
      for (let i = 0; i < records.length; i++) {
        const payload = payloads[i];
        assert.deepEqual(payload.messages[0], {
          role: 'user',
          content: 'question',
        });
        assert.deepEqual(payload.messages[2], {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'call', content: 'result' },
            { type: 'text', text: 'orphan' },
          ],
        });
        const sent: ShapeMessage[] = [
          ...(payload.system !== undefined
            ? [
                {
                  role: 'system',
                  content: payload.system,
                } satisfies ShapeMessage,
              ]
            : []),
          ...payload.messages.map((message) => ({
            role: message.role,
            content:
              typeof message.content === 'string'
                ? message.content
                : JSON.stringify(message.content),
          })),
        ];
        const expected = requestShape(sent, payload.tools);
        const record = records[i];
        if (record.kind !== 'llm.call') throw new Error('wrong kind');
        for (const key of [
          'inputMessages',
          'systemMessages',
          'userMessages',
          'assistantMessages',
          'toolMessages',
          'inputChars',
          'systemChars',
          'userChars',
          'assistantChars',
          'toolChars',
          'toolDefs',
          'toolDefsChars',
        ] satisfies ReadonlyArray<keyof typeof expected>)
          assert.equal(record[key], expected[key], key);
        assert.equal(record.inputMessages, 4);
        assert.equal(record.systemMessages, 1);
      }
      if (stream && mode === 'early') {
        const record = records[0];
        if (record.kind === 'llm.call') assert.equal(record.closedEarly, true);
      }
    }
  }
});
