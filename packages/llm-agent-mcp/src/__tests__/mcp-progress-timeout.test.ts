import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { toolRequestOptions } from '../client.js';

/**
 * A tool that reports progress must not hit the request timeout. The SDK
 * sends a progress token only for a request with an onprogress handler, so
 * these run through the real SDK client and server, not a stub.
 */
async function connected(work: (signal: AbortSignal) => Promise<void>) {
  const server = new McpServer({ name: 'progress', version: '1.0.0' });
  server.registerTool('Slow', {}, async (extra) => {
    const token = extra._meta?.progressToken;
    const steps = [100, 180, 260];
    let elapsed = 0;
    for (const [index, at] of steps.entries()) {
      await delay(at - elapsed, undefined, { signal: extra.signal });
      elapsed = at;
      if (token !== undefined)
        await extra.sendNotification({
          method: 'notifications/progress',
          params: { progressToken: token, progress: index + 1 },
        });
    }
    await work(extra.signal);
    await delay(320 - elapsed, undefined, { signal: extra.signal });
    return { content: [{ type: 'text', text: 'done' }] };
  });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '1.0.0' });
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  return { client, close: () => Promise.all([client.close(), server.close()]) };
}

describe('toolRequestOptions — progress extends the request timeout', () => {
  it('answers a tool that reports progress beyond the timeout', async () => {
    const { client, close } = await connected(async () => {});
    try {
      const result = await client.callTool(
        { name: 'Slow', arguments: {} },
        undefined,
        toolRequestOptions('Slow', { timeout: 200 }),
      );
      assert.deepEqual(result.content, [{ type: 'text', text: 'done' }]);
    } finally {
      await close();
    }
  });

  it('still lets the caller abort a call that reports progress', async () => {
    const controller = new AbortController();
    let handlerAborted = false;
    const { client, close } = await connected(async (signal) => {
      signal.addEventListener('abort', () => {
        handlerAborted = true;
      });
      controller.abort();
    });
    try {
      await assert.rejects(
        client.callTool(
          { name: 'Slow', arguments: {} },
          undefined,
          toolRequestOptions('Slow', { timeout: 200 }, controller.signal),
        ),
      );
      await delay(50);
      assert.equal(handlerAborted, true);
    } finally {
      await close();
    }
  });
});
