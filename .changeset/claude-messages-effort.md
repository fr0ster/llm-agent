---
"@mcp-abap-adt/anthropic-llm": patch
"@mcp-abap-adt/sap-aicore-llm": patch
---

Direct Anthropic Messages and SAP AI Core Foundation now send configured `reasoningEffort` as `output_config.effort` on supported Claude models, including Opus 5.6 and Sonnet 5.6. Per-call settings override the provider default. Unsupported effort levels raise `INVALID_REASONING_EFFORT` for recognized models. Requests omit incompatible sampling parameters and enable optional adaptive thinking only when an effort is set.

Both providers report thinking tokens within completion usage, including in streams and when Bedrock supplies the totals separately. Refusals and schema enforcement failures now finish with `error` and retain the original stop reason and any refusal category in `providerStop`. Usage records count these calls as failures and include their token totals.
