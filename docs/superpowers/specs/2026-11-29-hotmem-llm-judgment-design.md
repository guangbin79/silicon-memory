# 热记忆 LLM 判断四件套设计

> 2026-11-29 可行性盘点落地。盘点结论：写侧 LLM 判断半覆盖（chat/compaction 过蒸馏器，tool/remember 直写），读侧全覆盖（Qwen3-Reranker 逐条判决＋0.5 阈值）。

## Intent

补写侧判断缺口、场景化读侧判断指令、用 eval 数据校准阈值。**不**加同步直写门、**不**叠读侧第二层 LLM——可行性阶段已否决（延迟/显存竞争/1.7B 复核大模型倒挂/与现有阈值重叠）。

## 现状锚点

| 事实 | 位置 |
|---|---|
| `QUEUED_SOURCES = {compaction, chat}`，tool 直写 | server.py:515 |
| tool 捕获＝插件 `captureTool` 发 800 字符产物，kind=artifact | server/integrations/opencode/memory.ts:552 |
| tool 直写无历史理由（import commit e5517a5 既有，无专门 rationale） | git log pickaxe |
| 重排指令硬编码通用网页搜索模板 `DEFAULT_INSTRUCT` | reranker.py:34,198 |
| 阈值已可配（`MEMORY_RECALL_MIN_RERANK` 默认 0.5） | config.py:132,257 |
| 夜扫：确定性谓词删＋三弱信号 suspicious 只报告 | lifecycle.py:534 |
| 蒸馏器私有模型槽（与 Reranker 各自常驻，不分时） | server.py:170-180 |

## 四项变更

### 1. tool 源并入蒸馏队列（写侧扩面）

`QUEUED_SOURCES` 加 `"tool"`。行为变化（有意）：
- tool 产物从直存（verbatim artifact）改为入队过蒸馏器 LLM 判断；多数将被按 transient bookkeeping 丢弃——这正是垃圾减量目的；有实质内容者被改写为 typed 条目。
- 蒸馏失败 fail-open 原文直存（既有行为不变）；`kind`/`tool-capture` tags 由蒸馏器重派生，原值丢失（可接受）。
- W 写侧门次序在入队判定之前，tool 的 unresolvable_project 拒收语义不变。

### 2. 夜扫 LLM 复核（存量边界复核）

`noise_sweep` 扩一档：现有三弱信号 suspicious 池（词表法分不清的边界样本，2026-11-03 实证的「带实质尾注」层）交蒸馏模型批量判「值得留吗」。
- Distiller 加 `review(entries)` 方法：自有 review prompt（每条 keep/drop + 一句理由，JSON 输出），复用现有模型槽/加载生命周期/容错解析。
- 应用：report-only 默认（suspicious 报告附 `llm_verdict`）；`--apply` 才对判 drop 者执行 forget 软删。
- fail-open：模型不可用/解析失败 → 不删不判，报告标 `llm_review: "skipped"`。
- 接线：`noise_sweep(store, distiller=None)` 可选参数；serve 内置夜扫与 `noise-sweep` CLI/端点在拿得到 core 时传入；单飞锁沿用。

### 3. 重排指令场景化（读侧）

- `Reranker.rerank` 增 instruct 透传，`config.py` 加缝：`MEMORY_RERANK_INSTRUCT` / toml `rerank_instruct`，缺省用新内置默认。
- 新默认（保持 Qwen3-Reranker 官方 "Given ... retrieve ..." 句式骨架）：
  "Given a query from a coding agent session, retrieve durable memories (bugs with root causes, weighed decisions, reusable pitfalls, preferences) relevant to the query"
- 官方支持 task-specific instruct，非滥用模板。

### 4. 阈值校准（读侧，不盲调）

项 3 改变分数分布 → 现有 golden eval（`semantic-memory eval`）前后各跑一次，对比命中与分布；0.5 是否动、动到多少由数据定。**无数据不动默认值**——本项可能产出"不改"结论。

## Non-goals

- 同步直写 LLM 门（否决理由见 Intent）
- 读侧第二层 LLM 判断
- 云端 Consolidator 接入复核
- 读阈值盲调

## 验收

1. `server/tests/test_rest.py`：tool 源断言 queued=True、直写路 remember 不变
2. `server/tests/test_noise_sweep.py`：LLM 复核三态（report-only / apply / fail-open skipped）
3. `server/tests/test_reranker.py`＋`test_config_toml.py`：instruct 配置缝与默认值
4. eval 前后对比报告归档（项 4 产出，阈值裁定记录在案）

## 测试与实施顺序

项 1 → 项 3 → 项 2 → 项 4（eval 须在新 instruct 落地后跑）。全量 TDD；构建/测试一律后台发射＋零占用等待；完成后走评审循环至绿再提交。
