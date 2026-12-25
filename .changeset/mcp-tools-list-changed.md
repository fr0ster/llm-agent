---
"@mcp-abap-adt/llm-agent-mcp": patch
---

`McpClientAdapter` drops its cached tool list when the server sends `notifications/tools/list_changed`, not only after an unhealthy → healthy transition. A server whose tools change without downtime is listed again on the next `listTools` call instead of serving the old list until the client restarts. A list fetched while a change is announced is returned but not cached. `MCPClientWrapper.onToolsListChanged(listener)` exposes the notification and returns an unsubscribe function.
