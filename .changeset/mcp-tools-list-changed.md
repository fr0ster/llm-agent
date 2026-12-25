---
"@mcp-abap-adt/llm-agent-mcp": patch
---

`McpClientAdapter` no longer serves a cached tool list after the server sends `notifications/tools/list_changed`; before, only an unhealthy → healthy transition dropped it. A server whose tools change without downtime is listed again on the next `listTools` call instead of serving the old list until the client restarts. The wrapper counts announced changes (`MCPClientWrapper.getToolsListVersion()`) and the adapter keeps its cache only for the version it was fetched under, so a list fetched while a change is announced is fetched again next time and no adapter is held by a subscription. `MCPClientWrapper.onToolsListChanged(listener)` exposes the notification and returns an unsubscribe function.
