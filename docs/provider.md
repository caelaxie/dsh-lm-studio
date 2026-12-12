# Provider behavior

The package is a Harness bundle. [The patch](../cordis.patch.yml) orders activation and selects LM Studio for clean profiles. [The adapter](../lib/index.mjs) implements the Harness LLM interface. The host still owns sessions, permissions, tool execution, retries, and saved history.

## Discovery and selection

The provider reads [LM Studio’s native model list](https://lmstudio.ai/docs/developer/rest/list) at startup, on catalog requests, before dispatch, and every 2.5 seconds while Harness runs. A catalog request has a three-second deadline. Overlapping callers share it. Cancelling one waiter leaves the others running.

The menu contains native `llm` keys and distinct loaded instance IDs. Embeddings and untyped aliases stay out. The displayed context comes from the loaded instance when available and from the model maximum otherwise. An unloaded model can have a smaller context after LM Studio loads it. A chat-only model receives no function declarations. A model with an explicit vision capability accepts image input.

Harness uses `@lmstudio/auto` as the waiting entry during startup without a catalog. A real instance can use that exact name. The [catalog](../lib/catalog.mjs) prefixes the Harness selection with `@lmstudio/id/` when the native ID equals the waiting entry or already begins with that prefix. The displayed name and the request to LM Studio retain the original ID. ACP clients should return the selection value supplied by the picker.

Loaded instances come first. Within a group, models with tool support take precedence and the exact ID breaks ties. A clean profile uses the first entry. The provider ID is `lmstudio`, or the first available name starting with `lmstudio-local` when another adapter owns that ID. User overrides in later Harness layers still apply.

The adapter binds the model, capabilities, and endpoint before each call. Changing the selection cannot redirect a running request. The next agent step uses the new selection, including a follow-up after a tool result. The [step comparison](../bench/differential.test.mjs) checks this against the stock adapter.

Two sessions can ask LM Studio to load the same model at once. On the tested server this produced [one HTTP 500](results/load-race.json). Within each provider process, the first request for an unloaded ID goes through immediately. Other requests for that ID wait until the first returns stream headers or fails. They then open their own streams. Cancelling a waiter leaves the original request alone. Loaded models and other IDs proceed independently. Separate processes still rely on the server and the normal retry policy.

Sessions created during an outage or with an empty catalog wait for a fresh selection. The first available model replaces the waiting entry. A new session can use a replacement default when the original disappears. Open sessions keep their chosen model. ACP restores the saved selection on resume. Each new headless process uses its current default, even with `--session-id`. This matches [stock Harness](../bench/profile.test.mjs).

## Host integration

[The Harness integration](../lib/harness.mjs) registers the adapter and publishes catalog changes through Harness events. It installs the local policies before the web presets start. It leaves existing exact-model policies in place. For a local route without a policy, it reserves at most 1,024 tokens for headroom and caps the default summary at 4,096 tokens. Smaller contexts use at most 1/32 and 1/8 of the reported window respectively. These are compaction settings. They do not impose an answer length. Adding a model or reloading one with a smaller effective budget refreshes the running policy without saving a profile edit.

For the tested ACP profile, the plugin replaces the stock DeepSeek model default and supplies a stream through the ACP transport setting. [The stream](../lib/acp.mjs) forwards text and thought deltas only for LM Studio prompts. Each attempt has a temporary message ID because Harness allocates the durable message ID on commit. The transport suppresses the matching committed copy by session, message ID, block kind, and exact text. Tool notifications, permissions, usage, and other providers retain the host's behavior.

Harness decides whether an ACP connection accepts inline images during initialization. A connection opened offline or on a text-only model can still switch models and send text. To send images, reconnect with a vision model as the initial selection. [The stock-host reproducer](../bench/upstream.mjs) checks this restriction.

[The request encoder](../lib/messages.mjs) keeps tool IDs and arguments across switches. It replays reasoning only on the original provider and model. The native `off` reasoning option maps to the chat API's `none`. For `on` the encoder uses the server default unless that default is off.

## Errors and isolation

[The HTTP client](../lib/http.mjs) connects directly to IPv4 loopback with Node HTTP. It ignores proxy settings, rejects redirects, and reads only `LM_API_TOKEN` for authentication. Completion requests have a ten-minute idle timeout. No startup step downloads a provider catalog or a model.

On catalog failure, the last successful entries remain visible with an offline badge where the UI supports badges. The adapter blocks inference until a fresh catalog succeeds. A successful empty list replaces stale entries. LM Studio controls whether a downloaded model can load on demand.

Harness may retry a transient completion failure twice before output begins. HTTP authentication failures, invalid model responses, and partial streams do not trigger replay. [The decoder](../lib/stream.mjs) checks the response model and reconstructs indexed calls. Each tool needs a unique ID, a name declared in that request, JSON object arguments, a tool finish reason, and the final `[DONE]` marker. The decoder verifies the entire group before handing over any complete call. A truncated response or an undeclared tool fails the turn without executing the group.

The provider controls its own requests. Harness may use the selected model for auxiliary tasks such as titles. Separate tools, MCP servers, other providers, and host telemetry remain outside the provider's network policy. The [benchmark](benchmark.md) enforces network isolation for the client processes independently.
