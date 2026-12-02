import assert from 'node:assert/strict';
import { it } from 'node:test';
import type { RagResult } from '@mcp-abap-adt/llm-agent';
import { ContextAssembler } from '../context-assembler.js';

async function request(
  ragResults: Record<string, RagResult[]>,
  maxTokens?: number,
): Promise<string> {
  const result = await new ContextAssembler({ maxTokens }).assemble(
    { type: 'action', text: 'Hi' },
    { ragResults, tools: [] },
    [],
  );
  assert.ok(result.ok);
  const message = result.value.find((entry) => entry.role === 'user');
  assert.ok(message);
  assert.equal(typeof message.content, 'string');
  assert.ok(typeof message.content === 'string');
  return message.content;
}

const requestSuffix = '\n\n## Current Request\nHi';
const oldTime = '[history time] 2026-01-01 00:00 +00:00 (UTC)';
const newTime = '[history time] 2026-01-02 00:00 +00:00 (UTC)';
const newestTime = '[history time] 2026-01-03 00:00 +00:00 (UTC)';
const undated = '[history time unavailable]';
const oldEntries = `- ${oldTime} old-0\n- ${oldTime} old-1`;
const newEntries = `- ${newTime} new-0\n- ${newTime} new-1`;
const historyHeader = '## Relevant History\n';
const budgetFor = (context: string): number =>
  1 + Math.ceil(`${context}\n\n## Current Request\n`.length / 4);

const history: RagResult[] = [
  {
    text: 'old-1',
    score: 1,
    metadata: {
      createdAt: '2026-01-01T00:00:00Z',
      turnId: 'old',
      chunkIndex: 1,
    },
  },
  {
    text: 'new-1',
    score: 0.2,
    metadata: { createdAt: 1767312000000, turnId: 'new', chunkIndex: 1 },
  },
  {
    text: 'old-0',
    score: 0.9,
    metadata: {
      createdAt: '2026-01-01T00:00:00Z',
      turnId: 'old',
      chunkIndex: 0,
    },
  },
  {
    text: 'new-0',
    score: 0.1,
    metadata: {
      createdAt: '2026-01-02T00:00:00Z',
      turnId: 'new',
      chunkIndex: 0,
    },
  },
];

it('renders history oldest first with contiguous chunks in chunk order without mutating retrieval', async () => {
  const retrieved = [history[1], history[0], history[3], history[2]];
  const original = structuredClone(retrieved);
  assert.equal(
    await request({ history: retrieved }),
    `${historyHeader}${oldEntries}\n${newEntries}${requestSuffix}`,
  );
  assert.deepEqual(retrieved, original);
});

it('uses the request time zone for history and preserves trust and provenance', async () => {
  const result = await new ContextAssembler({
    timeZone: 'Asia/Tbilisi',
    includeProvenance: true,
  }).assemble(
    { type: 'action', text: 'Hi' },
    {
      ragResults: {
        history: [
          {
            text: 'first chunk',
            score: 0.9,
            metadata: {
              turnId: 'turn',
              chunkIndex: 0,
              trust: 3,
              source: 'session:turn',
            },
          },
          {
            text: 'second chunk',
            score: 0.8,
            metadata: {
              turnId: 'turn',
              chunkIndex: 1,
              createdAt: '2026-01-01T23:59:59Z',
            },
          },
        ],
      },
      tools: [],
    },
    [],
    { requestStartedAt: Date.parse('2026-01-02T01:05:59Z') },
  );
  assert.ok(result.ok);
  assert.equal(
    result.value.find((message) => message.role === 'user')?.content,
    '[request time] 2026-01-02 05:05 +04:00 (Asia/Tbilisi)\n\n## Relevant History\n- [history time] 2026-01-02 03:59 +04:00 (Asia/Tbilisi) [source: session:turn; trust 3] first chunk [score: 0.90]\n- [history time] 2026-01-02 03:59 +04:00 (Asia/Tbilisi) second chunk [score: 0.80]\n\n## Current Request\nHi',
  );
});

it('preserves store order for equal timestamps without turnId and for undated records', async () => {
  assert.equal(
    await request({
      history: [
        { text: 'undated-first', score: 0, metadata: {} },
        {
          text: 'chunk-1',
          score: 1,
          metadata: { createdAt: '2026-01-02T00:00:00Z', chunkIndex: 1 },
        },
        { text: 'older', score: 0.9, metadata: { createdAt: 1767225600000 } },
        { text: 'invalid-date', score: 1, metadata: { createdAt: 'invalid' } },
        {
          text: 'chunk-0',
          score: 0,
          metadata: { createdAt: 1767312000000, chunkIndex: 0 },
        },
        { text: 'undated-last', score: 1, metadata: {} },
      ],
    }),
    `${historyHeader}- ${oldTime} older\n- ${newTime} chunk-1\n- ${newTime} chunk-0\n- ${undated} undated-first\n- ${undated} invalid-date\n- ${undated} undated-last${requestSuffix}`,
  );
});

it('evicts complete oldest turns before touching the newest chunks', async () => {
  // One entry over the full budget must remove both chunks of the oldest turn.
  const fullContent = `${historyHeader}${oldEntries}\n${newEntries}`;
  const budget = budgetFor(fullContent) - 1;
  assert.equal(
    await request({ history }, budget),
    `${historyHeader}${newEntries}${requestSuffix}`,
  );
  assert.equal(await request({ history }, 1), 'Hi');
});

it('evicts independent records and undated entries from the tail', async () => {
  const entries = history.map(({ metadata, ...entry }) => ({
    ...entry,
    metadata: {
      createdAt: metadata.createdAt,
      chunkIndex: metadata.chunkIndex,
    },
  }));
  entries.push({
    text: 'undated',
    score: 1,
    metadata: { createdAt: undefined, chunkIndex: undefined },
  });
  const kept = `${historyHeader}- ${newTime} new-1\n- ${newTime} new-0`;
  assert.equal(
    await request({ history: entries }, budgetFor(kept)),
    `${kept}${requestSuffix}`,
  );
});

it('evicts unchunked turns with identical timestamps independently', async () => {
  const entries: RagResult[] = [
    { text: 'first', score: 0, metadata: { createdAt: 1767312000000 } },
    { text: 'second', score: 1, metadata: { createdAt: 1767312000000 } },
  ];
  const kept = `${historyHeader}- ${newTime} first`;
  assert.equal(
    await request({ history: entries }, budgetFor(kept)),
    `${kept}${requestSuffix}`,
  );
});

it('orders mixed turns stably and evicts whole groups oldest first', async () => {
  const entries: RagResult[] = [
    { text: 'older', score: 1, metadata: { createdAt: 1767225600000 } },
    {
      text: 'chunk-1',
      score: 0,
      metadata: { createdAt: 1767312000000, turnId: 'chunked', chunkIndex: 1 },
    },
    { text: 'single', score: 1, metadata: { createdAt: 1767312000000 } },
    {
      text: 'chunk-0',
      score: 1,
      metadata: { createdAt: 1767312000000, turnId: 'chunked', chunkIndex: 0 },
    },
    { text: 'newest', score: 0, metadata: { createdAt: 1767398400000 } },
  ];
  const chunked = `- ${newTime} chunk-0\n- ${newTime} chunk-1`;
  const newest = `- ${newestTime} newest`;
  const kept = `${historyHeader}${chunked}\n${newest}`;
  assert.equal(
    await request({ history: entries }),
    `${historyHeader}- ${oldTime} older\n${chunked}\n- ${newTime} single\n${newest}${requestSuffix}`,
  );
  assert.equal(
    await request({ history: entries }, budgetFor(kept)),
    `${kept}${requestSuffix}`,
  );
  assert.equal(
    await request({ history: entries }, budgetFor(kept) - 1),
    `${historyHeader}${newest}${requestSuffix}`,
  );
});

it('keeps other sections score-ordered and evicts their lowest scores first', async () => {
  const facts: RagResult[] = [
    { text: 'low', score: 0.1, metadata: { createdAt: '2026-01-03' } },
    { text: 'high', score: 0.9, metadata: { createdAt: '2026-01-01' } },
  ];
  assert.equal(
    await request({ facts }),
    `## Known Facts\n- high\n- low${requestSuffix}`,
  );
  const kept = '## Known Facts\n- high';
  assert.equal(
    await request({ facts }, budgetFor(kept)),
    `${kept}${requestSuffix}`,
  );
  assert.equal(
    await request({ history, facts }),
    `${historyHeader}${oldEntries}\n${newEntries}\n\n## Known Facts\n- high\n- low${requestSuffix}`,
  );
});
