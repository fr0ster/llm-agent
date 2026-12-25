import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, it } from 'node:test';
import { Server as LowLevelServer } from '@modelcontextprotocol/sdk/server/index.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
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

  it('a list kept from before a failed refresh keeps its old version', async () => {
    const server = await startServer();
    const wrapper = new MCPClientWrapper({
      transport: 'stream-http',
      url: server.url,
    });
    try {
      await wrapper.connect();
      assert.deepEqual(
        await wrapper.listToolsVersioned().then((r) => r.version),
        0,
      );
      const announced = new Promise<void>((resolve) => {
        const stop = wrapper.onToolsListChanged(() => {
          stop();
          resolve();
        });
      });
      server.mcp.registerTool('Second', {}, async () => ({ content: [] }));
      await announced;
      await server.close();

      // The refresh and the reconnect fail; the wrapper falls back to the
      // list it fetched before the change, under that list's version.
      const kept = await wrapper.listToolsVersioned();
      assert.deepEqual(
        kept.tools.map((t) => t.name),
        ['First'],
      );
      assert.equal(kept.version, 0);
      assert.equal(wrapper.getToolsListVersion(), 1);
    } finally {
      await wrapper.disconnect();
    }
  });
});

describe('McpClientAdapter tool cache', () => {
  /** Holds one listTools call open until released; announces changes on demand. */
  class ChangingWrapper extends MCPClientWrapper {
    private version = 0;
    private current = [{ name: 'Old' }];
    private release: (() => void) | undefined;
    private released = false;
    readonly started: Promise<void>;
    private markStarted: () => void = () => {};

    constructor() {
      super({ transport: 'embedded', listToolsHandler: async () => [] });
      this.started = new Promise<void>((resolve) => {
        this.markStarted = resolve;
      });
    }

    override getToolsListVersion(): number {
      return this.version;
    }

    override async listToolsVersioned() {
      const version = this.version;
      const seen = this.current;
      if (this.release === undefined && !this.released) {
        const held = new Promise<void>((resolve) => {
          this.release = resolve;
        });
        this.markStarted();
        await held;
      }
      return { tools: seen, version };
    }

    change(next: Array<{ name: string }>): void {
      this.current = next;
      this.version++;
    }

    /** Releases the held call, or makes the first call not hold at all. */
    finish(): void {
      this.released = true;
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

  it('registers nothing on the wrapper, so dropped adapters stay collectable', async () => {
    let subscriptions = 0;
    class CountingWrapper extends ChangingWrapper {
      override onToolsListChanged(listener: () => void): () => void {
        subscriptions++;
        return super.onToolsListChanged(listener);
      }
    }
    const wrapper = new CountingWrapper();
    wrapper.finish();
    for (let i = 0; i < 3; i++) await new McpClientAdapter(wrapper).listTools();
    assert.equal(subscriptions, 0);
  });
});

describe('MCPClientWrapper stored tool list', () => {
  it('a slow connect overtaken by a newer list does not replace it', async () => {
    // The first tools/list (the one inside connect) waits until released and
    // answers the old list; later ones answer the new list.
    const server = new LowLevelServer(
      { name: 'ordered', version: '1.0.0' },
      { capabilities: { tools: { listChanged: true } } },
    );
    let first = true;
    let releaseFirst: (() => void) | undefined;
    let firstArrived: () => void = () => {};
    const firstSeen = new Promise<void>((resolve) => {
      firstArrived = resolve;
    });
    server.setRequestHandler(ListToolsRequestSchema, async () => {
      if (first) {
        first = false;
        firstArrived();
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
        return { tools: [{ name: 'Old', inputSchema: { type: 'object' } }] };
      }
      return { tools: [{ name: 'New', inputSchema: { type: 'object' } }] };
    });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
    });
    await server.connect(transport);
    const http: Server = createServer((req, res) => {
      void transport.handleRequest(req, res);
    });
    await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
    const { port } = http.address() as AddressInfo;
    const wrapper = new MCPClientWrapper({
      transport: 'stream-http',
      url: `http://127.0.0.1:${port}/mcp`,
    });
    try {
      const connecting = wrapper.connect();
      await firstSeen;
      const announced = new Promise<void>((resolve) => {
        const stop = wrapper.onToolsListChanged(() => {
          stop();
          resolve();
        });
      });
      await server.sendToolListChanged();
      await announced;
      const newer = await wrapper.listToolsVersioned();
      assert.deepEqual(
        newer.tools.map((t) => t.name),
        ['New'],
      );
      assert.equal(newer.version, 1);

      releaseFirst?.();
      await connecting;
      await server.close();
      http.closeAllConnections();
      await new Promise<void>((resolve) => http.close(() => resolve()));

      // Refresh and reconnect fail now; the fallback is the stored list.
      const kept = await wrapper.listToolsVersioned();
      assert.deepEqual(
        kept.tools.map((t) => t.name),
        ['New'],
      );
      assert.equal(kept.version, 1);
    } finally {
      await wrapper.disconnect();
    }
  });
});
