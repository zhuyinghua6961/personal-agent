# LLM Runtime

Runtime accepts private calls from Backend. Set the same independent `RUNTIME_SERVICE_TOKEN` in both services. Runtime defaults to `127.0.0.1:3001`. Use `RUNTIME_HOST` and `RUNTIME_PORT` to override the listener and expose it through private TLS in production.

## Local verification

Use Node.js 24 and a local PostgreSQL role that can create schemas. Run from the project root.

```sh
npm --prefix backend ci
npm --prefix agent-runtime ci
TEST_DATABASE_URL=postgresql://localhost/template1 npm --prefix agent-runtime run verify:local
```

The script starts a local JWKS endpoint, Backend, Runtime, and two mock OpenAI-compatible providers. It uses temporary ports and cleans up the test schema. It checks authentication, routing, delta order, usage, request IDs, HTTP and SSE errors, timeouts, disconnects, and the versioned configuration and connection test interfaces.

## YAML mode

Set `RUNTIME_CONFIG_PATH` to your provider YAML. See [providers.example.yaml](providers.example.yaml). Supply each referenced environment variable when starting Runtime. API keys can also be injected into a private YAML file by a deployment secret manager. Set `includeUsage: false` for providers that reject `stream_options.include_usage`. The terminal event has `usage: null` when either token count is missing.

```sh
RUNTIME_CONFIG_PATH=/path/to/providers.yaml RUNTIME_SERVICE_TOKEN="$RUNTIME_SERVICE_TOKEN" \
  npm --prefix agent-runtime run dev
```

For local Backend, set `LLM_RUNTIME_URL=http://127.0.0.1:3001` and the same service token. See the [Backend README](../backend/README.md) for its other settings. To build and run Runtime, use `npm --prefix agent-runtime run build` and `npm --prefix agent-runtime start`.

Provider requests and connection tests use public HTTPS by default and filter DNS results as sockets connect. Set `RUNTIME_PRIVATE_PROVIDER_ORIGINS` to a comma-separated list of trusted private origins. Each entry matches the protocol, host and port exactly. Local development also supports explicitly listed HTTP origins. Provider redirects are rejected. `RUNTIME_UPSTREAM_TIMEOUT_MS` sets the Runtime request deadline, which defaults to 120 seconds. `LLM_RUNTIME_TIMEOUT_MS` sets the Backend wait for Runtime response headers and defaults to 130 seconds.

## Versioned configuration

`GET /internal/v1/models` accepts a `configVersionId` query parameter. `POST /internal/v1/llm/stream` accepts the same field in JSON. Each request resolves its version once and uses that configuration through the end of the stream.

`createRuntimeApp` accepts `resolveConfigVersion(versionId, signal, modelId?)`, which returns `{ providers }` with resolved keys. The catalog includes enabled suppliers with available credentials. Generation resolves only the supplier named by the stable `modelId`. `registerModelConfigRoutes` gives the model configuration module access to catalog validation and the fixed-input `probeModel`. The standard launcher enables the management integration with `MODEL_CONFIG_BACKEND_URL` and a separate `MODEL_CONFIG_READ_TOKEN`. See the [management design](../docs/admin-console-design.md#模型配置).

## DeepSeek Web Tools

For the official API, configure provider base URL `https://api.deepseek.com`, provider `webTools: deepseek`, and an enabled model with `upstreamModel: deepseek-flash` and `webTools: true`. In the management console these are **联网协议** and **支持联网**. Enable `webThinking: true` on that model to use deep thinking search. In thinking mode a question containing a URL enables URL reading for that round. Enable the protocol on a compatible provider only after verifying its support for both server tools and the streaming extensions. The user opts in separately for each turn. [DeepSeek Web Tools](https://api-docs.deepseek.com/guides/web_tools/)
