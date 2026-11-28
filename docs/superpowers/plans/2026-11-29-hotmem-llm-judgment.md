# 热记忆 LLM 判断四件套 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 落地批准设计四项——tool 源入蒸馏队列、重排指令配置缝＋记忆场景默认、夜扫 suspicious 池 LLM 复核（report-only 默认）、golden eval 前后对比定阈值。

**Architecture:** 写侧扩面只动路由集合一处；读侧走「配置缝＋构造期注入」，召回调用点零改动；夜扫复核挂在现有 noise_sweep 尾段，蒸馏器加 review 模式复用其模型槽与容错链路；eval 用既有 CLI 飞轮前后对照。

**Tech Stack:** Python 3（stdlib http.server + sqlite3 + llama_cpp）、pytest、Node（opencode 插件，仅读不改）。

**Spec:** `docs/superpowers/specs/2026-11-29-hotmem-llm-judgment-design.md`

## Global Constraints

- TDD：每项先写失败测试再实现；全量 pytest 绿才提交。
- 一切 pytest/构建命令后台发射＋零占用等待（bg-wait 纪律，禁同步阻塞）。
- LLM 复核三铁律：verdict 非 "drop" 一律 keep（宁漏勿误）；模型不可用/解析失败不删（fail-open）；删除仅软删（forget），report-only 默认。
- 线性历史：feature 分支上逐 task commit，rebase/ff-only，禁 merge commit；非主支不并主。
- 代码注释中文、风格对齐既有文件（事故溯源式简注）。
- 不做：同步直写门、读侧第二层 LLM、Consolidator 接复核、读阈值盲调。

## Review Focus

1. **tool 高频捕获撑爆蒸馏队列** → 入队复用既有 distill_batch 阈值＋_spawn_flush，无需新逻辑；Task 1 测试钉 tool 入队计入 pending。
2. **LLM 复核误删好记忆** → 非 drop 即 keep＋report-only 默认＋软删可逆；Task 3 测试钉三态。
3. **review 输出畸形（围栏/截断/未知 uid）** → 容错解析＋未知 uid 忽略；Task 3 测试钉。
4. **instruct 配置空串造坏 prompt** → 空串回落内置默认；Task 2 测试钉。
5. **eval 前后非同一 golden** → 对比无效；Task 4 步骤钉死同一 --golden 路径文件。
6. **W 门对 tool 的拒收语义漂移** → 既有 test_rest.py:570 覆盖，Task 1 改动后保持绿即钉住。

---

### 执行前置：worktree 与基线

- [ ] 按 AGENTS.md 铁律签出 `../silicon-memory__wt-feat-llm-gate__<MMDDHHMM>`（自 main 新建分支 `feat/llm-gate`）；把未跟踪的 design/plan 两文档复制进 worktree 一并提交；`tools.opencode.session.move` 把会话工作目录切到 worktree。
- [ ] 基线快照（Task 4 的对照物，须在任何读侧改动前取得）：`semantic-memory golden --out /tmp/opencode/eval-golden.jsonl`（同一文件前后共用）；`semantic-memory eval --golden /tmp/opencode/eval-golden.jsonl > /tmp/opencode/eval-baseline.json`。CLI 须从本仓源码解析（`python -m semantic_memory`＋PYTHONPATH=server/src 验证），报告留 /tmp，golden 含私人遥测**不入库**。

### Task 1: tool 源并入蒸馏队列

**Files:**
- Modify: `server/src/semantic_memory/server.py:515`（QUEUED_SOURCES）
- Test: `server/tests/test_rest.py`（test_ingest_routing_queue_vs_direct，约 :372）

**Interfaces:**
- Produces: `QUEUED_SOURCES = frozenset({"compaction", "chat", "tool"})`；`AUTO_SOURCES` 不变（仍含 tool，W 门拒收语义不变）。

- [ ] **Step 1: 改测试先失败**——test_ingest_routing_queue_vs_direct 中 tool 断言从 `assert r.json()["uid"]` 改为 `assert r.json()["queued"] is True`；尾部 distill_queue 断言改为 `sorted(...) == ["chat", "compaction", "tool"]`；`stats()["total"]` 增量从 +2 改 +1（只剩 remember 直存）。测试名与 docstring 同步改（"tool/remember 直存不入队"→"tool 入队、remember 直存"）。
- [ ] **Step 2: 后台跑单测确认失败**：`pytest server/tests/test_rest.py::test_ingest_routing_queue_vs_direct -v`，期望 FAIL（queued 为 False）。
- [ ] **Step 3: 实现**——server.py:515 集合加 `"tool"`；行尾注释与 :567 附近路由注释同步；grep 全仓确认无其他依赖 tool 直存的断言（test_rest.py:570 W 门测试应保持绿）。
- [ ] **Step 4: 后台跑 test_rest.py 全文件＋test_noise.py**，期望全 PASS。
- [ ] **Step 5: Commit** `feat: tool 源并入蒸馏队列，自动捕获全路经 LLM 判断`（含 design/plan 文档首commit或并入此处）。

### Task 2: 重排指令配置缝＋记忆场景默认

**Files:**
- Modify: `server/src/semantic_memory/config.py`（字段 :132 区＋env 解析 :257 区）
- Modify: `server/src/semantic_memory/reranker.py:34`（DEFAULT_INSTRUCT 值）与 `__init__`/`_score_all:198`
- Modify: `server/src/semantic_memory/server.py:177`（构造传入）
- Test: `server/tests/test_config_toml.py`、`server/tests/test_reranker.py`

**Interfaces:**
- Produces: `config.rerank_instruct: str`（env `MEMORY_RERANK_INSTRUCT` / toml `rerank_instruct`，空串回落内置默认）；`Reranker(model_path, device, budget_ms, instruct=DEFAULT_INSTRUCT)`，prompt 一律用构造期 instruct；`DEFAULT_INSTRUCT` 新值（spec 原文）："Given a query from a coding agent session, retrieve durable memories (bugs with root causes, weighed decisions, reusable pitfalls, preferences) relevant to the query"

- [ ] **Step 1: 失败测试**——test_config_toml.py 加：①默认值为上述原文；②env 设自定义串生效；③env 空串回落默认。test_reranker.py 加：`Reranker(None, instruct="X")._instruct == "X"`（None 路径不加载模型）与缺省 `_instruct == DEFAULT_INSTRUCT`。
- [ ] **Step 2: 后台跑两文件确认新测试 FAIL**。
- [ ] **Step 3: 实现**——config 加 `rerank_instruct: str` 字段与 `s("MEMORY_RERANK_INSTRUCT", "rerank_instruct", DEFAULT_INSTRUCT原文)`（空串即默认，注意 s() 语义对齐既有空串回落写法）；reranker `__init__` 加参存 `self._instruct`，:198 改 `format_prompt(self._instruct, ...)`；server.py:177 构造加 `instruct=cfg.rerank_instruct`。
- [ ] **Step 4: 后台跑 test_reranker/test_config_toml/test_rest/test_serve**，期望全 PASS（召回调用点零改动）。
- [ ] **Step 5: Commit** `feat: 重排判别指令场景化并开配置缝`。

### Task 3: 夜扫 suspicious 池 LLM 复核

**Files:**
- Modify: `server/src/semantic_memory/distiller.py`（review 模式：prompt/解析/review()）
- Modify: `server/src/semantic_memory/lifecycle.py:534`（noise_sweep 尾段）与 `:635`（daemon 传参）
- Modify: `server/src/semantic_memory/server.py:431`（端点）与 noise-sweep CLI 分支（:1256 区）
- Test: `server/tests/test_noise_sweep.py`、`server/tests/test_distiller.py`

**Interfaces:**
- Consumes: Task 1 后的 QUEUED_SOURCES（无直接依赖）；既有 `Distiller._slot/_load`、`store.get_many`、`store.forget`。
- Produces: `Distiller.review(entries: list[tuple[str, str]]) -> list[dict] | None`（entries=(uid, content)，返回 `[{uid, verdict: "keep"|"drop", reason}]`，任一批失败整体 None）；`noise_sweep(store, dry_run=False, page_size=200, distiller=None, llm_apply=False) -> dict`（report 新增 `llm_review` 键：str "skipped" 或 `{reviewed, dropped, applied}`，仅 suspicious 非空时挂键；`suspicious[].llm_verdict` 可选字段）；CLI `--llm-apply`；HTTP body `llm_apply`（只认 JSON 布尔）。

- [ ] **Step 1: 失败测试**——test_distiller.py：①`_parse_review` 容错（围栏/前后闲话/逐对象抢救——镜像 _parse 测试写法）；②verdict 归一（"Drop"/"DROP"/未知值 → "drop"/"keep"）；③畸形输入 → None。test_noise_sweep.py（伪 distiller：固定 review() 返回值）：④report-only：suspicious 条目带 llm_verdict、库中 deleted=0；⑤llm_apply=True：drop 者 soft-deleted（deleted=1）、keep 者不动；⑥review() 返回 None：`llm_review=="skipped"`、零删除；⑦distiller=None：skipped；⑧dry_run＋llm_apply 同真：报告照常、零删除。
- [ ] **Step 2: 后台跑两文件确认新测试 FAIL**。
- [ ] **Step 3: 实现**——distiller.py：`REVIEW_SYSTEM_PROMPT`（判存废，JSON 数组输出，每元素 uid/verdict/reason）＋`format_review_prompt(entries)`（每条 content 截 512 字符，批 ≤MAX_BATCH_TEXTS）＋`_parse_review`（未知 uid/畸形元素丢弃）＋`review()`（镜像 _distill_group 的槽获取/熔断/异常分层：硬件类 None、解析抖动也 None——复核无重试队列，fail-open 即跳过）。lifecycle.py：noise_sweep 尾段（分页循环后）对 suspicious uids `store.get_many` 取原文→`distiller.review`→verdict 挂回 suspicious→`llm_apply and not dry_run` 时对 drop 者 `store.forget`（循环已结束，无分页补偿问题）；报告 `llm_review` 键。server.py：端点 body 取 `llm_apply` 并传 `distiller`；CLI 加 `--llm-apply` 旗标传 `distiller`；serve() 的 `start_noise_sweep_daemon` 传 distiller（daemon 内 llm_apply 恒 False＝report-only）。
- [ ] **Step 4: 后台跑 test_noise_sweep/test_distiller/test_rest/test_lifecycle**，期望全 PASS。
- [ ] **Step 5: Commit** `feat: 夜扫 suspicious 池交蒸馏器 LLM 复核（report-only 默认）`。

### Task 4: eval 前后对比定阈值

**Files:**
- 无代码文件必改；产出记录到 `docs/agents/knowledge/log.md`（裁定一行式，遵守 AGENTS.md 清单纪律）。

**Interfaces:**
- Consumes: 前置步的 `/tmp/opencode/eval-golden.jsonl` 与 `/tmp/opencode/eval-baseline.json`；Task 2 后的代码。

- [ ] **Step 1: 同 golden 重跑**：`semantic-memory eval --golden /tmp/opencode/eval-golden.jsonl > /tmp/opencode/eval-instruct.json`（源码解析同前置步）。
- [ ] **Step 2: 对比 recall@k/MRR**——并列两报告；新指令 recall@3/@5 或 MRR 降幅 >5% 视为回归信号。
- [ ] **Step 3: 裁定并记录**——①无回归：0.5 不动，log.md 记一行裁定（新默认指令＋eval 前后数字＋结论）；②有回归：先试 `MEMORY_RECALL_MIN_RERANK` 微调重 eval（数据定值），仍回归则默认指令回退为官方模板、只留配置缝，同样记录裁定。**无数据不改默认值。**
- [ ] **Step 4: 后台跑全量 pytest**，绿后 review-loop 评审（≤3 轮至绿），绿后提交推送分支（不并主）。log.md 变更随最终 commit。
