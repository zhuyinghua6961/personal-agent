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

## OpenAI Responses API

In the Vue admin console, choose **OpenAI Responses** when adding the provider. Enter the API root in **Base URL**. Use `https://api.openai.com/v1` for OpenAI or the complete API prefix from a compatible provider, such as `https://provider.example/gateway/openai/v1`. Runtime appends `/models` for discovery and `/responses` for generation. Providers configured as `openai-compatible` use `/chat/completions`.

Enter the provider API key, then select models from the catalog or add upstream model IDs manually. Save the draft, test the models, and publish. An empty key field on an existing provider retains the stored credential for the same origin. Assign models to **聊天模型** to offer them in the user picker after publication. Assign image-capable models to **OCR** for image input.

The same provider can be configured in an initialization or standalone Runtime YAML file.

```yaml
providers:
  - id: openai-responses
    name: OpenAI Responses
    protocol: openai-responses
    baseUrl: https://api.openai.com/v1
    apiKey: "${OPENAI_API_KEY}"
    models:
      - id: gpt-4.1-mini
        upstreamModel: gpt-4.1-mini
        name: GPT-4.1 mini
        enabled: true
        chatEnabled: true
```

Runtime sends the system prompt as `instructions`, replays the conversation selected by the backend in `input`, and sets `store: false`. The runtime detects supported reasoning efforts from provider catalog metadata or known model rules. User-selected efforts are sent as `reasoning.effort`. When the catalog explicitly advertises reasoning summaries, chat requests can request the provider’s public summary. Responses requires a minimum output budget of 16 tokens. Reasoning tokens count toward the output budget, so choose an appropriate budget when assigning reasoning models to short generation tasks.

For providers that support the Responses Web Search tool, set `webTools: openai` on the provider and `webTools: true` on each supported model. The user enables it for each turn. Search activity and citations are shown with the answer. [OpenAI Responses API reference](https://developers.openai.com/api/reference/resources/responses/methods/create) · [OpenAI Web Search guide](https://developers.openai.com/api/docs/guides/tools-web-search)

Run `npm run verify:responses --prefix agent-runtime` for the Runtime fixture and `node backend-go/scripts/verify-openai-responses.mjs` against the `auth-test` stack for the Chromium workflow.

## DeepSeek Web Tools

For the official API, configure provider base URL `https://api.deepseek.com`, provider `webTools: deepseek`, and an enabled model with `upstreamModel: deepseek-flash` and `webTools: true`. In the management console these are **联网协议** and **支持联网**. Enable `webThinking: true` on that model to use deep thinking search. In thinking mode a question containing a URL enables URL reading for that round. Enable the protocol on a compatible provider only after verifying its support for both server tools and the streaming extensions. The user opts in separately for each turn. [DeepSeek Web Tools](https://api-docs.deepseek.com/guides/web_tools/)
