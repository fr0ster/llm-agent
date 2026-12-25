import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, it } from 'node:test';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { McpClientAdapter } from '../adapter.js';
import { MCPClientWrapper } from '../client.js';

/**
 * A server that changes its tools announces it with
 * `notifications/tools/list_changed`; the adapter must not keep serving the
 * list it cached before. Real SDK server and HTTP transport, no stub.
 */
async function startServer() {
  const mcp = new McpServer({ name: 'changing', version: '1.0.0' });
  mcp.registerTool('First', {}, async () => ({ content: [] }));
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: () => randomUUID(),
  });
  await mcp.connect(transport);
  const http: Server = createServer((req, res) => {
    void transport.handleRequest(req, res);
  });
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  const { port } = http.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    mcp,
    close: async () => {
      await mcp.close();
      http.closeAllConnections();
      await new Promise<void>((resolve) => http.close(() => resolve()));
    },
  };
}

const names = (r: Awaited<ReturnType<McpClientAdapter['listTools']>>) => {
  assert.ok(r.ok);
  return r.value.map((t) => t.name);
};

describe('tools/list_changed', () => {
  it('drops the cached list when the server announces a change', async () => {
    const server = await startServer();
    const wrapper = new MCPClientWrapper({
      transport: 'stream-http',
      url: server.url,
    });
    try {
      await wrapper.connect();
      const adapter = new McpClientAdapter(wrapper);
      assert.deepEqual(names(await adapter.listTools()), ['First']);

      const announced = new Promise<void>((resolve) => {
        const stop = wrapper.onToolsListChanged(() => {
          stop();
          resolve();
        });
      });
      server.mcp.registerTool('Second', {}, async () => ({ content: [] }));
      await announced;

      assert.deepEqual(names(await adapter.listTools()), ['First', 'Second']);
    } finally {
      await wrapper.disconnect();
      await server.close();
    }
  });
});

describe('McpClientAdapter tool cache', () => {
  /** Holds one listTools call open until released; announces changes on demand. */
  class ChangingWrapper extends MCPClientWrapper {
    private readonly listeners = new Set<() => void>();
    private current = [{ name: 'Old' }];
    private release: (() => void) | undefined;
    readonly started: Promise<void>;
    private markStarted: () => void = () => {};

    constructor() {
      super({ transport: 'embedded', listToolsHandler: async () => [] });
      this.started = new Promise<void>((resolve) => {
        this.markStarted = resolve;
      });
    }

    override onToolsListChanged(listener: () => void): () => void {
      this.listeners.add(listener);
      return () => this.listeners.delete(listener);
    }

    override async listTools() {
      const seen = this.current;
      if (this.release === undefined) {
        const held = new Promise<void>((resolve) => {
          this.release = resolve;
        });
        this.markStarted();
        await held;
      }
      return seen;
    }

    change(next: Array<{ name: string }>): void {
      this.current = next;
      for (const listener of this.listeners) listener();
    }

    finish(): void {
      this.release?.();
    }
  }

  it('does not cache a list fetched before a change announced during the fetch', async () => {
    const wrapper = new ChangingWrapper();
    const adapter = new McpClientAdapter(wrapper);
    const inFlight = adapter.listTools();
    await wrapper.started;
    wrapper.change([{ name: 'New' }]);
    wrapper.finish();
    assert.deepEqual(names(await inFlight), ['Old']);
    assert.deepEqual(names(await adapter.listTools()), ['New']);
  });
});
