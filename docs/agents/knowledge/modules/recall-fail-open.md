# Recall Fail-Open

> Last updated: 2026-12-29

## Overview
- 模块边界：recall 降级链的「不归零」契约——余弦地板、rerank 预算核算与零命中诊断方法论
- 不含出口质量门阈值语义（MEMORY_RECALL_MIN_RERANK gate 见 [injection-quality](injection-quality.md)）
- Key files: ./server/src/semantic_memory/hybrid.py, ./server/src/semantic_memory/reranker.py
- See also: [injection-quality](injection-quality.md)

## Bug Experience

### 余弦地板清零＝recall 归零断点（2026-12-29，ag-6b330eaa）
- **Id:** recall-fail-open/floor-total-kill
- **Source:** a602fd9, ag-6b330eaa
- **现象:** 查询在某 project 域「全面零命中」：BM25 词面命中 80 条但全部 cos ≤ 0.32，`min_cosine`（默认 0.45）地板把融合列表全灭；global 域同理（692 条活条目、2 条词面命中、cos 0.30-0.38 全灭）。
- **根因:** 地板过滤 `cos_map.get(u, 0.0) >= min_cosine` 对「词面过、语义弱」的域必然清零——这是 11-07 起的存量语义，不是新回归；零向量退化查询（vec 层降级但非 None）同样经非空全零 cos_map 触发。
- **修复:** kept 空则保 pre-floor 融合序（fail-open：任一层降级不得把召回归零，FTS 词面证据保底）。地板非清零场景的精度语义不变（test_min_cosine_gates_all_hits 逐条不变）。
- **勿混淆:** rerank gate（0.5 阈值）杀光低分条目是设计内精度行为（响应带 filter_stats.low_score），不属于降级链；地板清零才是「静默归零」（无任何响应痕迹）。

### rerank 预算核算：整体丢弃→部分保留（2026-12-29，ag-6b330eaa）
- **Id:** recall-fail-open/budget-partial-keep
- **Source:** 40f738b, ab8e74e
- **现象:** CPU 降级态下 20 候选永不满足预算 → `_BudgetExceeded` 每调用必发（server.log 风暴 6+ 次/小时），已算分全部丢弃，gate 侧新预算再算一遍未打分条目（双倍开销）。
- **修复:** 超预算 break 保已核算前缀（部分分数照常参与排序）；截断补 log（保留 n/N 候选）。`_BudgetExceeded` 异常类退役；契约拆分为「异常/加载失败 → None、预算耗尽 → 前缀列表（零核算为 []，非 None）」——gate 只认 None 置 gate_degraded，hybrid 只认真值列表。

## Strategy

### 零命中诊断：三面对照＋快照分层 bisect，时间线相关≠因果（2026-12-29）
- **Id:** recall-fail-open/zero-hit-diagnosis
- **Source:** ag-6b330eaa
- **Chosen:** recall「零命中」投诉先做三面对照（REST 直连 / MCP 工具 / 带 project 参数的同一查询）＋生产库快照（sqlite backup API 到 /tmp）上分层复现（FTS→vec→地板→rerank 逐层存活计数），归因前先排除查询方 project 作用域变量——跨项目隔离是 by design，换 project 即"命中"会制造假修复。
- **Reason:** ag-6b330eaa 实证：02:00 GPU→CPU 降级与零命中时间线强相关但非因果（代码 diff 为零、注入遥测 02:00:33 起正常流动）；真实断点是地板清零的存量语义遇上了「换 project 查询」的上下文变化。embedder 降级一致性核查结论：CPU 回退与 GPU 同模型同归一化，快照 9710 向量全 norm=1.0 零 NaN。
