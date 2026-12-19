# Harness v1 评测

这套评测在本地按需运行。从仓库根目录启动 `auth-test`。开发环境依赖与 Go 后端本地运行相同。 [Go 后端本地运行](../backend-go/README.md)

```sh
node backend-go/scripts/stack.mjs start auth-test
export TEST_DATABASE_URL="$(node --input-type=module -e "import { localConfig } from './backend-go/scripts/local-config.mjs'; console.log(localConfig('auth-test').dsn)")"
export HARNESS_REPORT=/tmp/personal-agent-harness.json
(cd backend-go && HARNESS_EVAL=1 go test -count=1 -run '^TestHarnessEval$' -v ./internal/backend)
```

评测以 50 条既有题和 1 条文件交付题驱动真实 Go Worker 的领取、上下文构建、流式读取与终态写入。模拟 Runtime 独立记录调用参数及提交给模型的消息。OCR 使用本地 PDF 夹具和 Poppler 栅格化，固定识别文本。评测以独立调用记录、数据库轨迹和回答模型收到的证据核对步骤、状态、依赖、引用及取消。报告写入 `HARNESS_REPORT` 指定的文件。 [原有题集](../backend-go/scripts/fixtures/harness-eval-v1.jsonl) · [文件交付题](../backend-go/scripts/fixtures/harness-eval-export.jsonl)

每题报告有编排判定、可确定的回答检查、证据与评分细则。提交的固定回复已逐题按细则核对。复核记录同时绑定回答、证据和评分细则的摘要。内容变化时，报告将该题标成 `pending`。可将同结构的复核 JSON 指定给 `HARNESS_REVIEWS`。夹具回复的判定只适用于这些固定回复。

## 真实 Intent

使用隔离的测试 Runtime。其目录须包含已授权的 Intent 模型，Redis 中须发布带结构化 `intent.txt` 的提示词版本。请通过环境设置测试 Runtime 的 `LLM_RUNTIME_URL`、`RUNTIME_SERVICE_TOKEN`、目录模型 ID `HARNESS_INTENT_MODEL` 和 `HARNESS_INTENT_PROMPT_VERSION`。如果使用后端发布的模型目录，还需设置 `HARNESS_INTENT_CONFIG_VERSION`。

```sh
(cd backend-go && HARNESS_REAL_INTENT=1 HARNESS_REPORT=/tmp/personal-agent-harness-real-intent.json \
  go test -count=1 -run '^TestHarnessEval$' -v ./internal/backend)
```

真实 Intent 模式提交用户请求、候选链接、附件元数据和固定日期。期望路由和评分细则留在评分侧。网页、OCR 和聊天模型使用固定夹具。两个真实模式均跳过专门注入无效 Intent 响应的 H50。

Intent 对支持关闭思考的模型显式关闭思考。普通模型使用默认请求。已知具备推理能力却无法关闭思考的模型由内置 DeepSeek 官方 V4 Flash 接替，使用现有的内置能力 API Key，并显式关闭思考。调用轨迹中的 `actualModelId` 记录实际接替的模型。当前没有内置密钥时，该次调用失败并沿用现有的候选模型回退流程。

## 真实 Intent 与回答模型

在同一隔离 Runtime 配置聊天模型，再设置其目录 ID `HARNESS_ANSWER_MODEL`。`HARNESS_REAL_ANSWER=1` 同时启用真实 Intent 和回答，并使用与回答模型匹配的上下文预算。Search、Fetch、OCR 和文件存储由固定夹具提供。测试进程不需要生产数据库。

```sh
(cd backend-go && HARNESS_REAL_ANSWER=1 HARNESS_REPORT=/tmp/personal-agent-harness-live.json \
  go test -count=1 -run '^TestHarnessEval$' -v ./internal/backend)
```

可将 `-run` 改为 `^TestHarnessEval$/^(H29|H36|H39|H51)$`，先验证部分取证失败、附件与网页对照、历史链接追问和 Markdown 文件交付。H51 检查落库的文件记录、上传的正文与引用。报告记录模型和配置版本、编排结果、澄清问题、工具调用数，以及有聊天正文流式事件的轮次的首字耗时和分组 P50/P95。导出成品与结构化澄清使用各自的终态。

自动检查引用是否指向实际提交给模型的来源。任务完成和结论是否得到来源支持，按每题的 `AnswerRubric` 人工复核。使用报告的 `ReviewDigest` 写入 `HARNESS_REVIEWS`，并填写 `pass` 或 `fail` 及理由。报告单独显示待复核数量。比较两次结果时固定题集、提示词、模型配置和证据。

## 2026-12-18 部署机基线

通过部署机 v0.10.0 的 Runtime 运行合成用例。配置版本为 `5a1680d5-2711-4b29-bcbd-da41c90634f4`，提示词版本为 `a7f579cf82de99dd33618b19cb5b355e51b3f71b5943131605f1f8a232775c91`。目录指定 `lucoo/deepseek-v4.1-flash`。回答使用该模型，Intent 调用由 Runtime 回退到 `builtin-deepseek/deepseek-v4-flash`。

真实 Intent 加固定回答的 50 题中，45 题选路匹配、43 题编排通过。H36–H39 的 Intent 都被 Go 校验拒绝。对 H36 和 H39 另取同类请求复核，分别观察到对 PDF 页提出只支持幻灯片和图片的视觉调用，以及将从未读取的历史链接判成已有快照。

| 真实回答抽样 | 首字 | 耗时 | 工具调用 | 实际结果 |
| --- | ---: | ---: | ---: | --- |
| H29 部分取证失败 | 9.26 秒 | 13.99 秒 | 2 | 说明候补规则未核实，来源以裸链接呈现，缺少 Markdown 引用 |
| H36 附件与网页对照 | 44.20 秒 | 46.05 秒 | 0 | 保留附件证据，Intent 被拒后未取网页 |
| H39 历史链接追问 | 6.84 秒 | 6.85 秒 | 0 | Intent 被拒，未读历史链接 |
| H51 对照后导出 | — | 41.74 秒 | 2 | Markdown 文件成功上传，两个维护时段均正确且有有效快照引用 |

四题中两题编排通过，一题通过回答自动检查。耗时取自单次合成用例，每题样本量为 1。

## 2026-12-19 Intent 复测

沿用上面的部署机模型和提示词版本，只替换本地 Go Worker 的 Intent 校验逻辑。真实 Intent 50 题中，选路匹配从 45 提升到 49，编排通过从 43 提升到 47。此前被拒绝的 H36–H39 均通过编排。真实回答四题中，三题通过自动检查。H39 给出了正确的 21 天和对应快照，引用采用自动链接格式，未通过现有 Markdown 引用检查。

## 发布

已有站点通过 Redis 提示词发布流程启用新版 `intent.txt`，并将版本保留到已排队的旧轮次完成。使用自定义提示词目录的站点，将新版 `intent.txt` 加入当前目录后发布。新版 Worker 遇到旧 Intent 输出时可继续本地回答和附件问答。 [Docker 提示词发布](../deploy/docker/README.md)


附件与基础工具的浏览器验收使用 `node backend-go/scripts/verify-attachment-qa.mjs`。本地测试栈需启动 MinIO，幻灯片位图由 LibreOffice Impress 和 Poppler 生成。脚本上传本地夹具、固定日期测试的排队时刻，并使用模拟 Intent、视觉、OCR 和回答模型。
