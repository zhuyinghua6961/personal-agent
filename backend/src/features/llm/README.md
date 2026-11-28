# User model API

The shared `registerRoutes` entry mounts `GET /v1/models` and `POST /v1/chat/stream` under user authentication. Set `LLM_RUNTIME_URL` and `RUNTIME_SERVICE_TOKEN` in Backend. See the [Runtime README](../../../../agent-runtime/README.md) for setup and local verification.

Conversation workers can use `createRuntimeClientFromEnv()`. Call `listModels({ requestId, signal, configVersionId })` to check the catalog for a version and `streamChat({ modelId, messages }, { requestId, signal, configVersionId })` to read the SSE byte stream. A queued turn passes the version recorded when the turn was accepted.

`createLlmRegistrar` supports an injected `getActiveConfigVersionId(call)`. The standard registrar resolves the active version through the management feature when it is enabled. The public request body accepts `modelId` and `messages`. Without an active version, Runtime uses its startup YAML.
