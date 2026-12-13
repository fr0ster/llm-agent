---
"@mcp-abap-adt/anthropic-llm": patch
---

With `deltaUsage`, a stream event that adds no tokens no longer carries an all-zero usage chunk. Bedrock's final `message_stop` (invocation metrics already counted) and repeated cumulative counts used to emit `{ promptTokens: 0, completionTokens: 0, totalTokens: 0 }`; a consumer that kept the last usage chunk recorded zeros for the whole call. Summing consumers see the same totals.
