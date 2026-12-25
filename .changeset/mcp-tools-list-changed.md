---
"@mcp-abap-adt/llm-agent-mcp": patch
---

`McpClientAdapter` no longer serves a cached tool list after the server sends `notifications/tools/list_changed`; before, only an unhealthy → healthy transition dropped it. A server whose tools change without downtime is listed again on the next `listTools` call instead of serving the old list until the client restarts. The wrapper counts announced changes (`MCPClientWrapper.getToolsListVersion()`) and returns each list with the version it was fetched under (`listToolsVersioned()`); the adapter keeps its cache only while that version is current. A list fetched while a change is announced, or the old list the wrapper falls back to when a refresh and its reconnect fail, is fetched again on the next call, and no adapter is held by a subscription. `MCPClientWrapper.onToolsListChanged(listener)` exposes the notification and returns an unsubscribe function.
