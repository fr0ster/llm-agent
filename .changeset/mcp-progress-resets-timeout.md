---
"@mcp-abap-adt/llm-agent-mcp": patch
---

A tool that reports progress no longer hits the request timeout. `callTool` set `resetTimeoutOnProgress`, but the MCP SDK sends a progress token only for a request with an `onprogress` handler, so servers had no token to report against and the timeout never moved. Tool calls now pass an `onprogress` handler (`toolRequestOptions`); caller aborts still stop the call.
