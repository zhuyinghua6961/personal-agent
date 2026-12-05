# Harness v1 评测

这套评测在本地按需运行。从仓库根目录启动 `auth-test`。开发环境依赖与 Go 后端本地运行相同。 [Go 后端本地运行](../backend-go/README.md)

```sh
node backend-go/scripts/stack.mjs start auth-test
export TEST_DATABASE_URL="$(node --input-type=module -e "import { localConfig } from './backend-go/scripts/local-config.mjs'; console.log(localConfig('auth-test').dsn)")"
export HARNESS_REPORT=/tmp/personal-agent-harness.json
(cd backend-go && HARNESS_EVAL=1 go test -count=1 -run '^TestHarnessEval$' -v ./internal/backend)
```

评测以 50 条 JSONL 题集驱动真实 Go Worker 的领取、上下文构建、流式读取与终态写入。模拟 Runtime 独立记录调用参数及提交给模型的消息。OCR 使用本地 PDF 夹具和 Poppler 栅格化，固定识别文本。评测以独立调用记录、数据库轨迹和回答模型收到的证据核对步骤、状态、依赖、引用及取消。报告写入 `HARNESS_REPORT` 指定的文件。 [50 条 JSONL 题集](../backend-go/scripts/fixtures/harness-eval-v1.jsonl)

每题报告有编排判定、可确定的回答检查、证据与评分细则。提交的固定回复已逐题按细则核对。复核记录同时绑定回答、证据和评分细则的摘要。内容变化时，报告将该题标成 `pending`。可将同结构的复核 JSON 指定给 `HARNESS_REVIEWS`。夹具回复的判定只适用于这些固定回复。

## 真实 Intent

使用隔离的测试 Runtime。其目录须包含已授权的 Intent 模型，Redis 中须发布带结构化 `intent.txt` 的提示词版本。请通过环境设置测试 Runtime 的 `LLM_RUNTIME_URL`、`RUNTIME_SERVICE_TOKEN`、目录模型 ID `HARNESS_INTENT_MODEL` 和 `HARNESS_INTENT_PROMPT_VERSION`。如果使用后端发布的模型目录，还需设置 `HARNESS_INTENT_CONFIG_VERSION`。

```sh
(cd backend-go && HARNESS_REAL_INTENT=1 HARNESS_REPORT=/tmp/personal-agent-harness-real-intent.json \
  go test -count=1 -run '^TestHarnessEval$' -v ./internal/backend)
```

真实模式只把请求、候选链接与固定日期发送给 Intent 模型。期望值留在评分侧。网页、OCR 和聊天模型仍使用夹具。报告包含每组 Intent 成功率、错误和模型与提示词版本。

Intent 对支持关闭思考的模型显式关闭思考。普通模型使用默认请求。已知具备推理能力却无法关闭思考的模型由内置 DeepSeek 官方 V4 Flash 接替，使用现有的内置能力 API Key，并显式关闭思考。调用轨迹中的 `actualModelId` 记录实际接替的模型。当前没有内置密钥时，该次调用失败并沿用现有的候选模型回退流程。

## 发布

已有站点通过 Redis 提示词发布流程启用新版 `intent.txt`，并将版本保留到已排队的旧轮次完成。使用自定义提示词目录的站点，将新版 `intent.txt` 加入当前目录后发布。新版 Worker 遇到旧 Intent 输出时可继续本地回答和附件问答。 [Docker 提示词发布](../deploy/docker/README.md)


附件与基础工具的浏览器验收使用 `node backend-go/scripts/verify-attachment-qa.mjs`。本地测试栈需启动 MinIO，幻灯片位图由 LibreOffice Impress 和 Poppler 生成。脚本上传本地夹具、固定日期测试的排队时刻，并使用模拟 Intent、视觉、OCR 和回答模型。
