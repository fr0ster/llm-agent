---
"@mcp-abap-adt/llm-agent": patch
"@mcp-abap-adt/llm-agent-libs": patch
---

Non-streaming `chat` calls and both streaming tool loops now return a failed `Result` with `LLM_RESPONSE_ERROR` on error finishes, including `refusal` and `schema_enforcement_failed`. The error exposes the original reason and optional refusal category through `providerStop`. Failed calls retain their token usage, and pending tool calls are discarded even if their arguments have already streamed.
