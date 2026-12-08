---
"@mcp-abap-adt/sap-aicore-llm": patch
---

The orchestration provider learns a temperature or top_p a model refuses (HTTP 400 from orchestration, e.g. gpt-6.1 and reasoning gpt-5.x) and retries the chat or stream once without it; later calls to that model omit it. Models that accept the parameter keep it, and other HTTP 400 errors are unchanged. A top_p given in the call options is now sent to orchestration (it was dropped before).
