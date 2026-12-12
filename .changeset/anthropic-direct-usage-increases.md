---
"@mcp-abap-adt/anthropic-llm": patch
"@mcp-abap-adt/sap-aicore-llm": patch
---

The direct Anthropic stream now emits each usage report as its increase, like the Bedrock path. Anthropic's `message_delta` counts are cumulative, but the direct provider passed them on as they came, so the agent, which sums usage chunks, counted output twice (`message_start` output 1 plus `message_delta` output 8 gave 9 instead of 8). `AnthropicStreamMapper` always emits increases now; its `deltaUsage` option is deprecated and ignored.
