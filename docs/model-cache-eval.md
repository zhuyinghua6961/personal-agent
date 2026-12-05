# 模型缓存专项评测

## 生产参考点

用户提供的 6 次正式回答累计输入 41,045 Token，命中 44 Token，加权命中率为 0.11%。样本的供应商、模型分布、首字延迟与实付费用未提供。

## 配对回放

`agent-runtime/scripts/cache-eval.ts` 使用同一组资料、提问、模型参数和固定历史答案对照两种上下文组装。每组进行三轮。基线按历史问答和本轮选取资料重建，候选保留已提交证据并增量追加。独立的会话标识隔离两组缓存，交替运行顺序。压缩组在第三轮替换成同一事实的简短摘要。

24 组覆盖普通对话、网页和论文、PDF、Word、Excel、CSV、PPT、工具结果、压缩、网页更新、模型和供应商切换场景。回放输入使用固定文本及来源标识，应用集成测试另行覆盖真实文件解析、网页快照和主回答前的模型回退。

| 指标 | 基线 | 优化后 |
| --- | ---: | ---: |
| 全部输入 Token | 83,904 | 141,988 |
| 全部命中 Token | 0 | 83,968 |
| 全部轮次加权命中率 | 0% | 59.14% |
| 追问轮次加权命中率 | 0% | 89.05% |
| 追问事实匹配 | 23 / 48 | 48 / 48 |
| 追问引用匹配 | 23 / 48 | 48 / 48 |
| 全部轮次模拟成本（USD） | 0.177024 | 0.167240 |
| 追问模拟成本（USD） | 0.078564 | 0.068780 |
| 首字延迟 | 待实测 | 待实测 |

配对回放共 144 次模拟请求。命中按共同前缀计算，模拟费率为每百万输入 2 USD、缓存输入 0.5 USD、输出 8 USD。保留证据使模拟总输入增加 69.2%，模拟总成本降低 5.5%。事实和引用由固定夹具匹配。模型兼容字段和真实应用请求的持久化由独立集成用例验证。70%～90% 的真实上游目标、生产费用及首字变化仍待验收。

## 运行方式

在仓库根目录运行模拟评测。现有 50 条 Harness 按原工作流按需运行。

```sh
npm exec --prefix agent-runtime -- tsx agent-runtime/scripts/cache-eval.ts
```

真实回放由操作员向隔离环境注入 `CACHE_EVAL_URL`、`CACHE_EVAL_KEY` 和 `CACHE_EVAL_MODEL`。默认只测 2 组且一共 12 次调用，可用 `--cases=chat-preference,web-paper-method` 指定样本。OpenAI Responses 设置 `CACHE_EVAL_PROTOCOL=responses`。模型切换可指定 `CACHE_EVAL_SECOND_MODEL`。费率由 `CACHE_EVAL_PRICES` 提供，JSON 字段为每百万 Token 的 `input`、`cachedInput`、`output` 和可选 `cacheWrite`。报告默认输出到 `/tmp/personal-agent-cache-eval.json`。

```sh
npm exec --prefix agent-runtime -- tsx agent-runtime/scripts/cache-eval.ts --live
```

真实验证先检查缓存字段覆盖，再按供应商、路由、用途和轮次汇总。费用由供应商用量乘当期费率估算。账单需要另行核对，工具附加费、阶梯价与合同折扣由计费侧确认。首字以 Runtime 收到的第一段可见回答为准。

## 上线与统计口径

- 应用 Go 数据库迁移 `0190_model_cache.sql`，并发布 Go API、Worker、Agent Runtime 和内网网关配置。管理后台「模型缓存」页仅所有者可见。
- 通过 API 环境变量 `MODEL_CACHE_PRICES_USD` 配置费率，键为“供应商 ID/上游模型”。例如 `{"provider/model":{"input":2,"cachedInput":0.5,"output":8,"cacheWrite":0}}`。输入费率应用于全部输入，写入费率是附加费。未知费率保留为空。
- 统计一行对应一次实际派发。真实重试各自留一行。上报重试复用同一调用 ID。聚合只用同时有实际输入和缓存命中量的记录计算加权比例，并展示覆盖。历史主回答可用的输入与输出通过迁移回填，历史缓存字段保留为空。
- 主回答、Intent、压缩、视觉、OCR 模型和标题生成均可统计。未流式返回可见文本的请求只记录总耗时。应用步骤状态可反映响应通过模型调用后才发现的业务校验错误。
- Worker 保存本轮实际组装的增量消息。历史网页通过已有快照和选段记录恢复。历史附件与工具文本只在有提交记录时精确回放。新附件删除时清除关联轮次的增量上下文。超预算时使用已有压缩和最近历史回退，命中会随前缀变化而下降。
- OpenAI 官方域名使用按会话及模型派生的路由键和供应商默认缓存保留。DeepSeek 与兼容网关沿用各自自动缓存与用量能力。模型、凭据、提示词或偏好变更会影响匹配。短请求也可能低于上游的缓存门槛。 [Manus](https://manus.im/blog/Context-Engineering-for-AI-Agents-Lessons-from-Building-Manus) · [DeepSeek](https://api-docs.deepseek.com/zh-cn/guides/kv_cache/) · [OpenAI](https://developers.openai.com/api/docs/guides/prompt-caching)
