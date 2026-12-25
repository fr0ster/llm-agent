/**
 * McpClientAdapter — wraps MCPClientWrapper as IMcpClient.
 */

import type { IMcpClient } from '@mcp-abap-adt/llm-agent';
import {
  type CallOptions,
  contextExceededError,
  type McpContentBlock,
  McpError,
  type McpTool,
  type McpToolResult,
  type Result,
} from '@mcp-abap-adt/llm-agent';
import type { MCPClientWrapper } from './client.js';
import { toMcpError } from './error-mapping.js';
import { withAbort } from './with-abort.js';

// ---------------------------------------------------------------------------
// Module-private helper
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// McpClientAdapter
// ---------------------------------------------------------------------------

export class McpClientAdapter implements IMcpClient {
  /** The list and the wrapper's tool-list version it was fetched under. */
  private toolsCache: { tools: McpTool[]; version: number } | undefined;
  private lastHealthy = true;

  constructor(private readonly client: MCPClientWrapper) {}

  async listTools(options?: CallOptions): Promise<Result<McpTool[], McpError>> {
    // The server announces changes with notifications/tools/list_changed; the
    // wrapper counts them, so no subscription keeps this adapter alive.
    if (this.toolsCache?.version === this.client.getToolsListVersion()) {
      return { ok: true, value: this.toolsCache.tools };
    }
    try {
      const { tools: raw, version: listed } = await withAbort(
        this.client.listToolsVersioned(),
        options?.signal,
        () => new McpError('Aborted', 'ABORTED'),
      );

      const tools: McpTool[] = raw.map((t) => ({
        name: t.name,
        description: t.description ?? '',
        inputSchema: t.inputSchema ?? {},
      }));

      // Keyed by the version the wrapper fetched the list under: a change
      // announced during the fetch, or a list kept from before a failed
      // refresh, leaves the cache stale and the next call fetches again.
      this.toolsCache = { tools, version: listed };
      return { ok: true, value: tools };
    } catch (err) {
      return { ok: false, error: contextExceededError(err) ?? toMcpError(err) };
    }
  }

  async healthCheck(options?: CallOptions): Promise<Result<boolean, McpError>> {
    try {
      await withAbort(
        this.client.ping(),
        options?.signal,
        () => new McpError('Aborted', 'ABORTED'),
      );
      // Reconnect detection: unhealthy → healthy means the server restarted
      // and may expose a different tool catalog.
      if (!this.lastHealthy) {
        this.toolsCache = undefined;
      }
      this.lastHealthy = true;
      return { ok: true, value: true };
    } catch (err) {
      this.lastHealthy = false;
      return { ok: false, error: contextExceededError(err) ?? toMcpError(err) };
    }
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    options?: CallOptions,
  ): Promise<Result<McpToolResult, McpError>> {
    try {
      const result = await withAbort(
        // The signal goes INTO the call, not only around it. Racing it outside
        // answers the caller and leaves the tool running — on an ABAP write
        // chain, with its lock still held.
        this.client.callTool(
          {
            id: crypto.randomUUID(),
            name,
            arguments: args,
          },
          options?.signal,
          { usage: options?.usage },
        ),
        options?.signal,
        () => new McpError('Aborted', 'ABORTED'),
      );

      // A RETURNED { error } is normally TOOL-level feedback (the tool ran and
      // failed) → ok:true/isError below. The ONE exception is a connection-loss
      // signature the wrapper may still return instead of throw (legacy/embedded
      // paths): escalate ONLY those to ok:false. We deliberately do NOT escalate
      // timeout/HTTP/ambiguous returned errors here — a tool's own "request timed
      // out" / "forbidden" message is domain feedback, not an MCP outage; only the
      // THROWN transport path (catch below) treats those as unavailable.
      if (result.error !== undefined && result.error !== null) {
        const mapped = toMcpError(result.error);
        if (
          mapped.code === 'MCP_NOT_CONNECTED' ||
          mapped.code === 'MCP_NO_RESPONSE'
        )
          return { ok: false, error: mapped };
      }

      return {
        ok: true,
        value: {
          content:
            typeof (result.error ?? result.result) === 'string' ||
            typeof (result.error ?? result.result) === 'object'
              ? ((result.error ?? result.result) as
                  | string
                  | Record<string, unknown>
                  | McpContentBlock[])
              : String(result.error ?? result.result),
          // A tool-level failure is signalled EITHER by a returned `error`
          // field OR by the MCP CallToolResult's own `isError` (a tool that ran
          // and failed, e.g. a locked SAP object). Reading only `error` dropped
          // the latter — an executor then retried an unrecoverable failure
          // forever (#213/#231).
          isError: !!result.error || result.isError === true,
        },
      };
    } catch (err) {
      return { ok: false, error: contextExceededError(err) ?? toMcpError(err) };
    }
  }
}
