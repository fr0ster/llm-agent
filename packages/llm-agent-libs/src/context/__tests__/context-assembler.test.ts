import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type {
  McpTool,
  RagResult,
  ToolCallRecord,
} from '@mcp-abap-adt/llm-agent';
import { ContextAssembler } from '../context-assembler.js';
import { REQUEST_TIME_GUIDANCE } from '../request-time.js';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function makeFact(text: string, score: number): RagResult {
  return { text, score, metadata: {} };
}

function makeTool(name: string, description: string): McpTool {
  return { name, description, inputSchema: {} };
}

function makeToolRecord(
  name: string,
  content: string | Record<string, unknown>,
): ToolCallRecord {
  return {
    call: { id: `${name}-1`, name, arguments: {} },
    result: { content },
  };
}

const ACTION = { type: 'action' as const, text: 'What should I do next?' };
const EMPTY = { ragResults: {}, tools: [] as McpTool[] };

// ---------------------------------------------------------------------------
// Empty retrieved
// ---------------------------------------------------------------------------

describe('ContextAssembler — empty retrieved', () => {
  it('excludes client system-only history and falls back to the action', async () => {
    const r = await new ContextAssembler().assemble(ACTION, EMPTY, [
      { role: 'system', content: 'Original instructions' },
    ]);
    assert.ok(r.ok);
    assert.ok(
      !r.value.some((message) => message.content === 'Original instructions'),
    );
    assert.ok(
      r.value.some(
        (message) => message.role === 'user' && message.content === ACTION.text,
      ),
    );
  });
  it('produces static guidance and a user message when all sections empty', async () => {
    const assembler = new ContextAssembler();
    const r = await assembler.assemble(ACTION, EMPTY, []);
    assert.ok(r.ok);
    assert.equal(r.value.length, 2);
    assert.equal(r.value[0].role, 'system');
    assert.ok(r.value[0].content?.includes(REQUEST_TIME_GUIDANCE));
    assert.equal(r.value[1].role, 'user');
    assert.equal(r.value[1].content, ACTION.text);
  });

  it('guidance emits a system message when retrieved is empty and no preamble', async () => {
    const assembler = new ContextAssembler();
    const r = await assembler.assemble(ACTION, EMPTY, []);
    assert.ok(r.ok);
    const systemMsgs = r.value.filter((m) => m.role === 'system');
    assert.equal(systemMsgs.length, 1);
    assert.ok(systemMsgs[0].content?.includes(REQUEST_TIME_GUIDANCE));
  });
});

// ---------------------------------------------------------------------------
// Individual sections
// ---------------------------------------------------------------------------

describe('ContextAssembler — facts only', () => {
  it('request message contains ## Known Facts', async () => {
    const assembler = new ContextAssembler();
    const r = await assembler.assemble(
      ACTION,
      {
        ragResults: { facts: [makeFact('Water boils at 100°C', 0.9)] },
        tools: [],
      },
      [],
    );
    assert.ok(r.ok);
    const request = r.value.find((m) => m.role === 'user');
    assert.ok(request, 'request message should exist');
    assert.ok(request.content.includes('## Known Facts'));
    assert.ok(request.content.includes('Water boils at 100°C'));
  });
});

describe('ContextAssembler — feedback only', () => {
  it('request message contains ## Feedback', async () => {
    const assembler = new ContextAssembler();
    const r = await assembler.assemble(
      ACTION,
      {
        ragResults: { feedback: [makeFact('Your last answer was wrong', 0.8)] },
        tools: [],
      },
      [],
    );
    assert.ok(r.ok);
    const request = r.value.find((m) => m.role === 'user');
    assert.ok(request, 'request message should exist');
    assert.ok(request.content.includes('## Feedback'));
    assert.ok(request.content.includes('Your last answer was wrong'));
  });
});

describe('ContextAssembler — state only', () => {
  it('request message contains ## Current State', async () => {
    const assembler = new ContextAssembler();
    const r = await assembler.assemble(
      ACTION,
      {
        ragResults: { state: [makeFact('User prefers dark mode', 0.85)] },
        tools: [],
      },
      [],
    );
    assert.ok(r.ok);
    const request = r.value.find((m) => m.role === 'user');
    assert.ok(request, 'request message should exist');
    assert.ok(request.content.includes('## Current State'));
    assert.ok(request.content.includes('User prefers dark mode'));
  });
});

describe('ContextAssembler — tools only', () => {
  it('tools-only input produces no tool descriptions in system prompt', async () => {
    const assembler = new ContextAssembler();
    const r = await assembler.assemble(
      ACTION,
      { ragResults: {}, tools: [makeTool('search', 'Search the web')] },
      [],
    );
    assert.ok(r.ok);
    // Tool descriptions are no longer in system prompt — they go via LLM tools parameter
    const sys = r.value.find((m) => m.role === 'system');
    if (sys) {
      assert.ok(!sys.content.includes('## Available Tools'));
    }
  });
});

// ---------------------------------------------------------------------------
// All sections combined
// ---------------------------------------------------------------------------

describe('ContextAssembler — all sections', () => {
  it('request message contains all 4 headers and user msg has action text', async () => {
    const assembler = new ContextAssembler();
    const r = await assembler.assemble(
      ACTION,
      {
        ragResults: {
          facts: [makeFact('Fact A', 0.9)],
          feedback: [makeFact('Feedback B', 0.8)],
          state: [makeFact('State C', 0.7)],
        },
        tools: [makeTool('calculator', 'Perform calculations')],
      },
      [],
    );
    assert.ok(r.ok);
    const request = r.value.find((m) => m.role === 'user');
    assert.ok(request);
    assert.ok(request.content.includes('## Known Facts'));
    assert.ok(request.content.includes('## Feedback'));
    assert.ok(request.content.includes('## Current State'));
    assert.ok(!request.content.includes('## Available Tools'));

    const userMsg = r.value.find((m) => m.role === 'user');
    assert.ok(userMsg);
    assert.equal(
      userMsg.content,
      `## Known Facts\n- Fact A\n\n## Feedback\n- Feedback B\n\n## Current State\n- State C\n\n## Current Request\n${ACTION.text}`,
    );
  });
});

// ---------------------------------------------------------------------------
// Tool results
// ---------------------------------------------------------------------------

describe('ContextAssembler — tool results', () => {
  for (const historyRecencyWindow of [undefined, 1]) {
    it(`keeps interleaved tool records before newer messages (window=${historyRecencyWindow})`, async () => {
      const history = [
        { role: 'user' as const, content: 'FIRST_USER_SENTINEL' },
        makeToolRecord('search', 'FIRST_TOOL_SENTINEL'),
        { role: 'assistant' as const, content: 'ASSISTANT_SENTINEL' },
        makeToolRecord('calculate', { text: 'SECOND_TOOL_SENTINEL' }),
        { role: 'user' as const, content: 'LAST_USER_SENTINEL' },
      ];
      const original = structuredClone(history);
      const result = await new ContextAssembler({
        historyRecencyWindow,
      }).assemble(ACTION, EMPTY, history);
      assert.ok(result.ok);
      assert.deepEqual(
        result.value.filter((message) => message.role !== 'system'),
        [
          ...(historyRecencyWindow === undefined ? [history[0]] : []),
          {
            role: 'assistant',
            content: null,
            tool_calls: [
              {
                id: 'search-1',
                type: 'function',
                function: { name: 'search', arguments: '{}' },
              },
            ],
          },
          {
            role: 'tool',
            tool_call_id: 'search-1',
            content: 'FIRST_TOOL_SENTINEL',
          },
          ...(historyRecencyWindow === undefined ? [history[2]] : []),
          {
            role: 'assistant',
            content: null,
            tool_calls: [
              {
                id: 'calculate-1',
                type: 'function',
                function: { name: 'calculate', arguments: '{}' },
              },
            ],
          },
          {
            role: 'tool',
            tool_call_id: 'calculate-1',
            content: '{"text":"SECOND_TOOL_SENTINEL"}',
          },
          history[4],
        ],
      );
      assert.deepEqual(history, original);
    });
  }

  it('one ToolCallRecord → one assistant/tool pair', async () => {
    const assembler = new ContextAssembler();
    const r = await assembler.assemble(ACTION, EMPTY, [
      makeToolRecord('search', 'found 10 results'),
    ]);
    assert.ok(r.ok);
    const toolMsgs = r.value.filter((m) => m.role === 'tool');
    assert.equal(toolMsgs.length, 1);
    assert.equal(toolMsgs[0].content, 'found 10 results');
    assert.equal(toolMsgs[0].tool_call_id, 'search-1');
    assert.deepEqual(r.value.at(-2)?.tool_calls, [
      {
        id: 'search-1',
        type: 'function',
        function: { name: 'search', arguments: '{}' },
      },
    ]);
  });

  it('two ToolCallRecords → two tool messages in order', async () => {
    const assembler = new ContextAssembler();
    const r = await assembler.assemble(ACTION, EMPTY, [
      makeToolRecord('search', 'result A'),
      makeToolRecord('calculate', 'result B'),
    ]);
    assert.ok(r.ok);
    const toolMsgs = r.value.filter((m) => m.role === 'tool');
    assert.equal(toolMsgs.length, 2);
    assert.equal(toolMsgs[0].content, 'result A');
    assert.equal(toolMsgs[1].content, 'result B');
  });
});

// ---------------------------------------------------------------------------
// Sort by score
// ---------------------------------------------------------------------------

describe('ContextAssembler — sort by score', () => {
  it('facts with higher score appear first in request message', async () => {
    const assembler = new ContextAssembler();
    const r = await assembler.assemble(
      ACTION,
      {
        ragResults: {
          facts: [
            makeFact('Low score fact', 0.3),
            makeFact('High score fact', 0.9),
            makeFact('Mid score fact', 0.6),
          ],
        },
        tools: [],
      },
      [],
    );
    assert.ok(r.ok);
    const request = r.value.find((m) => m.role === 'user');
    assert.ok(request);
    const highIdx = request.content.indexOf('High score fact');
    const midIdx = request.content.indexOf('Mid score fact');
    const lowIdx = request.content.indexOf('Low score fact');
    assert.ok(highIdx < midIdx, 'high score should appear before mid score');
    assert.ok(midIdx < lowIdx, 'mid score should appear before low score');
  });
});

// ---------------------------------------------------------------------------
// Provenance
// ---------------------------------------------------------------------------

describe('ContextAssembler — provenance', () => {
  it('provenance off by default — no score annotations', async () => {
    const assembler = new ContextAssembler();
    const r = await assembler.assemble(
      ACTION,
      { ragResults: { facts: [makeFact('Some fact', 0.92)] }, tools: [] },
      [],
    );
    assert.ok(r.ok);
    const request = r.value.find((m) => m.role === 'user');
    assert.ok(request);
    assert.ok(
      !request.content.includes('[score:'),
      'should not include score annotation',
    );
  });

  it('provenance on — score annotations present', async () => {
    const assembler = new ContextAssembler({ includeProvenance: true });
    const r = await assembler.assemble(
      ACTION,
      { ragResults: { facts: [makeFact('Some fact', 0.92)] }, tools: [] },
      [],
    );
    assert.ok(r.ok);
    const request = r.value.find((m) => m.role === 'user');
    assert.ok(request);
    assert.ok(
      request.content.includes('[score: 0.92]'),
      'should include score annotation',
    );
  });
});

// ---------------------------------------------------------------------------
// Snapshot test
// ---------------------------------------------------------------------------

describe('ContextAssembler — snapshot', () => {
  it('fixed input produces exact Message[] structure', async () => {
    const assembler = new ContextAssembler({
      systemPromptPreamble: 'You are a helpful assistant.',
      includeProvenance: true,
    });
    const r = await assembler.assemble(
      { type: 'action', text: 'Calculate 2+2.' },
      {
        ragResults: { facts: [makeFact('Math is universal', 0.95)] },
        tools: [makeTool('calc', 'Basic arithmetic')],
      },
      [makeToolRecord('calc', '4')],
    );
    assert.ok(r.ok);
    assert.equal(r.value.length, 4);

    assert.equal(r.value[0].role, 'system');
    assert.ok(r.value[0].content.includes('You are a helpful assistant.'));
    assert.ok(!r.value[0].content.includes('## Known Facts'));
    assert.ok(r.value[1].content.includes('## Known Facts'));
    assert.ok(r.value[1].content.includes('[score: 0.95]'));
    assert.ok(!r.value[0].content.includes('## Available Tools'));

    assert.equal(r.value[1].role, 'user');
    assert.equal(
      r.value[1].content,
      '## Known Facts\n- Math is universal [score: 0.95]\n\n## Current Request\nCalculate 2+2.',
    );

    assert.equal(r.value[2].role, 'assistant');
    assert.equal(r.value[3].role, 'tool');
    assert.equal(r.value[3].content, '4');
  });
});

// ---------------------------------------------------------------------------
// Token budget
// ---------------------------------------------------------------------------

describe('ContextAssembler — token budget', () => {
  it('budget fits — all entries preserved', async () => {
    const assembler = new ContextAssembler({ maxTokens: 10000 });
    const r = await assembler.assemble(
      ACTION,
      {
        ragResults: {
          facts: [makeFact('Fact A', 0.9)],
          feedback: [makeFact('Feedback B', 0.8)],
          state: [makeFact('State C', 0.7)],
        },
        tools: [makeTool('tool1', 'Does something useful')],
      },
      [],
    );
    assert.ok(r.ok);
    const request = r.value.find((m) => m.role === 'user');
    assert.ok(request);
    assert.ok(request.content.includes('Fact A'));
    assert.ok(request.content.includes('Feedback B'));
    assert.ok(request.content.includes('State C'));
    // Tool descriptions no longer in system prompt — passed via LLM tools parameter
    assert.ok(!request.content.includes('tool1'));
  });

  it('tools overflow — tools at end of list dropped first', async () => {
    // Set a very small budget that forces dropping
    const assembler = new ContextAssembler({ maxTokens: 10 });
    const r = await assembler.assemble(
      { type: 'action', text: 'Hi' },
      {
        ragResults: {},
        tools: [
          makeTool(
            'first-tool',
            'First tool description that is quite long for budget',
          ),
          makeTool(
            'second-tool',
            'Second tool description also quite long for budget',
          ),
          makeTool(
            'third-tool',
            'Third tool description that overflows the token budget',
          ),
        ],
      },
      [],
    );
    assert.ok(r.ok);
    const sys = r.value.find((m) => m.role === 'system');
    // With a tiny budget, some tools should be dropped
    if (sys) {
      // If any tools remain, the last tool should be dropped first
      const hasFirstTool = sys.content.includes('first-tool');
      const hasThirdTool = sys.content.includes('third-tool');
      if (hasFirstTool) {
        // third-tool (added last) should have been dropped before first-tool
        assert.ok(
          !hasThirdTool,
          'last tool should be dropped before first tool',
        );
      }
    }
    // User message must always be present
    const userMsg = r.value.find((m) => m.role === 'user');
    assert.ok(userMsg);
    assert.equal(userMsg.content, 'Hi');
  });

  it('facts overflow — facts with lowest score dropped', async () => {
    const assembler = new ContextAssembler({ maxTokens: 10 });
    const r = await assembler.assemble(
      { type: 'action', text: 'Hi' },
      {
        ragResults: {
          facts: [
            makeFact('High importance fact score 0.99', 0.99),
            makeFact('Low importance fact score 0.01', 0.01),
          ],
        },
        tools: [],
      },
      [],
    );
    assert.ok(r.ok);
    const request = r.value.find((m) => m.role === 'user');
    if (request) {
      const hasHigh = request.content.includes('High importance fact');
      const hasLow = request.content.includes('Low importance fact');
      if (hasHigh) {
        assert.ok(
          !hasLow,
          'low score fact should be dropped before high score fact',
        );
      }
    }
  });

  it('action always kept — user message preserved even when everything else dropped', async () => {
    const assembler = new ContextAssembler({ maxTokens: 1 });
    const r = await assembler.assemble(
      { type: 'action', text: 'Critical action text' },
      {
        ragResults: {
          facts: [
            makeFact('Some fact that is long and will not fit in budget', 0.5),
          ],
          feedback: [
            makeFact(
              'Some feedback that is long and will not fit in budget',
              0.5,
            ),
          ],
          state: [
            makeFact('Some state that is long and will not fit in budget', 0.5),
          ],
        },
        tools: [
          makeTool('some-tool', 'Some tool description that is very long'),
        ],
      },
      [],
    );
    assert.ok(r.ok);
    const userMsg = r.value.find((m) => m.role === 'user');
    assert.ok(userMsg, 'user message must always be present');
    assert.equal(userMsg.content, 'Critical action text');
  });
});

// ---------------------------------------------------------------------------
// AbortSignal
// ---------------------------------------------------------------------------

describe('ContextAssembler — AbortSignal', () => {
  it('pre-aborted signal → ABORTED error, messages not built', async () => {
    const assembler = new ContextAssembler();
    const ctrl = new AbortController();
    ctrl.abort();
    const r = await assembler.assemble(ACTION, EMPTY, [], {
      signal: ctrl.signal,
    });
    assert.ok(!r.ok);
    assert.equal(r.error.code, 'ABORTED');
  });
});

// ---------------------------------------------------------------------------
// systemPromptPreamble
// ---------------------------------------------------------------------------

describe('ContextAssembler — systemPromptPreamble', () => {
  it('preamble appears in system content even with empty retrieved', async () => {
    const assembler = new ContextAssembler({
      systemPromptPreamble: 'You are a precise assistant.',
    });
    const r = await assembler.assemble(ACTION, EMPTY, []);
    assert.ok(r.ok);
    const sys = r.value.find((m) => m.role === 'system');
    assert.ok(sys, 'system message should exist when preamble is set');
    assert.ok(sys.content.includes('You are a precise assistant.'));
  });

  it('preamble remains static and context sections use the request', async () => {
    const assembler = new ContextAssembler({
      systemPromptPreamble: 'Preamble text.',
    });
    const r = await assembler.assemble(
      ACTION,
      { ragResults: { facts: [makeFact('Fact here', 0.9)] }, tools: [] },
      [],
    );
    assert.ok(r.ok);
    const sys = r.value.find((m) => m.role === 'system');
    assert.ok(sys);
    assert.ok(
      sys.content.includes('Preamble text.'),
      'should contain preamble',
    );
    assert.ok(
      r.value[1].content.includes('## Known Facts'),
      'request should contain context section',
    );
    // Preamble should come before context sections
    assert.ok(
      !sys.content.includes('## Known Facts'),
      'system preamble should exclude dynamic context',
    );
  });
});

// ---------------------------------------------------------------------------
// Recent Actions
// ---------------------------------------------------------------------------

describe('ContextAssembler — recent actions', () => {
  it('injects ## Recent Actions when recentActions provided', async () => {
    const assembler = new ContextAssembler();
    const r = await assembler.assemble(
      ACTION,
      {
        ragResults: {},
        tools: [],
        recentActions: [
          'Created class ZCL_TEST in package ZDEV',
          'Added method GET_DATA to ZCL_TEST',
        ],
      },
      [],
    );
    assert.ok(r.ok);
    const request = r.value.find((m) => m.role === 'user');
    assert.ok(request);
    assert.ok(request.content.includes('## Recent Actions'));
    assert.ok(request.content.includes('Created class ZCL_TEST'));
    assert.ok(request.content.includes('Added method GET_DATA'));
    assert.ok(
      request.content.endsWith(`\n\n## Current Request\n${ACTION.text}`),
    );
  });

  it('no ## Recent Actions when recentActions empty', async () => {
    const assembler = new ContextAssembler();
    const r = await assembler.assemble(
      ACTION,
      { ragResults: {}, tools: [], recentActions: [] },
      [],
    );
    assert.ok(r.ok);
    const request = r.value.find((m) => m.role === 'user');
    if (request) {
      assert.ok(!request.content.includes('## Recent Actions'));
    }
  });
});

// ---------------------------------------------------------------------------
// Relevant History from RAG
// ---------------------------------------------------------------------------

describe('ContextAssembler — relevant history from RAG', () => {
  it('delimits only the newest user message and leaves interleaved tool exchanges unchanged', async () => {
    const assembler = new ContextAssembler();
    const history = [
      { role: 'user' as const, content: 'Earlier user message' },
      makeToolRecord('search', 'prior tool output'),
      { role: 'user' as const, content: ACTION.text },
    ];
    const original = structuredClone(history);
    const baseline = await assembler.assemble(ACTION, EMPTY, history);
    const result = await assembler.assemble(
      ACTION,
      { ragResults: { history: [makeFact('Retrieved turn', 1)] }, tools: [] },
      history,
    );
    assert.ok(baseline.ok && result.ok);
    assert.deepEqual(result.value.slice(0, -1), baseline.value.slice(0, -1));
    assert.deepEqual(result.value.at(-1), {
      role: 'user',
      content: `## Relevant History\n- [history time unavailable] Retrieved turn\n\n## Current Request\n${ACTION.text}`,
    });
    assert.deepEqual(history, original);
  });

  it('includes the current action when context is present but history contains no user message', async () => {
    const result = await new ContextAssembler().assemble(
      ACTION,
      { ragResults: { history: [makeFact('Retrieved turn', 1)] }, tools: [] },
      [{ role: 'assistant', content: 'Earlier reply' }],
    );
    assert.ok(result.ok);
    assert.deepEqual(result.value.slice(1), [
      { role: 'assistant', content: 'Earlier reply' },
      {
        role: 'user',
        content: `## Relevant History\n- [history time unavailable] Retrieved turn\n\n## Current Request\n${ACTION.text}`,
      },
    ]);
  });

  it('injects ## Relevant History from history RAG store', async () => {
    const assembler = new ContextAssembler();
    const r = await assembler.assemble(
      ACTION,
      {
        ragResults: {
          history: [makeFact('Created class ZCL_OLD last week', 0.85)],
        },
        tools: [],
      },
      [],
    );
    assert.ok(r.ok);
    const request = r.value.find((m) => m.role === 'user');
    assert.ok(request);
    assert.ok(request.content.includes('## Relevant History'));
    assert.ok(request.content.includes('ZCL_OLD'));
  });
});

// ---------------------------------------------------------------------------
// McpToolResult object content
// ---------------------------------------------------------------------------

describe('ContextAssembler — McpToolResult object content', () => {
  it('object result is JSON.stringify-ed in tool message', async () => {
    const assembler = new ContextAssembler();
    const objectResult = { status: 'ok', value: 42 };
    const r = await assembler.assemble(ACTION, EMPTY, [
      {
        call: { id: 'tool-1', name: 'get-data', arguments: {} },
        result: { content: objectResult },
      },
    ]);
    assert.ok(r.ok);
    const toolMsg = r.value.find((m) => m.role === 'tool');
    assert.ok(toolMsg);
    assert.equal(toolMsg.content, JSON.stringify(objectResult));
  });
});
