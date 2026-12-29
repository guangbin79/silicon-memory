# Knowledge Index

## 模块列表

| Module | Description | Summary Path | Detail Directory |
|--------|-------------|--------------|------------------|
| cli-retrieval-entry | CLI 检索入口语义：`memory query` 是 dedup 查重别名，跨层检索真入口是 `knowledge query` | ./docs/agents/knowledge/modules/cli-retrieval-entry.md | ./docs/agents/knowledge/modules/ |
| unified-lifecycle | 统一生命周期控制面：`load/settle/maintain/promote/retire` 为公开根命令，旧 `memory`/`knowledge` 为兼容适配器；夜间调度单一拥有者（外部 02:00 `maintain --apply`＋`MEMORY_NOISE_SWEEP_AT=off`） | ./docs/agents/knowledge/modules/unified-lifecycle.md | ./docs/agents/knowledge/modules/ |
| injection-quality | /recall 出口质量门（回执噪声过滤＋MEMORY_RECALL_MIN_RERANK 相关度门）与 opencode 注入块格式/TUI 展示边界：面板剥壳、模型上下文保留完整 `<semantic-memory>` 边界 | ./docs/agents/knowledge/modules/injection-quality.md | ./docs/agents/knowledge/modules/ |
| dream-retention | 做梦记忆巩固：全机械 LWW＋复活重裁；预检闸与 verify 门教训 | ./docs/agents/knowledge/modules/dream-retention.md | ./docs/agents/knowledge/modules/ |
| hotmem-llm-gate | 热记忆「该不该记」LLM 判断：写侧 QUEUED_SOURCES 全自动过蒸馏判断、读侧 Qwen3-Reranker 逐条判决＋MEMORY_RECALL_MIN_RERANK 阈值门，夜扫复核三铁律与终闸加固 | ./docs/agents/knowledge/modules/hotmem-llm-gate.md | ./docs/agents/knowledge/modules/ |
| recall-fail-open | recall 降级链不归零契约：余弦地板清零保底（FTS 词面证据保底）、rerank 预算部分核算、零命中三面对照诊断法（时间线相关≠因果） | ./docs/agents/knowledge/modules/recall-fail-open.md | ./docs/agents/knowledge/modules/ |
