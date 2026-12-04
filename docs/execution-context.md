# 执行过程、网页证据和上下文验证

## 路由与输入上限

2026 年 12 月 4 日，使用生产凭证解析器为两条路由发出合成流式请求，预留输出均为 2,048 token。校验文本要求准确返回上下文首尾两个代号。

| 路由 | 应用窗口 | 默认有效输入 | 近上限实际输入 | 首字 | 端到端 |
| --- | ---: | ---: | ---: | ---: | ---: |
| Lucoo `deepseek-v4.1-flash` | 1,000,000 | 997,952 | 997,890 | 25.35 秒 | 25.35 秒 |
| DeepSeek 官方 `deepseek-v4-flash` | 1,000,000 | 997,952 | 997,865 | 8.49 秒 | 8.71 秒 |

两条路由均找回首尾代号。补充探测在略高的输入量也成功，表中的 1,000,000 是应用支持的窗口。默认匹配实际供应商地址和模型名。目录中显式配置的窗口、预留输出及分词方式优先。其他路由沿用各自目录配置及项目原有默认值。DeepSeek 路由使用 `o200k_base` 作输入估算，界面单独标记上游返回的真实用量。 [供应商规格](https://api-docs.deepseek.com/zh-cn/quick_start/pricing/) · [请求结果](evidence/context-route-probes.jsonl)

Go Worker、Runtime 和内网 Nginx 的长请求采用 16 MiB 上限。Runtime 最多接收 4,095 条对话消息，系统消息另计。公网用户消息继续走独立请求限额。

## 真实 Worker 验收

- Lucoo 长对话共 203 条模型消息，Worker 估算输入 997,279 token，供应商报告实际输入 996,997 token，回答找回了历史首尾的两个校验码。本轮端到端 36.90 秒，首字 36.89 秒。合成历史包含英文长文本和嵌入式中文记录。 [回答与轨迹](evidence/turn-long-lucoo.json)
- 「搜索一下人工智能最新进展」真实返回 10 条结果，尝试读取 3 页，其中 2 页返回正文，1 页超时。最终提交 2 份正文和 8 份搜索摘要。逐条核对回答中的网页引用，均属于提交的证据。完整运行 48.58 秒，首字 41.47 秒。早先基线按 2,048 字节容纳 2 份裁剪后的摘要，修订版为各来源分配起始证据，再扩充正文。 [回答与轨迹](evidence/turn-web-lucoo.json)
- Docker Nginx 夹具验证内网 stream 和 summary 可以转发 5 MiB 请求，超过 16 MiB 返回 413，公网和其他内网端点仍走原有限额。

## 压缩评测

同一条 Lucoo 路由、同一问答提示词及固定网页出处，两种合成历史长度各跑三个检查点，每次检查七项。长组完整历史的末次请求约 6,850 输入 token。压缩组每次把离开近期窗口的片段合并进上次成功的摘要。每题的支持证据、模型原始答案、token、回退原因和首字时间见报告。 [完整报告](evidence/context-compression-lucoo.json)

| 方法 | 正确 | 压缩失败 | 回答输入 / 输出 token | 压缩输入 / 输出 token | 首字中位数 | 端到端中位数 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 完整历史 | 42/42 | 0 | 17,790 / 1,741 | 0 / 0 | 4.89 秒 | 6.34 秒 |
| 仅近期轮次 | 6/42 | 0 | 1,044 / 855 | 0 / 0 | 3.93 秒 | 4.52 秒 |
| 现有滚动摘要 | 36/42 | 1 | 2,476 / 1,201 | 13,336 / 18,995 | 49.00 秒 | 49.33 秒 |
| 候选提示词滚动摘要 | 29/42 | 3 | 3,671 / 1,242 | 15,972 / 14,929 | 50.60 秒 | 51.43 秒 |

表格采用同一批复测数据，压缩组首字时间包含同步压缩。候选摘要复用时，短组 3/7、首字 3.34 秒，长组 7/7、首字 14.09 秒。三次压缩失败的供应商结束原因是 `length`，另一次超时。供应商报告的部分压缩输出用量超过请求的 1,024 token，表格按实际响应累加，超时缺少用量。首轮独立跑测的正确数依次为 42、6、28、24，两个摘要组各有三次失败。此次保留现有摘要策略，达到实际预算才同步压缩。


## 按需重跑

通过环境变量或既有凭证解析器配置授权路由。下面的命令从仓库根目录运行。

```sh
node backend-go/scripts/probe-context-route.mjs
node backend-go/scripts/eval-context-compression.mjs
```

路由探测使用 `CONTEXT_PROBE_URL`、`CONTEXT_PROBE_KEY` 和 `CONTEXT_PROBE_MODEL`。可设置 `CONTEXT_PROBE_WORDS`、`CONTEXT_PROBE_PARAMETERS` 和 `CONTEXT_PROBE_RESERVE`。压缩评测使用 `CONTEXT_EVAL_URL`、`CONTEXT_EVAL_KEY` 和 `CONTEXT_EVAL_MODEL`，可用 `CONTEXT_EVAL_PARAMETERS` 固定供应商参数，用 `CONTEXT_EVAL_REPORT` 指定报告路径。实测 Lucoo 使用 `{"reasoning_effort":"low"}`。官方直连窗口探测使用 `{"thinking":{"type":"disabled"}}`。

真实 Worker 验收需要可用的独立测试数据库与加载本分支提示词的测试 Runtime。设置 `TEST_DATABASE_URL`、`LLM_RUNTIME_URL`、`RUNTIME_SERVICE_TOKEN`、`VERIFY_LIVE_CONFIG_VERSION`、`VERIFY_LIVE_MODEL` 后执行：

```sh
(cd backend-go && VERIFY_LIVE_CONTEXT=1 go test -count=1 -run '^TestLiveExecutionContext$' -v ./internal/backend)
```

已有部署需要发布新版 `intent.txt` 来启用宽泛查询的搜索后读取路径。 [提示词发布](../deploy/docker/README.md#提示词热发布)
