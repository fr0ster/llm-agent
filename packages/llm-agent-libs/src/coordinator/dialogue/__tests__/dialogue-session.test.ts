import assert from 'node:assert/strict';
import { test } from 'node:test';
import { InMemoryRag, type Message } from '@mcp-abap-adt/llm-agent';
import { testCallOptions } from '../../../testing/index.js';

import { DialogueSession } from '../dialogue-session.js';

import { InMemoryDialogueStateStore } from '../in-memory-dialogue-state-store.js';

import { PlannerToolsClient } from '../planner-tools-client.js';
import { taskNotice } from '../task-reference.js';

function toolValue(
  result: Awaited<ReturnType<PlannerToolsClient['callTool']>>,
) {
  assert.ok(result.ok);
  return result.value;
}
function deferred<T = void>() {
  let resolve!: (value: T) => void;

  const promise = new Promise<T>((r) => {
    resolve = r;
  });

  return { promise, resolve };
}

const tick = () => new Promise<void>((r) => setImmediate(r));

const tools = new PlannerToolsClient();

test('restores 150000 request records without overflowing and preserves the highest sequence', async () => {
  const store = new InMemoryDialogueStateStore();
  const requests = Array.from({ length: 150_000 }, (_, index) => ({
    id: `r${150_000 - index}`,
    openedAt: 0,
    closedAt: 1,
    text: 'request',
  }));
  for (const requestSeq of [0, 200_000]) {
    const id = `large-restore-${requestSeq}`;
    await store.save(id, {
      requests,
      requestSeq,
      conversation: [],
      tasks: [],
      pending: [],
      savedAt: 0,
    });
    const session = await DialogueSession.open({
      id,
      caller: testCallOptions({ sessionId: id }).caller,
      store,
      board: { workers: new Map() },
      planner: {
        async process() {
          return { ok: true, value: { content: 'Ready' } };
        },
      },
    });
    try {
      const restored = session.snapshot();
      assert.equal(restored.requests?.length, 150_000);
      assert.equal(restored.requestSeq, Math.max(150_000, requestSeq));
      await session.send('Next request');
      assert.equal(
        session.snapshot().requests?.at(-1)?.id,
        `r${Math.max(150_000, requestSeq) + 1}`,
      );
    } finally {
      await session.close();
    }
  }
});

test('several completions during a busy user turn are listed once in order; silent event reply stays in history', async () => {
  const release = deferred();

  const entered = deferred();

  const workers = [
    deferred<{ output: string }>(),

    deferred<{ output: string }>(),
  ];

  const inputs: Message[][] = [];

  let runs = 0;

  let pushes = 0;

  const s = await DialogueSession.open({
    caller: testCallOptions({
      caller: { sessionId: 'batch', userId: 'test-user', isAdmin: false },
    }).caller,
    id: 'batch',

    onMessage() {
      pushes++;
    },

    board: {
      workers: new Map([
        [
          'w',

          {
            name: 'w',

            capabilities: { contextPolicy: 'optional' },

            run: () => workers[runs++].promise,
          },
        ],
      ]),
    },

    planner: {
      async process(messages) {
        inputs.push(messages);

        if (inputs.length === 1) {
          await tools.callTool('plan_update', { plan: 'parallel work' });

          await tools.callTool('delegate_task', { worker: 'w', goal: 'first' });

          await tools.callTool('delegate_task', {
            worker: 'w',

            goal: 'second',
          });

          await tick();

          entered.resolve();

          await release.promise;

          return { ok: true, value: { content: 'accepted' } };
        }

        await tools.callTool('plan_update', {
          plan: 'parallel work',

          status: 'done',
        });

        return { ok: true, value: { content: '  NO_MESSAGE\n' } };
      },
    },
  });

  const sent = s.send('go');

  await entered.promise;

  workers[1].resolve({ output: 'second output' });

  await tick();

  workers[0].resolve({ output: 'first output' });

  await tick();

  release.resolve();

  await sent;

  await tick();

  assert.equal(inputs.length, 2);

  assert.match(
    String(inputs[1].at(-1)?.content),
    /\[plan\] status: active\nparallel work/,
  );

  const note = String(inputs[1].at(-1)?.content);

  assert.equal((note.match(/task t\d+ \(w\) done:/g) ?? []).length, 2);

  assert.ok(
    note.indexOf('task t2 (w) done') < note.indexOf('task t1 (w) done'),
  );

  assert.equal(pushes, 0);

  assert.deepEqual(s.takePending(), []);

  assert.equal(s.snapshot().conversation.at(-2)?.content, '  NO_MESSAGE\n');

  await s.close();
});

test('planner errors reject only their send and the next queued turn still runs', async () => {
  let calls = 0;

  const s = await DialogueSession.open({
    caller: testCallOptions({
      caller: { sessionId: 'error', userId: 'test-user', isAdmin: false },
    }).caller,
    id: 'error',

    board: { workers: new Map() },

    planner: {
      async process() {
        if (++calls === 1)
          return { ok: false, error: new Error('planner failed') };

        return { ok: true, value: { content: 'recovered' } };
      },
    },
  });

  const first = assert.rejects(s.send('first'), /planner failed/);

  const second = s.send('second');

  await first;

  assert.equal((await second).text, 'recovered');

  await s.close();
});

test('send answers in scope, records plan, forwards options and preserves user NO_MESSAGE', async () => {
  const signal = new AbortController().signal;

  const s = await DialogueSession.open({
    caller: testCallOptions({
      caller: { sessionId: 's', userId: 'test-user', isAdmin: false },
    }).caller,
    id: 's',
    now: () => 0,

    board: { workers: new Map() },

    planner: {
      async process(messages, opts) {
        assert.equal(
          messages.at(-1)?.content,
          '[request time] 1970-01-01 00:00 +00:00 (UTC)\n[plan] status: active\nnone\n\n## Current Request\nhello',
        );

        assert.equal(opts.signal, signal);

        await tools.callTool('plan_update', { plan: 'plan' });

        return { ok: true, value: { content: 'NO_MESSAGE' } };
      },
    },
  });

  assert.equal((await s.send('hello', { signal })).text, 'NO_MESSAGE');

  assert.equal(
    (s.snapshot().plan as import('@mcp-abap-adt/llm-agent').DialoguePlan).note,
    'plan',
  );

  assert.equal(s.snapshot().conversation.length, 3);

  await s.close();
});

test('delegation returns before completion; busy events coalesce; users precede events and keep their own reply', async () => {
  const work1 = deferred<{ output: string }>();

  const work2 = deferred<{ output: string }>();

  const eventEntered = deferred();

  const eventRelease = deferred();

  const inputs: Message[][] = [];

  const delivered: string[] = [];

  const worker = (name: string, run: () => Promise<{ output: string }>) =>
    [
      name,

      { name, capabilities: { contextPolicy: 'optional' as const }, run },
    ] as const;

  const s = await DialogueSession.open({
    caller: testCallOptions({
      caller: { sessionId: 's', userId: 'test-user', isAdmin: false },
    }).caller,
    id: 's',

    onMessage: (m) => delivered.push(m.text),

    board: {
      workers: new Map([
        worker('w1', () => work1.promise),

        worker('w2', () => work2.promise),
      ]),
    },

    planner: {
      async process(messages) {
        inputs.push(structuredClone(messages));

        if (inputs.length === 1) {
          await tools.callTool('delegate_task', {
            worker: 'w1',

            goal: 'goal one',
          });

          await tools.callTool('delegate_task', {
            worker: 'w2',

            goal: 'goal two',
          });

          return { ok: true, value: { content: 'delegated' } };
        }

        if (inputs.length === 2) {
          eventEntered.resolve();

          await eventRelease.promise;
        }

        return {
          ok: true,

          value: {
            content: String(messages.at(-1)?.content).includes('[task events]')
              ? 'progress'
              : 'user answer',
          },
        };
      },
    },
  });

  // Delegation returns at once; a task start never wakes the planner.

  assert.equal((await s.send('go')).text, 'delegated');

  await tick();

  assert.equal(inputs.length, 1);

  work1.resolve({ output: 'x'.repeat(5000) });

  await eventEntered.promise;

  assert.match(
    String(inputs[1].at(-1)?.content),

    /task t1 \(w1\) done: goal one/,
  );

  const user = s.send('question');

  work2.resolve({ output: 'two' });

  await tick();

  eventRelease.resolve();

  assert.equal((await user).text, 'user answer');

  await tick();

  assert.ok(String(inputs[2].at(-1)?.content).endsWith('question'));

  const note = String(inputs[3].at(-1)?.content);

  assert.match(note, /task t2 \(w2\) done: goal two/);

  assert.doesNotMatch(note, /task t1 \(w1\) done result:/);

  assert.equal(
    (String(inputs[1].at(-1)?.content).match(/\[cut:/g) ?? []).length,

    0,
  );

  assert.equal(s.takePending().length, 2);

  assert.deepEqual(s.takePending(), []);

  assert.equal(delivered.length, 2);

  await s.close();
});

test('restore interrupts tasks, restart note appears once and NO_MESSAGE is recorded silently', async () => {
  const store = new InMemoryDialogueStateStore();

  await store.save('s', {
    conversation: [],

    pending: [],

    savedAt: 0,

    tasks: [
      { id: 't1', worker: 'w', goal: 'g', state: 'running', createdAt: 0 },
    ],
  });

  const inputs: Message[][] = [];

  const s = await DialogueSession.open({
    caller: testCallOptions({
      caller: { sessionId: 's', userId: 'test-user', isAdmin: false },
    }).caller,
    id: 's',

    store,

    board: { workers: new Map() },

    planner: {
      async process(m) {
        inputs.push(m);

        return { ok: true, value: { content: 'ok' } };
      },
    },
  });

  assert.equal(s.snapshot().tasks[0].state, 'interrupted');

  await s.send('first');

  await s.send('second');

  assert.match(
    String(inputs[0].at(-1)?.content),

    /\[restart\] interrupted tasks: t1/,
  );

  assert.ok(String(inputs[1].at(-1)?.content).endsWith('second'));

  assert.equal((await store.load('s'))?.conversation.length, 5);

  await s.close();

  assert.equal(await store.load('s'), undefined);
});

test('close stops tasks, waits for active turn, rejects queued sends and never saves its result', async () => {
  const work = deferred<{
    output: string;

    status: 'complete';

    stopped: true;
  }>();

  const entered = deferred();

  const release = deferred();

  const store = new InMemoryDialogueStateStore();

  let stopped = false;

  let calls = 0;

  const s = await DialogueSession.open({
    caller: testCallOptions({
      caller: { sessionId: 's', userId: 'test-user', isAdmin: false },
    }).caller,
    id: 's',

    store,

    board: {
      workers: new Map([
        [
          'w',

          {
            name: 'w',

            capabilities: { contextPolicy: 'optional' },

            async run(input) {
              input.stopSignal?.addEventListener('abort', () => {
                stopped = true;
              });

              return work.promise;
            },
          },
        ],
      ]),
    },

    planner: {
      async process() {
        calls++;

        await tools.callTool('delegate_task', { worker: 'w', goal: 'g' });

        await tick();

        entered.resolve();

        await release.promise;

        return { ok: true, value: { content: 'finished' } };
      },
    },
  });

  const active = s.send('go');

  await entered.promise;

  const queued = assert.rejects(s.send('queued'), /dialogue session closed/);

  const closing = s.close();

  await tick();

  assert.equal(stopped, true);

  work.resolve({ output: 'partial', status: 'complete', stopped: true });

  release.resolve();

  await Promise.all([active, queued, closing]);

  assert.equal(calls, 1);

  assert.equal(await store.load('s'), undefined);

  await assert.rejects(s.send('late'), /dialogue session closed/);
});

test('history is complete, snapshots and memory store are isolated, save errors are swallowed', async () => {
  const store = new InMemoryDialogueStateStore();

  let saves = 0;

  const s = await DialogueSession.open({
    caller: testCallOptions({
      caller: { sessionId: 's', userId: 'test-user', isAdmin: false },
    }).caller,
    id: 's',

    store: {
      load: (id) => store.load(id),

      delete: (id) => store.delete(id),

      async save() {
        saves++;

        throw new Error('offline');
      },
    },

    board: { workers: new Map() },

    planner: {
      async process() {
        return { ok: true, value: { content: 'ok' } };
      },
    },
  });

  for (let i = 0; i < 110; i++) await s.send(String(i));

  assert.equal(s.snapshot().conversation.length, 221);

  assert.equal(saves, 110);

  const history = s.snapshot().conversation;

  assert.equal(history[0].role, 'user');

  assert.ok(!String(history[0].content).startsWith('[actions]'));

  for (let i = 1; i < history.length; i++)
    assert.notEqual(history[i].role, history[i - 1].role);

  const snapshot = s.snapshot();

  snapshot.conversation.length = 0;

  assert.equal(s.snapshot().conversation.length, 221);

  await store.save('copy', s.snapshot());

  const loaded = await store.load('copy');

  assert.ok(loaded);

  loaded.pending.push({ id: 'x', text: 'x', trigger: 'event', createdAt: 0 });

  assert.deepEqual((await store.load('copy'))?.pending, []);

  await s.close();
});

test('complete history preserves user action prefixes and restores isolated action markers', async () => {
  const store = new InMemoryDialogueStateStore();
  const options = {
    caller: { sessionId: 'action-prefix', userId: 'test-user', isAdmin: false },
    id: 'action-prefix',
    store,
    board: { workers: new Map() },
    planner: {
      async process() {
        return { ok: true as const, value: { content: 'ok' } };
      },
    },
  };
  const session = await DialogueSession.open(options);
  for (let i = 0; i < 110; i++) await session.send(`[actions] user ${i}`);
  const snapshot = session.snapshot();
  assert.equal(snapshot.conversation.length, 221);
  assert.equal(snapshot.conversation[0].content, '[actions] user 0');
  assert.ok(snapshot.conversationLeadingActions?.includes(220));
  assert.ok(snapshot.conversationLeadingActions);
  snapshot.conversationLeadingActions.length = 0;
  assert.ok(session.snapshot().conversationLeadingActions?.includes(220));

  const restored = await DialogueSession.open(options);
  await restored.send('[actions] user 110');
  const history = restored.snapshot().conversation;
  assert.equal(history.length, 223);
  assert.equal(history[0].content, '[actions] user 0');
  assert.equal(history.at(-3)?.content, '[actions] none\n[actions] user 110');
  await restored.close();
  await session.close();
});

test('plan tool state is injected before the last input, survives trimming and restore, and is never conversation history', async () => {
  const store = new InMemoryDialogueStateStore();

  const inputs: Message[][] = [];

  const options = {
    caller: { sessionId: 'plan', userId: 'test-user', isAdmin: false },
    id: 'plan',
    now: () => 0,

    store,

    board: { workers: new Map() },

    planner: {
      async process(messages: Message[]) {
        inputs.push(messages);

        if (inputs.length === 1)
          await tools.callTool('plan_update', { plan: 'remember this' });

        return { ok: true as const, value: { content: 'ok' } };
      },
    },
  };

  const s = await DialogueSession.open(options);

  await s.send('set');

  assert.equal(
    inputs[0].at(-1)?.content,
    '[request time] 1970-01-01 00:00 +00:00 (UTC)\n[plan] status: active\nnone\n\n## Current Request\nset',
  );

  for (let i = 0; i < 105; i++) await s.send(`next ${i}`);

  for (const input of inputs.slice(1)) {
    assert.match(
      String(input.at(-1)?.content),
      /\[plan\] status: active\nremember this/,
    );
  }

  assert.ok(
    s

      .snapshot()

      .conversation.every((m) => !String(m.content).includes('[plan]')),
  );

  const restored = await DialogueSession.open(options);

  await restored.send('restored');

  assert.match(
    String(inputs.at(-1)?.at(-1)?.content),

    /\[plan\] status: active\nremember this/,
  );

  await restored.close();

  await s.close();
});

test('draining pending persists an acknowledgement after an in-flight save without concurrent writes', async () => {
  const backing = new InMemoryDialogueStateStore();

  const entered = deferred();

  const release = deferred();

  let saving = false;

  let saves = 0;

  await backing.save('ack', {
    conversation: [],

    tasks: [],

    savedAt: 0,

    pending: [{ id: 'p', text: 'delivered', trigger: 'event', createdAt: 0 }],
  });

  const options = {
    caller: { sessionId: 'ack', userId: 'test-user', isAdmin: false },
    id: 'ack',

    board: { workers: new Map() },

    store: {
      load: (id: string) => backing.load(id),

      delete: (id: string) => backing.delete(id),

      async save(
        id: string,

        state: import('@mcp-abap-adt/llm-agent').DialogueState,
      ) {
        assert.equal(saving, false, 'saves must be serialized');

        saving = true;

        if (++saves === 1) {
          entered.resolve();

          await release.promise;
        }

        await backing.save(id, state);

        saving = false;
      },
    },

    planner: {
      async process() {
        return { ok: true as const, value: { content: 'ok' } };
      },
    },
  };

  const s = await DialogueSession.open(options);

  const sent = s.send('save');

  await entered.promise;

  assert.equal(s.takePending().length, 1);

  release.resolve();

  await sent;

  await tick();

  assert.equal(saves, 2);

  const reopened = await DialogueSession.open(options);

  assert.deepEqual(reopened.takePending(), []);

  await reopened.close();

  await s.close();
});

test('draining pending saves even without another turn and swallows save failure', async () => {
  const store = new InMemoryDialogueStateStore();

  await store.save('drain', {
    conversation: [],

    tasks: [],

    savedAt: 0,

    pending: [{ id: 'p', text: 'p', trigger: 'event', createdAt: 0 }],
  });

  const options = {
    caller: { sessionId: 'drain', userId: 'test-user', isAdmin: false },
    id: 'drain',

    store,

    board: { workers: new Map() },

    planner: {
      async process() {
        return { ok: true as const, value: { content: 'ok' } };
      },
    },
  };

  const s = await DialogueSession.open(options);

  assert.equal(s.takePending().length, 1);

  await tick();

  const reopened = await DialogueSession.open(options);

  assert.deepEqual(reopened.takePending(), []);

  let warnings = 0;

  await store.save('failed-drain', {
    ...s.snapshot(),

    pending: [{ id: 'failed-ack', text: 'p', trigger: 'event', createdAt: 0 }],
  });

  const failing = await DialogueSession.open({
    ...options,

    id: 'failed-drain',
    caller: { sessionId: 'failed-drain', userId: 'test-user', isAdmin: false },

    logger: {
      warn() {
        warnings++;
      },
    },

    store: {
      ...options.store,

      load: (id) => store.load(id),

      delete: (id) => store.delete(id),

      async save() {
        throw new Error('offline');
      },
    },
  });

  assert.equal(failing.takePending().length, 1);

  await tick();

  assert.equal(warnings, 1);

  await Promise.all([s.close(), reopened.close(), failing.close()]);
});

test('close stops and settles a task delegated by an already in-flight turn without an event turn', async () => {
  const entered = deferred();

  const delegate = deferred();

  const started = deferred();

  const stopped = deferred();

  const settle = deferred();

  let calls = 0;

  let closed = false;

  const s = await DialogueSession.open({
    caller: testCallOptions({
      caller: {
        sessionId: 'close-delegate',
        userId: 'test-user',
        isAdmin: false,
      },
    }).caller,
    id: 'close-delegate',

    board: {
      workers: new Map([
        [
          'w',

          {
            name: 'w',

            capabilities: { contextPolicy: 'optional' },

            async run(input) {
              input.stopSignal?.addEventListener('abort', () =>
                stopped.resolve(),
              );

              started.resolve();

              await settle.promise;

              return { output: 'partial', status: 'complete', stopped: true };
            },
          },
        ],
      ]),
    },

    planner: {
      async process() {
        calls++;

        entered.resolve();

        await delegate.promise;

        await tools.callTool('delegate_task', { worker: 'w', goal: 'late' });

        await started.promise;

        return { ok: true, value: { content: 'delegated' } };
      },
    },
  });

  const sent = s.send('go');

  await entered.promise;

  const closing = s.close().then(() => {
    closed = true;
  });

  delegate.resolve();

  await stopped.promise;

  assert.equal(closed, false);

  settle.resolve();

  await Promise.all([sent, closing]);

  await tick();

  assert.equal(s.snapshot().tasks[0].state, 'stopped');

  assert.equal(calls, 1);

  assert.deepEqual(s.takePending(), []);
});

test('open restores queued tasks as interrupted and explains them on the next turn without rerunning', async () => {
  const store = new InMemoryDialogueStateStore();

  await store.save('queued', {
    conversation: [],

    pending: [],

    savedAt: 0,

    tasks: [
      {
        id: 't7',

        worker: 'w',

        goal: 'queued goal',

        state: 'queued',

        createdAt: 0,
      },
    ],
  });

  let runs = 0;

  const s = await DialogueSession.open({
    caller: testCallOptions({
      caller: { sessionId: 'queued', userId: 'test-user', isAdmin: false },
    }).caller,
    id: 'queued',

    store,

    board: {
      workers: new Map([
        [
          'w',

          {
            name: 'w',

            capabilities: { contextPolicy: 'optional' },

            async run() {
              runs++;

              return { output: 'unexpected' };
            },
          },
        ],
      ]),
    },

    planner: {
      async process(input) {
        assert.match(
          String(input.at(-1)?.content),

          /\[restart\] interrupted tasks: t7/,
        );

        return { ok: true, value: { content: 'checking' } };
      },
    },
  });

  assert.equal(s.snapshot().tasks[0].state, 'interrupted');

  await s.send('continue');

  assert.equal(runs, 0);

  await s.close();
});

test('legacy unlinked tasks do not introduce a separate tasks view', async () => {
  const store = new InMemoryDialogueStateStore();

  await store.save('board', {
    conversation: [],

    pending: [],

    savedAt: 0,

    tasks: Array.from({ length: 32 }, (_, i) => ({
      id: `t${i + 1}`,

      worker: 'w',

      state: 'done' as const,

      goal: `goal\n${'x'.repeat(100)}`,

      createdAt: i,
    })),
  });

  const s = await DialogueSession.open({
    caller: testCallOptions({
      caller: { sessionId: 'board', userId: 'test-user', isAdmin: false },
    }).caller,
    id: 'board',
    now: () => 0,

    store,

    board: { workers: new Map() },

    planner: {
      async process(messages) {
        const note = String(messages.at(-1)?.content);

        assert.equal(
          note,
          '[request time] 1970-01-01 00:00 +00:00 (UTC)\n[plan] status: active\nnone\n\n## Current Request\nboard',
        );

        return { ok: true, value: { content: 'ok' } };
      },
    },
  });

  await s.send('board');

  await s.close();
});

test('content waits for acceptance while progress stays live; failed drafts never stream', async () => {
  const emitted: import('@mcp-abap-adt/llm-agent').StreamChunk[] = [];
  let fail = true;
  const s = await DialogueSession.open({
    caller: testCallOptions({
      caller: { sessionId: 'stream', userId: 'test-user', isAdmin: false },
    }).caller,
    id: 'stream',
    board: { workers: new Map() },
    planner: {
      async process(_messages, opts) {
        opts.onPartial?.({
          kind: 'content',
          delta: fail ? 'rejected' : 'accepted',
        });
        assert.ok(!emitted.some((chunk) => chunk.kind === 'content'));
        opts.onPartial?.({
          kind: 'stepper-done',
          source: { stepperId: 's', name: 'test' },
          ok: true,
        });
        assert.equal(emitted.at(-1)?.kind, 'stepper-done');
        if (fail) return { ok: false, error: new Error('failed draft') };
        return { ok: true, value: { content: 'accepted' } };
      },
    },
  });
  await assert.rejects(
    s.send('go', { onPartial: (chunk) => emitted.push(chunk) }),
    /failed draft/,
  );
  fail = false;
  assert.equal(
    (await s.send('retry', { onPartial: (chunk) => emitted.push(chunk) })).text,
    'accepted',
  );
  assert.deepEqual(
    emitted
      .filter((chunk) => chunk.kind === 'content')
      .map((chunk) => chunk.delta),
    ['accepted'],
  );
  await s.close();
});

for (const status of [undefined, 'active', 'waiting_user', 'done'] as const) {
  test(`legacy status ${status} restores and new user activates the note plan`, async () => {
    const store = new InMemoryDialogueStateStore();
    await store.save('status', {
      conversation: [
        { role: 'user', content: 'legacy' },
        { role: 'assistant', content: 'reply' },
        { role: 'user', content: 'legacy note' },
        { role: 'user', content: 'adjacent' },
      ],
      plan: 'next',
      ...(status ? { planStatus: status } : {}),
      tasks: [],
      pending: [],
      savedAt: 0,
    });
    const work = deferred<{ output: string }>();
    const inputs: Message[][] = [];
    const warnings: string[] = [];
    const s = await DialogueSession.open({
      caller: testCallOptions({
        caller: { sessionId: 'status', userId: 'test-user', isAdmin: false },
      }).caller,
      id: 'status',
      ...(status === 'done' ? { plannerContext: 'conversation' as const } : {}),
      store,
      logger: { warn: (message) => warnings.push(message) },
      board: {
        workers: new Map([
          [
            'w',
            {
              name: 'w',
              capabilities: { contextPolicy: 'optional' },
              run: () => work.promise,
            },
          ],
        ]),
      },
      planner: {
        async process(messages) {
          inputs.push(messages);
          for (let i = 1; i < messages.length; i++)
            assert.notEqual(messages[i].role, messages[i - 1].role);
          if (inputs.length === 1)
            await tools.callTool('delegate_task', { worker: 'w', goal: 'go' });
          return { ok: true, value: { content: 'NO_MESSAGE t999 secret' } };
        },
      },
    });
    assert.equal(s.snapshot().planStatus, status ?? 'active');
    assert.equal(
      (s.snapshot().plan as import('@mcp-abap-adt/llm-agent').DialoguePlan)
        .note,
      'next',
    );
    await s.send('go');
    assert.equal(inputs.length, 1);
    assert.equal(s.snapshot().planStatus, 'active');
    work.resolve({ output: 'done' });
    await tick();
    await tick();
    assert.equal(inputs.length, 2);
    assert.equal(warnings.length, 0);
    assert.ok(
      warnings.every(
        (warning) => !warning.includes('secret') && !warning.includes('t999'),
      ),
    );
    assert.equal((await store.load('status'))?.planStatus, 'active');
    await s.close();
  });
}

test('prepared context resets a restored completed batch plan for unrelated work', async () => {
  const store = new InMemoryDialogueStateStore();
  await store.save('legacy-batch', {
    conversation: [{ role: 'user', content: 'old batch' }],
    plan: {
      version: 1,
      status: 'done',
      steps: [
        {
          id: 'old',
          goal: 'old batch',
          items: ['first', 'second'],
          state: 'done',
          taskIds: [],
          dependsOn: [],
        },
      ],
    },
    tasks: [],
    pending: [],
    savedAt: 0,
  });
  const s = await DialogueSession.open({
    caller: testCallOptions({
      caller: {
        sessionId: 'legacy-batch',
        userId: 'test-user',
        isAdmin: false,
      },
    }).caller,
    id: 'legacy-batch',
    store,
    maxCorrections: 0,
    board: { workers: new Map() },
    planner: {
      async process() {
        assert.equal(s.snapshot().plan, undefined);
        const result = await tools.callTool('plan_update', {
          steps: [{ id: 'new', goal: 'unrelated work' }],
        });
        assert.ok(result.ok, JSON.stringify(result));
        assert.ok(!result.value.isError, JSON.stringify(result.value));
        return { ok: true, value: { content: 'new work accepted' } };
      },
    },
  });
  try {
    await s.send('unrelated work');
    const state = s.snapshot();
    assert.equal(state.requests?.length, 2);
    assert.equal(state.requests?.[0].legacy, true);
    assert.equal(state.requests?.[1].id, 'r2');
    assert.equal(
      (state.plan as import('@mcp-abap-adt/llm-agent').DialoguePlan).steps[0]
        .id,
      'new',
    );
  } finally {
    await s.close();
  }
});

test('task completion preserves a pending question and a queued answer grants consent in the same request', async () => {
  const work = deferred<{ output: string }>();
  const entered = deferred();
  const release = deferred();
  let calls = 0;
  const question = 'May I change the scope?';
  const s = await DialogueSession.open({
    caller: testCallOptions({
      caller: {
        sessionId: 'waiting-answer',
        userId: 'test-user',
        isAdmin: false,
      },
    }).caller,
    id: 'waiting-answer',
    maxCorrections: 0,
    board: {
      workers: new Map([
        [
          'w',
          {
            name: 'w',
            capabilities: { contextPolicy: 'optional' },
            run: () => work.promise,
          },
        ],
      ]),
    },
    planner: {
      async process() {
        calls++;
        if (calls === 1) {
          const steps = [{ id: 'work', goal: 'work' }];
          assert.ok(
            !toolValue(await tools.callTool('plan_update', { steps })).isError,
          );
          assert.ok(
            !toolValue(
              await tools.callTool('delegate_task', {
                worker: 'w',
                goal: 'work',
                step_id: 'work',
              }),
            ).isError,
          );
          assert.ok(
            !toolValue(
              await tools.callTool('plan_update', {
                steps,
                status: 'waiting_user',
                question,
              }),
            ).isError,
          );
          entered.resolve();
          await release.promise;
          return { ok: true, value: { content: question } };
        }
        if (calls === 2) {
          const state = s.snapshot();
          const plan =
            state.plan as import('@mcp-abap-adt/llm-agent').DialoguePlan;
          assert.equal(plan.scopeConsent, true);
          assert.equal(plan.status, 'active');
          assert.equal(plan.question, undefined);
          assert.equal(state.requests?.length, 1);
          assert.equal(state.requests?.[0].id, 'r1');
          assert.ok(!state.requests?.[0].closedAt);
        }
        return { ok: true, value: { content: 'NO_MESSAGE' } };
      },
    },
  });
  try {
    const first = s.send('start work');
    await entered.promise;
    work.resolve({ output: 'done' });
    await tick();
    const plan = s.snapshot()
      .plan as import('@mcp-abap-adt/llm-agent').DialoguePlan;
    assert.equal(plan.steps[0].state, 'done');
    assert.equal(plan.status, 'waiting_user');
    assert.equal(plan.question, question);
    const answer = s.send('yes');
    release.resolve();
    await first;
    await answer;
    assert.ok(calls >= 2);
    assert.equal(s.snapshot().requests?.length, 1);
  } finally {
    release.resolve();
    work.resolve({ output: 'done' });
    await s.close();
  }
});

for (const maxCorrections of [0, 1, 2]) {
  test(`idle bound ${maxCorrections} and silent replies do not imply completion`, async () => {
    const work = deferred<{ output: string }>();
    let calls = 0;
    const s = await DialogueSession.open({
      caller: testCallOptions({
        caller: { sessionId: 'bound', userId: 'test-user', isAdmin: false },
      }).caller,
      id: 'bound',
      maxCorrections,
      board: {
        workers: new Map([
          [
            'w',
            {
              name: 'w',
              capabilities: { contextPolicy: 'optional' },
              run: () => work.promise,
            },
          ],
        ]),
      },
      planner: {
        async process() {
          if (++calls === 1) {
            await tools.callTool('plan_update', { plan: '' });
            await tools.callTool('delegate_task', {
              worker: 'w',
              goal: 'first',
            });
          }
          return { ok: true, value: { content: 'NO_MESSAGE' } };
        },
      },
    });
    await s.send('go');
    work.resolve({ output: 'done' });
    await tick();
    await tick();
    assert.equal(calls, 2);
    await s.close();
  });
}

test('correction consumes new events, preserves whole-turn actions and counts earlier starts', async () => {
  const first = deferred<{ output: string }>();
  const second = deferred<{ output: string }>();
  const third = deferred<{ output: string }>();
  let runs = 0;
  let calls = 0;
  const inputs: Message[][] = [];
  const s = await DialogueSession.open({
    caller: testCallOptions({
      caller: { sessionId: 'events', userId: 'test-user', isAdmin: false },
    }).caller,
    id: 'events',
    board: {
      workers: new Map([
        [
          'w',
          {
            name: 'w',
            capabilities: { contextPolicy: 'optional' },
            run: () => [first, second, third][runs++].promise,
          },
        ],
      ]),
    },
    planner: {
      async process(messages) {
        inputs.push(messages);
        calls++;
        if (calls === 1) {
          await tools.callTool('plan_update', { plan: 'steps' });
          await tools.callTool('delegate_task', { worker: 'w', goal: 'first' });
          await tools.callTool('delegate_task', {
            worker: 'w',
            goal: 'second',
          });
        } else if (calls === 2) {
          await tools.callTool('plan_update', { plan: 'continue' });
          second.resolve({ output: 'second result' });
          await tick();
        } else if (calls === 3) {
          const note = String(messages.at(-1)?.content);
          assert.match(note, /\[check\]/);
          assert.match(note, /task t2 \(w\) done: second/);
          assert.match(note, /summary: second result/);
          assert.match(note, /\[actions\] plan updated/);
          await tools.callTool('delegate_task', { worker: 'w', goal: 'third' });
          third.resolve({ output: 'third result' });
          await tick();
        } else {
          await tools.callTool('plan_update', {
            plan: 'complete',
            status: 'done',
          });
        }
        return {
          ok: true,
          value: { content: calls === 2 ? 'draft' : 'accepted' },
        };
      },
    },
  });
  await s.send('go');
  first.resolve({ output: 'first result' });
  await tick();
  await tick();
  await tick();
  assert.equal(calls, 4); // The third task's outcome gets its own event turn, never another correction.
  assert.ok(
    !inputs
      .slice(3)
      .some((messages) =>
        String(messages.at(-1)?.content).includes('task t2 (w) done:'),
      ),
  );
  assert.ok(
    s
      .snapshot()
      .conversation.some((message) =>
        String(message.content).includes(
          '[actions] plan updated, started t3 (w)',
        ),
      ),
  );
  assert.deepEqual(
    s.takePending().map((message) => message.text),
    ['accepted', 'accepted'],
  );
  assert.equal(runs, 3);
  await s.close();
});

for (const mode of [
  'success',
  'running',
  'pending',
  'check-pending',
  'check-failed',
  'check-passed',
  'other-request',
  'restart',
  'wait',
] as const)
  test(`deliver validates ownership and completion, replaces streamed prose: ${mode}`, async () => {
    const store = new InMemoryDialogueStateStore();
    const rag = new InMemoryRag();
    const output = 'Exact [document]\n  whitespace\n';
    await store.save('delivery', {
      requests: [
        {
          id: 'r1',
          openedAt: 0,
          text: 'request',
          transcript: [{ role: 'user', content: 'request' }],
        },
      ],
      requestSeq: 1,
      conversation: [{ role: 'user', content: 'request' }],
      tasks: [
        {
          id: 't1',
          worker: 'w',
          goal: 'document',
          state: mode === 'running' ? 'running' : 'done',
          output,
          createdAt: 0,
        },
      ],
      taskRequests: { t1: mode === 'other-request' ? 'old' : 'r1' },
      taskSteps: { t1: 'step' },
      plan: {
        version: 1,
        status: 'active',
        steps: [
          {
            id: 'step',
            goal: 'document',
            state: mode === 'pending' ? 'pending' : 'done',
            taskIds: ['t1'],
            workTaskId: 't1',
            successfulWorkTaskId: 't1',
          },
          ...(mode.startsWith('check-')
            ? [
                {
                  id: 'verify',
                  goal: 'Verify',
                  worker: 'audit',
                  result: 'verdict' as const,
                  dependsOn: ['step'],
                  checkedTaskIds: { step: 't1' },
                  state:
                    mode === 'check-passed'
                      ? ('done' as const)
                      : mode === 'check-failed'
                        ? ('failed' as const)
                        : ('pending' as const),
                  verdict:
                    mode === 'check-passed'
                      ? ('pass' as const)
                      : mode === 'check-failed'
                        ? ('fail' as const)
                        : undefined,
                  taskIds: [],
                },
              ]
            : []),
        ],
      },
      pending: [],
      savedAt: 0,
    });
    let calls = 0;
    const partials: string[] = [];
    const session = await DialogueSession.open({
      caller: testCallOptions({
        caller: { sessionId: 'delivery', userId: 'test-user', isAdmin: false },
      }).caller,
      id: 'delivery',
      plannerMemory: {
        rag,
        queryEmbedder: {
          async embedQuery() {
            return { vector: [1] };
          },
        },
        documentEmbedder: {
          async embedDocument() {
            return { vector: [1] };
          },
        },
      },
      store,
      maxCorrections: 0,
      board: { workers: new Map() },
      planner: {
        async process(_messages, opts) {
          calls++;
          if (mode === 'restart' && calls === 1) {
            await tools.callTool('new_request', {});
            return { ok: true, value: { content: 'discarded restart prose' } };
          }
          opts.onPartial?.({ kind: 'content', delta: 'invented prose' });
          const result = await tools.callTool('deliver', {
            task_id: 't1',
            note: 'Here',
          });
          assert.ok(result.ok);
          const allowed =
            mode === 'success' || mode === 'check-passed' || mode === 'wait';
          assert.equal(result.value.isError === true, !allowed);
          if (allowed) {
            const duplicate = await tools.callTool('deliver', {
              task_id: 't1',
            });
            assert.ok(duplicate.ok && !duplicate.value.isError);
            assert.match(
              JSON.stringify(duplicate.value.content),
              /already delivered/,
            );
          }
          if (mode === 'wait') {
            // No active tasks: status reads leave the delivered result intact.
            await tools.callTool('list_tasks', {});
            await tools.callTool('list_tasks', {});
          }
          opts.onPartial?.({ kind: 'content', delta: 'more invented prose' });
          return { ok: true, value: { content: 'invented final answer' } };
        },
      },
    });
    try {
      const reply = await session.send('continue', {
        onPartial(chunk) {
          if (chunk.kind === 'content') partials.push(chunk.delta);
        },
      });
      if (mode === 'success' || mode === 'check-passed' || mode === 'wait') {
        assert.equal(reply.text, `Here\n\n${output}`);
        assert.deepEqual(partials, [reply.text]);
        const delivered = session
          .snapshot()
          .requests?.flatMap((request) => request.transcript ?? [])
          .find((message) =>
            message.plannerReference?.includes('[delivered]'),
          )?.plannerReference;
        assert.ok(delivered);
        assert.match(
          delivered,
          /\[delivered\] task t1 \(w\) done; kind: report; summary:/,
        );
        assert.match(
          delivered,
          /; chars: \d+; result: not stored; goal: document/,
        );
        assert.ok(!delivered.includes('get_task'));
        assert.ok(
          session
            .snapshot()
            .conversation.some(
              (message) =>
                message.role === 'assistant' && message.content === reply.text,
            ),
        );
      }
      if (mode === 'restart') assert.equal(calls, 2);
    } finally {
      await session.close();
    }
  });

test('task events inject complete notices without get_task hints', async () => {
  const output = `${'large result '.repeat(3000)}END`;
  const reported = deferred();
  const seen: string[] = [];
  let calls = 0;
  const session = await DialogueSession.open({
    caller: testCallOptions({
      caller: { sessionId: 'once', userId: 'test-user', isAdmin: false },
    }).caller,
    id: 'once',
    maxCorrections: 0,
    board: {
      workers: new Map([
        [
          'w',
          {
            name: 'w',
            capabilities: { contextPolicy: 'optional' },
            async run() {
              return { output };
            },
          },
        ],
      ]),
    },
    planner: {
      async process(messages) {
        calls++;
        seen.push(messages.map((message) => message.content).join('\n'));
        if (calls === 1) {
          await tools.callTool('delegate_task', {
            worker: 'w',
            goal: 'document',
          });
        } else if (calls === 2) {
          assert.ok(seen[1].includes(output));
          assert.equal(seen[1].split('summary:').length - 1, 1);
          assert.match(seen[1], /chars: 39003/);
          assert.doesNotMatch(seen[1], /truncated, 39003 chars/);
          reported.resolve();
        } else {
          assert.ok(!seen.at(-1)?.includes(output));
          const result = await tools.callTool('get_task', {
            task_id: 't1',
          });
          assert.ok(result.ok);
          assert.ok(JSON.stringify(result.value).includes('END'));
          assert.ok(!seen[1].includes('use get_task to read output'));
        }
        return { ok: true, value: { content: 'NO_MESSAGE' } };
      },
    },
  });
  try {
    await session.send('document');
    await reported.promise;
    await session.send('follow up');
  } finally {
    await session.close();
  }
});

test('delivery after new_request indexes the notice in memory', async () => {
  const rag = new InMemoryRag();
  let calls = 0;
  const session = await DialogueSession.open({
    caller: testCallOptions({
      caller: {
        sessionId: 'restart-delivery',
        userId: 'test-user',
        isAdmin: false,
      },
    }).caller,
    id: 'restart-delivery',
    maxCorrections: 0,
    plannerMemory: {
      rag,
      queryEmbedder: {
        async embedQuery() {
          return { vector: [1] };
        },
      },
      documentEmbedder: {
        async embedDocument() {
          return { vector: [1] };
        },
      },
    },
    board: {
      workers: new Map([
        [
          'w',
          {
            name: 'w',
            capabilities: { contextPolicy: 'optional' },
            async run() {
              return { output: 'Verbatim\n  output' };
            },
          },
        ],
      ]),
    },
    planner: {
      async process(_messages, opts) {
        if (++calls > 2) return { ok: true, value: { content: 'NO_MESSAGE' } };
        if (calls === 1) {
          await tools.callTool('new_request', {});
          return { ok: true, value: { content: 'discard' } };
        }
        const delegated = await tools.callTool('delegate_task', {
          worker: 'w',
          goal: 'answer',
        });
        assert.ok(delegated.ok && !delegated.value.isError);
        await tick();
        opts.onPartial?.({ kind: 'content', delta: 'discard' });
        const result = await tools.callTool('deliver', { task_id: 't1' });
        assert.ok(result.ok && !result.value.isError);
        return { ok: true, value: { content: 'discard' } };
      },
    },
  });
  // Completion events may trigger another planner turn; isolate the reply under test.
  const reply = await session.send('new work');
  await session.close();
  assert.equal(reply.text, 'Verbatim\n  output');
  const indexed = await rag.getById(
    `planner:restart-delivery:planner-reply:${reply.id}:0`,
  );
  assert.ok(indexed.ok);
  assert.equal(
    indexed.value?.text,
    `[delivered] ${taskNotice(session.snapshot().tasks[0])}`,
  );
});

test('deliver survives wait-mode cancellation with another task running', async () => {
  const store = new InMemoryDialogueStateStore();
  await store.save('wait-delivery', {
    requests: [
      {
        id: 'r1',
        openedAt: 0,
        text: 'request',
        transcript: [{ role: 'user', content: 'request' }],
      },
    ],
    requestSeq: 1,
    conversation: [],
    tasks: [
      {
        id: 't1',
        worker: 'w',
        goal: 'answer',
        state: 'done',
        output: '  exact\n',
        createdAt: 0,
      },
    ],
    taskRequests: { t1: 'r1' },
    pending: [],
    savedAt: 0,
  });
  const session = await DialogueSession.open({
    caller: testCallOptions({
      caller: {
        sessionId: 'wait-delivery',
        userId: 'test-user',
        isAdmin: false,
      },
    }).caller,
    id: 'wait-delivery',
    store,
    maxCorrections: 0,
    hardStopAfterMs: 0,
    board: {
      workers: new Map([
        [
          'w',
          {
            name: 'w',
            capabilities: { contextPolicy: 'optional' },
            run: () =>
              new Promise<import('@mcp-abap-adt/llm-agent').ISubAgentResult>(
                () => {},
              ),
          },
        ],
      ]),
    },
    planner: {
      async process(_messages, opts) {
        await tools.callTool('delegate_task', {
          worker: 'w',
          goal: 'background',
        });
        const delivered = await tools.callTool('deliver', { task_id: 't1' });
        assert.ok(delivered.ok && !delivered.value.isError);
        await tools.callTool('list_tasks', {});
        await tools.callTool('list_tasks', {});
        assert.ok(opts.stopSignal?.aborted);
        throw new Error('planner stopped while waiting');
      },
    },
  });
  try {
    assert.equal((await session.send('continue')).text, '  exact\n');
  } finally {
    await session.close();
  }
});

for (const mode of [
  'record',
  'read-error',
  'read-throw',
  'read-retry',
  'no-store',
  'no-ref',
] as const) {
  test(`delivery from results: ${mode}`, async () => {
    const state = new InMemoryDialogueStateStore();
    const rag = new InMemoryRag();
    const full = `${'R'.repeat(69_997)}END`;
    const output = full.slice(0, 60_000);
    const ref = {
      collection: 'task-results',
      record: 't1',
      chars: full.length,
    };
    await state.save('record-delivery', {
      requests: [{ id: 'r1', openedAt: 0, text: 'request', transcript: [] }],
      requestSeq: 1,
      conversation: [],
      tasks: [
        {
          id: 't1',
          worker: 'w',
          goal: 'document',
          state: 'done',
          output,
          summary: 'Compact summary',
          createdAt: 0,
          ...(mode === 'no-ref' ? {} : { resultRef: ref }),
        },
      ],
      taskRequests: { t1: 'r1' },
      pending: [],
      savedAt: 0,
    });
    const controller = new AbortController();
    let reads = 0;
    let retry = false;
    const session = await DialogueSession.open({
      caller: testCallOptions({
        caller: {
          sessionId: 'record-delivery',
          userId: 'test-user',
          isAdmin: false,
        },
      }).caller,
      id: 'record-delivery',
      store: state,
      maxCorrections: 0,
      plannerMemory: {
        rag,
        queryEmbedder: {
          async embedQuery() {
            return { vector: [1] };
          },
        },
        documentEmbedder: {
          async embedDocument() {
            return { vector: [1] };
          },
        },
      },
      ...(mode === 'no-store'
        ? {}
        : {
            resultStore: {
              async put() {
                return { ok: true as const, value: ref };
              },
              async read(actual, options) {
                reads++;
                assert.deepEqual(actual, ref);
                assert.equal(options?.signal, controller.signal);
                if (!retry && mode === 'read-throw')
                  throw new Error('backend disconnected');
                if (!retry && (mode === 'read-error' || mode === 'read-retry'))
                  return {
                    ok: false as const,
                    error: {
                      code: 'unavailable' as const,
                      message: 'backend disconnected',
                    },
                  };
                return { ok: true as const, value: full };
              },
            },
          }),
      board: { workers: new Map() },
      planner: {
        async process() {
          const result = await tools.callTool('deliver', {
            task_id: 't1',
            note: 'Here',
          });
          assert.ok(result.ok);
          if (
            !retry &&
            (mode === 'read-error' ||
              mode === 'read-throw' ||
              mode === 'read-retry')
          ) {
            assert.ok(result.value.isError);
            assert.match(
              JSON.stringify(result.value),
              /task t1.*storage.*backend disconnected/,
            );
            if (mode !== 'read-retry')
              return { ok: true, value: { content: 'Storage unavailable' } };
            retry = true;
            const retried = await tools.callTool('deliver', {
              task_id: 't1',
              note: 'Here',
            });
            assert.ok(retried.ok && !retried.value.isError);
            return { ok: true, value: { content: 'discard' } };
          }
          assert.ok(!result.value.isError);
          return { ok: true, value: { content: 'discard' } };
        },
      },
    });
    try {
      const reply = await session.send('continue', {
        signal: controller.signal,
      });
      if (mode === 'read-error' || mode === 'read-throw') {
        assert.equal(reply.text, 'Storage unavailable');
        assert.ok(
          !JSON.stringify(session.snapshot().requests).includes('[delivered]'),
        );
        assert.deepEqual(session.takePending(), []);
      } else {
        assert.equal(
          reply.text,
          `Here\n\n${mode === 'record' || mode === 'read-retry' ? full : output}`,
        );
      }
      await session.close();
      const indexed = await rag.getById(
        `planner:record-delivery:planner-reply:${reply.id}:0`,
      );
      assert.ok(indexed.ok && indexed.value);
      if (mode !== 'read-error' && mode !== 'read-throw') {
        assert.equal(
          indexed.value.text,
          `Here\n\n[delivered] ${taskNotice(session.snapshot().tasks[0])}`,
        );
        assert.ok(!indexed.value.text.includes('R'.repeat(1000)));
      }
      assert.equal(
        reads,
        mode === 'no-store' || mode === 'no-ref'
          ? 0
          : mode === 'read-retry'
            ? 2
            : 1,
      );
    } finally {
      await session.close();
    }
  });
}

for (const restore of [false, true]) {
  test(`failed planner turn allows delivery retry (restore: ${restore})`, async () => {
    const store = new InMemoryDialogueStateStore();
    const output = 'Unique t1 output after failed delivery';
    await store.save('failed-delivery', {
      requests: [{ id: 'r1', openedAt: 0, text: 'request' }],
      requestSeq: 1,
      conversation: [],
      tasks: [
        {
          id: 't1',
          worker: 'w',
          goal: 'Report',
          state: 'done',
          output,
          createdAt: 0,
        },
      ],
      taskRequests: { t1: 'r1' },
      pending: [],
      savedAt: 0,
    });
    let fail = true;
    const open = () =>
      DialogueSession.open({
        caller: testCallOptions({
          caller: {
            sessionId: 'failed-delivery',
            userId: 'test-user',
            isAdmin: false,
          },
        }).caller,
        id: 'failed-delivery',
        store,
        board: { workers: new Map() },
        planner: {
          async process() {
            const result = toolValue(
              await tools.callTool('deliver', { task_id: 't1' }),
            );
            assert.ok(!result.isError);
            assert.doesNotMatch(
              JSON.stringify(result.content),
              /already delivered/,
            );
            if (fail)
              return {
                ok: false,
                error: new Error('planner failed after deliver'),
              };
            const duplicate = toolValue(
              await tools.callTool('deliver', { task_id: 't1' }),
            );
            assert.match(
              JSON.stringify(duplicate.content),
              /already delivered/,
            );
            return { ok: true, value: { content: 'NO_MESSAGE' } };
          },
        },
      });
    let session = await open();
    try {
      await assert.rejects(
        session.send('deliver report'),
        /planner failed after deliver/,
      );
      assert.equal(
        session.snapshot().requests?.[0].deliveredTaskIds?.includes('t1') ??
          false,
        false,
      );
      if (restore) {
        const persisted = await store.load('failed-delivery');
        assert.ok(persisted);
        assert.equal(
          persisted.requests?.[0].deliveredTaskIds?.includes('t1') ?? false,
          false,
        );
        await session.close();
        await store.save('failed-delivery', persisted);
        session = await open();
      }
      fail = false;
      const reply = await session.send('retry report');
      assert.equal(reply.text, output);
      assert.deepEqual(session.snapshot().requests?.[0].deliveredTaskIds, [
        't1',
      ]);
    } finally {
      await session.close();
    }
  });
}

test('repeated delivery of the same task across correction calls is emitted once', async () => {
  const store = new InMemoryDialogueStateStore();
  const output = 'Unique t10 report output';
  await store.save('dedupe', {
    requests: [{ id: 'r1', openedAt: 0, text: 'request' }],
    requestSeq: 1,
    conversation: [],
    tasks: [
      {
        id: 't10',
        worker: 'w',
        goal: 'Report',
        state: 'done',
        output,
        createdAt: 0,
      },
    ],
    taskRequests: { t10: 'r1' },
    taskSteps: { t10: 'report' },
    plan: {
      version: 1,
      status: 'active',
      steps: [
        {
          id: 'report',
          goal: 'Report',
          state: 'done',
          taskIds: ['t10'],
          workTaskId: 't10',
          successfulWorkTaskId: 't10',
        },
        {
          id: 'check',
          goal: 'Check',
          result: 'verdict',
          state: 'done',
          dependsOn: ['report'],
          checkedTaskIds: { report: 't10' },
          verdict: 'pass',
          taskIds: [],
        },
        {
          id: 'leftover',
          goal: 'Remaining work',
          state: 'pending',
          taskIds: [],
        },
      ],
    },
    pending: [],
    savedAt: 0,
  });
  let calls = 0;
  let reset = false;
  let resetStarted = false;
  const open = () =>
    DialogueSession.open({
      caller: testCallOptions({
        caller: { sessionId: 'dedupe', userId: 'test-user', isAdmin: false },
      }).caller,
      id: 'dedupe',
      store,
      maxCorrections: 1,
      board: { workers: new Map() },
      planner: {
        async process() {
          if (reset) {
            if (resetStarted)
              return { ok: true, value: { content: 'NO_MESSAGE' } };
            resetStarted = true;
            assert.ok(
              !toolValue(await tools.callTool('new_request', {})).isError,
            );
            const oldTask = toolValue(
              await tools.callTool('deliver', { task_id: 't10' }),
            );
            assert.ok(oldTask.isError);
            assert.match(JSON.stringify(oldTask.content), /does not belong/);
            return { ok: true, value: { content: 'NO_MESSAGE' } };
          }
          calls++;
          const result = toolValue(
            await tools.callTool('deliver', {
              task_id: 't10',
              note: 'Report note',
            }),
          );
          assert.ok(
            !result.isError,
            `${calls}: ${JSON.stringify(result.content)}`,
          );
          if (calls > 1)
            assert.match(JSON.stringify(result.content), /already delivered/);
          return { ok: true, value: { content: 'NO_MESSAGE' } };
        },
      },
    });
  let session = await open();
  try {
    const first = await session.send('continue');
    assert.equal(calls, 2);
    assert.equal(first.text, `Report note\n\n${output}`);
    assert.equal(
      (await session.send('continue again')).text.includes(output),
      false,
    );
    assert.deepEqual(session.snapshot().requests?.[0].deliveredTaskIds, [
      't10',
    ]);
    const persisted = await store.load('dedupe');
    assert.deepEqual(persisted?.requests?.[0].deliveredTaskIds, ['t10']);
    assert.ok(persisted);
    await session.close();
    await store.save('dedupe', persisted);
    session = await open();
    assert.equal(
      (await session.send('continue after restore')).text.includes(output),
      false,
    );
    assert.deepEqual(session.snapshot().requests?.[0].deliveredTaskIds, [
      't10',
    ]);
    reset = true;
    await session.send('start a new request');
    assert.equal(
      session
        .snapshot()
        .requests?.find((request) => request.closedAt === undefined)
        ?.deliveredTaskIds,
      undefined,
    );
  } finally {
    await session.close();
  }
});
