/**
 * MCP Client Wrapper
 *
 * Wraps the MCP SDK client to provide a simpler interface for the agent
 */

import type {
  IMcpRequestHeadersStrategy,
  IUsageRecorder,
  ToolCall,
  ToolResult,
  UsageInput,
} from '@mcp-abap-adt/llm-agent';
import { contextExceededError } from '@mcp-abap-adt/llm-agent';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { RequestOptions } from '@modelcontextprotocol/sdk/shared/protocol.js';
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import { toMcpError } from './error-mapping.js';

/**
 * Default per-call MCP request timeout: one hour.
 *
 * A default sits here against this release's grain, because the SDK leaves no
 * way to decline one — `Protocol.request` reads
 * `options?.timeout ?? DEFAULT_REQUEST_TIMEOUT_MSEC` and always arms a timer.
 * Saying nothing is not "no ceiling"; it is the SDK's own sixty seconds.
 *
 * So the question is only which number, and the two failures are not
 * symmetric. Too low cuts a tool mid-flight: on an ABAP write chain that
 * leaves the object created-but-inactive and locked by a session nobody will
 * unlock, and someone has to clean it up by hand. Too high hangs one call in
 * one session, which ends by itself. Deployments exist where a single step
 * legitimately runs past fifteen minutes, so the old two minutes was the
 * cutting kind of wrong.
 *
 * An hour is therefore a ceiling meant never to be reached rather than an
 * estimate of anything. A consumer that wants a real bound sets `timeout`, and
 * `toolTimeouts` narrows it per tool — which is where a genuine limit belongs,
 * since a catalogue lookup and a write chain have nothing in common.
 */
export const DEFAULT_MCP_REQUEST_TIMEOUT_MS = 3_600_000;

/**
 * Resolve the MCP request timeout for a specific tool call.
 *
 * Resolution order (first defined wins):
 *   1. config.toolTimeouts[name]  — per-tool override
 *   2. config.timeout             — the consumer's own default
 *   3. DEFAULT_MCP_REQUEST_TIMEOUT_MS (one hour)
 *
 * resetTimeoutOnProgress is always set to true by callTool so a slow but
 * actively-reporting tool never hits the ceiling.
 */
export function resolveToolTimeout(
  name: string,
  config: Pick<MCPClientConfig, 'timeout' | 'toolTimeouts'>,
): number {
  return (
    config.toolTimeouts?.[name] ??
    config.timeout ??
    DEFAULT_MCP_REQUEST_TIMEOUT_MS
  );
}

/**
 * The SDK request options of one tool call. The SDK sends a progress token,
 * and so lets progress extend the timeout, only for a request with an
 * onprogress handler; the handler is that switch, the progress itself is not
 * shown anywhere.
 */
export function toolRequestOptions(
  name: string,
  config: Pick<MCPClientConfig, 'timeout' | 'toolTimeouts'>,
  signal?: AbortSignal,
): RequestOptions {
  return {
    // The caller's deadline reaches the request itself. Racing it outside
    // would answer the caller and leave an ABAP write chain running with its
    // lock still held.
    ...(signal ? { signal } : {}),
    timeout: resolveToolTimeout(name, config),
    resetTimeoutOnProgress: true,
    onprogress: () => {},
  };
}

type McpToolDef = {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
};

type EmbeddedServerInstance = {
  server?: unknown;
};

export type TransportType =
  | 'stdio'
  | 'sse'
  | 'stream-http'
  | 'auto'
  | 'embedded';

export interface MCPClientConfig {
  /** Default recorder; a per-call recorder takes precedence. */
  usage?: IUsageRecorder;

  /** Stable, human-readable label used as the namespace prefix for this server's colliding tools. */
  name?: string;

  /**
   * Transport type:
   * - 'stdio': Standard input/output (for local processes)
   * - 'sse': Server-Sent Events (GET endpoint)
   * - 'stream-http': Streamable HTTP (POST endpoint, bidirectional NDJSON)
   * - 'auto': Automatically detect from URL (defaults to 'stream-http' for HTTP URLs)
   * - 'embedded': Direct MCP server instance (same process, no transport)
   *
   * If URL is provided and transport is 'auto', it will be detected automatically:
   * - URLs containing '/sse' or ending with '/sse' -> 'sse'
   * - URLs containing '/stream/http' or '/http' -> 'stream-http'
   * - Otherwise defaults to 'stream-http'
   */
  transport?: TransportType;

  /**
   * For embedded mode: Direct MCP server instance
   * Use this when MCP server runs in the same process (e.g., imported as submodule)
   * The server instance must have:
   * - server.setRequestHandler() method for ListToolsRequestSchema and CallToolRequestSchema
   * - Or provide tools list and tool call handler directly
   */
  serverInstance?: EmbeddedServerInstance;

  /**
   * For embedded mode: Direct access to tools registry
   * If provided, listTools() will use this instead of calling server
   */
  toolsRegistry?: {
    getAllTools: () => McpToolDef[];
  };

  /**
   * For embedded mode: Direct tool call handler
   * If provided, callTool() will use this instead of calling server
   */
  toolCallHandler?: (
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ) => Promise<unknown>;

  /**
   * Direct tools list provider (DI)
   * Use this to supply tools without relying on MCP transport details.
   */
  listToolsHandler?: () => Promise<McpToolDef[]>;

  /**
   * Direct tool call provider (DI)
   * Use this to supply tool execution without relying on MCP transport details.
   */
  callToolHandler?: (
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ) => Promise<unknown>;

  /**
   * For stdio: command and args to execute
   */
  command?: string;
  args?: string[];

  /** Environment for the spawned stdio child. See `McpConnectionConfig.env`. */
  env?: Record<string, string>;

  /**
   * For HTTP transports: URL endpoint
   * Examples:
   * - 'http://localhost:4004/mcp/stream/sse' -> SSE transport
   * - 'http://localhost:4004/mcp/stream/http' -> Streamable HTTP transport
   */
  url?: string;

  /**
   * Session ID for HTTP transports (optional, will be generated if not provided)
   * For Streamable HTTP: first request should omit this, subsequent requests should include it
   */
  sessionId?: string;

  /**
   * HTTP headers for authentication and configuration
   */
  headers?: Record<string, string>;

  /** Consumer-owned strategy contributing additional HTTP headers to MCP requests.
   *  Independent of the client-side request timeout (see `timeout`/`toolTimeouts`):
   *  a consumer may use this to convey a "willing to wait longer" hint to the server
   *  or other per-request metadata. Default = no-op. */
  requestHeadersStrategy?: IMcpRequestHeadersStrategy;

  /** Per-call MCP request timeout in ms (default 3600000 = 1 h, a ceiling meant not to be reached). Per-tool overrides via toolTimeouts, which is where a real limit belongs. resetTimeoutOnProgress extends it while a tool reports progress. */
  timeout?: number;

  /**
   * Per-tool MCP request-timeout overrides in ms, keyed by tool name.
   * Takes precedence over `timeout`. Useful for known slow tools (e.g. long-running ABAP reports).
   * Example: `{ SlowReport: 900_000 }` — allow 15 min for SlowReport while keeping the 2 min default for everything else.
   */
  toolTimeouts?: Record<string, number>;
}

/**
 * Build StreamableHTTPClientTransport options from an already-resolved sessionId.
 * The caller MUST resolve the session id (via `_sessionForConnect()`) before calling
 * this helper — the helper intentionally does NOT read `config.sessionId` so that live
 * server-assigned ids always survive reconnect.
 *
 * No `signal` is set: MCP self-governs its request timeouts via the SDK's own mechanism.
 */
export function buildHttpTransportOptions(opts: {
  headers?: Record<string, string>;
  sessionId?: string;
  requestHeadersStrategy?: IMcpRequestHeadersStrategy;
}): { sessionId?: string; requestInit: { headers: Record<string, string> } } {
  return {
    ...(opts.sessionId !== undefined ? { sessionId: opts.sessionId } : {}),
    requestInit: {
      headers: {
        Accept: 'application/json, text/event-stream',
        ...opts.headers,
        ...(opts.requestHeadersStrategy?.headers() ?? {}),
      },
    },
  };
}

export class MCPClientWrapper {
  private client: Client | null = null;
  private config: MCPClientConfig;
  private tools: McpToolDef[] = [];
  private detectedTransport: TransportType;
  private sessionId?: string;
  private readonly toolsListListeners = new Set<() => void>();
  private toolsListVersion = 0;
  /** The `toolsListVersion` under which `tools` was last fetched. */
  private listedToolsVersion = 0;

  constructor(config: MCPClientConfig) {
    this.config = config;
    this.detectedTransport = this.detectTransport();
  }

  /**
   * Detect transport type from config
   */
  private detectTransport(): TransportType {
    // If transport is explicitly set and not 'auto', use it
    if (this.config.transport && this.config.transport !== 'auto') {
      return this.config.transport;
    }

    // If direct handlers or server instance are provided, use embedded mode
    if (
      this.config.listToolsHandler ||
      this.config.callToolHandler ||
      this.config.serverInstance
    ) {
      return 'embedded';
    }

    // If URL is provided, try to detect from URL
    if (this.config.url) {
      const url = this.config.url.toLowerCase();
      if (url.includes('/sse') || url.endsWith('/sse')) {
        return 'sse';
      }
      if (url.includes('/stream/http') || url.includes('/http')) {
        return 'stream-http';
      }
      // Default for HTTP URLs
      if (url.startsWith('http://') || url.startsWith('https://')) {
        return 'stream-http';
      }
    }

    // If command is provided, assume stdio
    if (this.config.command) {
      return 'stdio';
    }

    // Default fallback
    throw new Error(
      'Cannot determine transport type. Please provide either:\n' +
        '  - transport: "embedded" with serverInstance\n' +
        '  - transport: "stdio" with command\n' +
        '  - transport: "sse" or "stream-http" with url\n' +
        '  - url (will auto-detect transport)',
    );
  }

  /**
   * Run `listener` whenever the server announces that its tool list changed
   * (`notifications/tools/list_changed`). Returns an unsubscribe function.
   */
  onToolsListChanged(listener: () => void): () => void {
    this.toolsListListeners.add(listener);
    return () => this.toolsListListeners.delete(listener);
  }

  /**
   * Count of tool-list changes the server has announced. A cache of the list
   * is current only while this value is the one it was fetched under.
   */
  getToolsListVersion(): number {
    return this.toolsListVersion;
  }

  /**
   * Store a fetched list with the version captured before its request. A
   * response older than the stored list (a slow connect overtaken by a later
   * listTools) is dropped, so the list and its version always belong together.
   */
  private storeTools(tools: McpToolDef[], version: number): void {
    if (version < this.listedToolsVersion) return;
    this.tools = tools;
    this.listedToolsVersion = version;
  }

  private watchToolsList(client: Client): void {
    client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
      this.toolsListVersion++;
      for (const listener of this.toolsListListeners) listener();
    });
  }

  /**
   * Initialize MCP client connection
   */
  async connect(): Promise<void> {
    const transport = this.detectedTransport;

    if (transport === 'embedded') {
      const hasDirectTools =
        this.config.listToolsHandler || this.config.toolsRegistry;
      // Embedded mode - allow direct handlers without serverInstance
      if (!this.config.serverInstance && !hasDirectTools) {
        throw new Error(
          'serverInstance or toolsRegistry/listToolsHandler is required for embedded transport',
        );
      }

      // If tools registry is provided, use it directly
      if (this.config.listToolsHandler) {
        const version = this.toolsListVersion;
        this.storeTools(await this.config.listToolsHandler(), version);
      } else if (this.config.toolsRegistry) {
        this.storeTools(
          this.config.toolsRegistry.getAllTools(),
          this.toolsListVersion,
        );
      } else {
        // Fallback: try to get from server instance if it has a method
        if (this.config.serverInstance?.server) {
          // Try to simulate ListToolsRequest
          try {
            // MCP Server has request handlers, but we need to call them directly
            throw new Error(
              'Direct server.listTools() not supported, use toolsRegistry',
            );
          } catch (_err) {
            throw new Error(
              'Cannot get tools list in embedded mode. Provide toolsRegistry.',
            );
          }
        } else {
          throw new Error(
            'Cannot get tools list in embedded mode. Provide toolsRegistry.',
          );
        }
      }

      // No need to connect in embedded mode - server is already in process
      return;
    } else if (transport === 'stdio') {
      if (!this.config.command) {
        throw new Error('Command is required for stdio transport');
      }

      const stdioTransport = new StdioClientTransport({
        command: this.config.command,
        args: this.config.args || [],
        ...(this.config.env ? { env: this.config.env } : {}),
      });

      this.client = new Client(
        {
          name: 'llm-agent',
          version: '0.1.0',
        },
        {
          capabilities: {},
        },
      );
      this.watchToolsList(this.client);

      await this.client.connect(stdioTransport);

      // List available tools
      const version = this.toolsListVersion;
      const toolsResponse = await this.client.listTools();
      this.storeTools(toolsResponse.tools || [], version);
    } else if (transport === 'sse' || transport === 'stream-http') {
      if (!this.config.url) {
        throw new Error('URL is required for HTTP transports');
      }

      // Use StreamableHTTPClientTransport for both SSE and stream-http
      // The SDK handles the protocol differences internally
      const httpTransport = new StreamableHTTPClientTransport(
        new URL(this.config.url),
        buildHttpTransportOptions({
          headers: this.config.headers,
          sessionId: this._sessionForConnect(),
          requestHeadersStrategy: this.config.requestHeadersStrategy,
        }),
      );

      this.client = new Client(
        {
          name: 'llm-agent',
          version: '0.1.0',
        },
        {
          capabilities: {},
        },
      );
      this.watchToolsList(this.client);

      await this.client.connect(httpTransport);

      // Store session ID if provided by transport
      if (httpTransport.sessionId) {
        this.sessionId = httpTransport.sessionId;
      }

      // List available tools
      const version = this.toolsListVersion;
      const toolsResponse = await this.client.listTools();
      this.storeTools(toolsResponse.tools || [], version);
    } else {
      throw new Error(`Unsupported transport type: ${transport}`);
    }
  }

  /**
   * Get detected transport type
   */
  getTransport(): TransportType {
    return this.detectedTransport;
  }

  /**
   * Get current session ID (for HTTP transports)
   */
  getSessionId(): string | undefined {
    return this.sessionId || this.config.sessionId;
  }

  /**
   * Session id to (re)connect with: prefer the live server-assigned id so a
   * reconnect RESUMES the same session (no lost session state / tool result);
   * fall back to the configured id on a first connect.
   */
  private _sessionForConnect(): string | undefined {
    return this.sessionId ?? this.config.sessionId;
  }

  /**
   * Get list of available tools
   */
  async listTools(): Promise<McpToolDef[]> {
    // For embedded mode, tools are already loaded in connect()
    if (this.detectedTransport === 'embedded') {
      return this.tools;
    }

    const performList = async () => {
      if (!this.client) {
        await this.connect();
      }
      const version = this.toolsListVersion;
      const response = await this.client?.listTools();
      if (!response) {
        throw new Error('MCP listTools returned no response');
      }
      this.storeTools(response.tools || [], version);
      return this.tools;
    };

    try {
      return await performList();
    } catch (error) {
      const terminal = contextExceededError(error);
      if (terminal) throw terminal;
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      try {
        console.warn(
          `MCP listTools failed, attempting reconnect: ${errorMessage}`,
        );
        await this.disconnect();
        await this.connect();
        return await performList();
      } catch (error) {
        const terminal = contextExceededError(error);
        if (terminal) throw terminal;
        return this.tools; // Return cached tools if reconnect fails
      }
    }
  }

  /**
   * The tool list with the `getToolsListVersion()` it was fetched under. A
   * list kept from before a failed refresh carries its own older version, and
   * a list this wrapper did not store (one replaced meanwhile) carries -1, so
   * a cache keyed by the version never takes either for the current one.
   */
  async listToolsVersioned(): Promise<{
    tools: McpToolDef[];
    version: number;
  }> {
    const tools = await this.listTools();
    return {
      tools,
      version: tools === this.tools ? this.listedToolsVersion : -1,
    };
  }

  /**
   * Execute a tool call
   */
  async callTool(
    toolCall: ToolCall,
    signal?: AbortSignal,
    usageOpts?: { usage?: IUsageRecorder },
  ): Promise<ToolResult> {
    // For embedded mode, use direct handler or server instance
    if (this.detectedTransport === 'embedded') {
      try {
        let result: unknown;

        if (this.config.callToolHandler) {
          // The signal goes to the handler, not just around it. Embedded is
          // the path where the tool runs in this very process, so a handler
          // that ignores it keeps working after the caller has been answered.
          const handler = this.config.callToolHandler.bind(this.config);
          result = await this.recordDispatch(toolCall, signal, usageOpts, () =>
            handler(toolCall.name, toolCall.arguments, signal),
          );
        } else if (this.config.toolCallHandler) {
          // Use provided handler
          const handler = this.config.toolCallHandler.bind(this.config);
          result = await this.recordDispatch(toolCall, signal, usageOpts, () =>
            handler(toolCall.name, toolCall.arguments, signal),
          );
        } else {
          throw new Error(
            'No tool call handler available in embedded mode. Provide toolCallHandler in mcpConfig.',
          );
        }

        // Cast the object shape ONCE so `content`/`isError` reads narrow `unknown`
        // (a stored boolean would NOT narrow `result` at the `in`/property sites).
        const obj =
          typeof result === 'object' && result !== null
            ? (result as { content?: unknown; isError?: unknown })
            : null;
        const normalizedResult = obj && 'content' in obj ? obj.content : result;
        return {
          toolCallId: toolCall.id,
          name: toolCall.name,
          result: normalizedResult,
          // #213: preserve the tool-level isError exactly like the stdio/http
          // path — an embedded handler returning { content, isError:true } (a
          // locked object) must NOT be flattened to a success the controller
          // then retries. Derive from the object BEFORE stripping content.
          isError: obj?.isError === true,
        };
      } catch (error) {
        const terminal = contextExceededError(error);
        if (terminal) throw terminal;
        const errorMessage =
          error instanceof Error ? error.message : String(error);
        return {
          toolCallId: toolCall.id,
          name: toolCall.name,
          result: null,
          error: errorMessage || 'Tool execution failed',
        };
      }
    }

    const performCall = async () => {
      if (!this.client) {
        await this.connect();
      }
      return this.recordDispatch(toolCall, signal, usageOpts, async () => {
        const response = await this.client?.callTool(
          { name: toolCall.name, arguments: toolCall.arguments },
          undefined,
          toolRequestOptions(toolCall.name, this.config, signal),
        );
        if (!response) {
          throw new Error('MCP callTool returned no response');
        }
        return response;
      });
    };

    try {
      const response = await performCall();
      return {
        toolCallId: toolCall.id,
        name: toolCall.name,
        result: response.content,
        isError: response.isError === true,
      };
    } catch (error) {
      const terminal = contextExceededError(error);
      if (terminal) throw terminal;
      // An abort is not a lost connection. The caller has already been
      // answered by the time this runs, so reconnecting and calling again
      // sends a request nobody is waiting for — and on a write tool that is a
      // second attempt at the same change. Where a wrapper is shared it is
      // worse still: the disconnect drops calls belonging to other callers.
      if (signal?.aborted) throw error;
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      // Auto-reconnect logic: if it fails, try to connect again and retry once
      try {
        console.warn(`MCP call failed, attempting reconnect: ${errorMessage}`);
        await this.disconnect();
        await this.connect();
        const response = await performCall();
        return {
          toolCallId: toolCall.id,
          name: toolCall.name,
          result: response.content,
          isError: response.isError === true,
        };
      } catch (retryError) {
        const terminal = contextExceededError(retryError);
        if (terminal) throw terminal;
        // Same again before the session-recovery attempt.
        if (signal?.aborted) throw retryError;
        // Resume-with-session failed — the server may have dropped the session.
        // Clear it and try ONE fresh connect so a truly-gone session does not
        // wedge the client.
        if (this.sessionId) {
          this.sessionId = undefined;
          try {
            await this.disconnect();
            await this.connect();
            const response = await performCall();
            return {
              toolCallId: toolCall.id,
              name: toolCall.name,
              result: response.content,
              isError: response.isError === true,
            };
          } catch (error) {
            const terminal = contextExceededError(error);
            if (terminal) throw terminal;
            /* fall through to throw */
          }
        }
        const retryErrorMessage =
          retryError instanceof Error ? retryError.message : String(retryError);
        // THROW (not return) so McpClientAdapter.callTool's catch maps it to an
        // ok:false availability McpError. Returning { error } would be wrapped
        // ok:true/isError and never escalate to fail-loud / NOT_READY.
        throw toMcpError(
          `${retryErrorMessage || 'Tool execution failed'} (no response after reconnect)`,
        );
      }
    }
  }

  /** Record only executions, excluding connection setup and recovery. */
  private async recordDispatch<T>(
    toolCall: ToolCall,
    signal: AbortSignal | undefined,
    usageOpts: { usage?: IUsageRecorder } | undefined,
    dispatch: () => Promise<T>,
  ): Promise<T> {
    const recorder = usageOpts?.usage ?? this.config.usage;
    if (!recorder) return dispatch();
    const started = performance.now();
    let outcome: 'ok' | 'error' | 'aborted' = 'error';
    let toolOutcome: 'ok' | 'error' | undefined;
    let responseBytes: number | undefined;
    let errorCode: string | undefined;
    const requestBytes = serializedBytes({
      name: toolCall.name,
      arguments: toolCall.arguments,
    });
    try {
      const response = await dispatch();
      responseBytes = serializedBytes(response);
      try {
        toolOutcome =
          typeof response === 'object' &&
          response !== null &&
          'isError' in response &&
          response.isError === true
            ? 'error'
            : 'ok';
      } catch {
        /* Inspecting an unusual result must not change the dispatch outcome. */
      }
      outcome = 'ok';
      return response;
    } catch (error) {
      outcome =
        signal?.aborted ||
        (error instanceof Error && error.name === 'AbortError')
          ? 'aborted'
          : 'error';
      try {
        if (typeof error === 'object' && error !== null) {
          for (const key of ['code', 'status'] as const) {
            const value =
              key in error
                ? (error as Record<string, unknown>)[key]
                : undefined;
            const code =
              typeof value === 'number' && Number.isFinite(value)
                ? String(value)
                : value;
            if (
              typeof code === 'string' &&
              /^[A-Za-z0-9_.:-]{1,128}$/.test(code)
            ) {
              errorCode = code;
              break;
            }
          }
        }
      } catch {
        /* Error inspection must preserve the original failure. */
      }
      throw error;
    } finally {
      try {
        const record: UsageInput = {
          kind: 'tool.call',
          context: {},
          server: this.config.name,
          tool: toolCall.name,
          dispatched: true,
          embedded: this.detectedTransport === 'embedded',
          outcome: outcome === 'ok' ? (toolOutcome ?? 'ok') : outcome,
          transportOutcome: outcome,
          toolOutcome,
          errorCode,
          durationMs: performance.now() - started,
          requestBytes,
          responseBytes,
        };
        recorder.record(record);
      } catch {
        /* Analytics must not affect tool execution. */
      }
    }
  }

  /**
   * Execute multiple tool calls
   */
  async callTools(
    toolCalls: ToolCall[],
    signal?: AbortSignal,
  ): Promise<ToolResult[]> {
    const results = await Promise.all(
      toolCalls.map((toolCall) => this.callTool(toolCall, signal)),
    );
    return results;
  }

  /**
   * Lightweight ping — verifies the MCP server is reachable
   * without triggering a full tools/list request.
   */
  async ping(): Promise<void> {
    if (this.detectedTransport === 'embedded') {
      // Embedded mode: server is in-process, always reachable
      return;
    }
    if (!this.client) {
      await this.connect();
    }
    await this.client?.ping();
  }

  /**
   * Disconnect from MCP server
   */
  async disconnect(): Promise<void> {
    // For embedded mode, no need to disconnect
    if (this.detectedTransport === 'embedded') {
      return;
    }

    if (this.client) {
      await this.client.close();
      this.client = null;
    }
  }
}

/** Serialization is best effort: unsupported data must not fail a call. */
function serializedBytes(value: unknown): number | undefined {
  try {
    const serialized = JSON.stringify(value);
    return serialized === undefined
      ? undefined
      : Buffer.byteLength(serialized, 'utf8');
  } catch {
    return undefined;
  }
}
