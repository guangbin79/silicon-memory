# Hotmem LLM Gate

> Last updated: 2026-11-29

## Overview
- 热记忆「该不该记」LLM 判断的写读两侧覆盖与四件套落地（2026-11-29 设计 docs/superpowers/specs/2026-11-29-hotmem-llm-judgment-design.md）
- 写侧：chat/compaction/tool 皆入蒸馏队列过 LLM 判断（QUEUED_SOURCES），显式 remember 靠调用方三信号（不加服务内同步门——延迟/显存/1.7B 复核大模型倒挂）
- 读侧：Qwen3-Reranker 逐条判决＋MEMORY_RECALL_MIN_RERANK 阈值＝主力质量门，判别指令可配置（MEMORY_RERANK_INSTRUCT）
- Key files: ./server/src/semantic_memory/{server,distiller,lifecycle,reranker,config}.py
- See also: [injection-quality](injection-quality.md)、[unified-lifecycle](unified-lifecycle.md)

## Decision

### 重排默认指令回退官方模板（2026-11-29）
- **Id:** hotmem-llm-gate/instruct-revert-by-eval
- **Source:** 8bad009, 26dacb3
- **裁定:** 记忆场景版默认指令在 golden eval 上纯排序回归（n=200：recall@1 0.170→0.120、recall@3 0.200→0.185、recall@5 0.200→0.190、MRR 0.185→0.151，超 5% 阈）→ 默认回退官方网页搜索模板，场景版经 MEMORY_RERANK_INSTRUCT 显式启用
- **归因（2026-11-29 诊断，三变体同候选集对照）:** 主因＝训练分布错位——0.6B reranker 按官方指令微调，场景措辞致全局分数塌方（期望条目均分 0.98→0.56）＋逐条排序洗牌（Spearman 0.43），真实查询 recall@1 0.157→0.098 为主损；次因＝类别收窄（无类别清单的精简版仍回归但较轻）；golden 偏差为次要（4 个 @5 丢例全是「回执查询→期望条目也是回执」的噪声对噪声，场景版把真知识顶上去反被判输——eval 量的是复现旧行为）。另证：官方指令下非期望条目均分 0.756>0.5，读口阈值在官方分布下几乎不咬人；分离度场景版反升（0.224→0.281）但排序噪声吃掉收益
- **Prevention:** 换重排指令默认值前必须跑 eval 前后对照；窄微调模型（reranker 类）禁用改指令做领域适配——正路是领域数据微调或保持官方指令＋既有过滤面；golden 系旧管线注入遥测，其「正确集」含历史噪声，评估新排序器时须分桶（真查询/回执查询）看

### 夜扫 LLM 复核三铁律（2026-11-29）
- **Id:** hotmem-llm-gate/llm-review-iron-rules
- **Source:** d968c31
- **规则:** ①verdict 非 drop 一律 keep（宁漏勿误）②模型不可用/解析失败 skip 不删（fail-open）③实删仅软删且 llm_apply 显式开启（daemon 恒 report-only，CLI --llm-apply 才实清）
- **接线:** noise_sweep(store, distiller=None, llm_apply=False)；模型侧序号回判（uid 不进模型防长 hex 抄写失败），应用侧映射回 uid；**dream 接线（2026-11-29 部署裁定）**：dream 相位 4 以 `distiller＋llm_apply=apply` 调 noise_sweep——02:00 外部 cron `maintain --apply`→`dream --apply` 夜扫真删（与确定性噪声删除同一 apply 通道），白天 report-only 只出 verdict；standalone 夜扫 daemon 恒 report-only 不变

## Bug Experience

### eval 验证不了阈值门（2026-11-29）
- **Id:** hotmem-llm-gate/eval-no-threshold-path
- **Source:** 26dacb3
- **Symptom:** MEMORY_RECALL_MIN_RERANK 0.4/0.3/0.0 三档 eval 数字逐位相同
- **Root cause:** run_eval 走 hybrid_recall，不过 rest_recall 出口的 min_rerank 门——eval 只量纯排序
- **Prevention:** 调阈值门别用 eval 验证；须打真实 /recall 观测 filter_stats.low_score。反过来该特性可当「排序回归 vs 闸回归」分离器用

### 复核路评审加固×3（2026-11-29 终闸三分册发现，全 TDD 修复）
- **Id:** hotmem-llm-gate/review-hardening
- **Source:** 评审修复 commit（fix(review)）
- **B-W1 n_ctx 溢出误判硬件故障:** llama_cpp prompt≥n_ctx 在推理前抛普通 ValueError；_generate_review 曾把 CUDA 路径一切异常包成 _GpuInferenceError→quarantine+trip＝重启级全局熔断。修复＝ValueError 先于硬件包装 re-raise＋format_review_prompt 拼接总额截 MAX_INPUT_CHARS（512×5 高密度字符批实测 7866 tok 顶破 4096）。既有 _generate（蒸馏路）同机制未动（触发密度 ≥2.05 tok/字符，改动面外记 deferred）
- **C-F2 复核 prompt 模板轮劫持:** 条目内容可含 <|im_end|>/<|im_start|> 原文拼接伪造 system 轮操纵 verdict（实测复现）。修复＝_sanitize_for_prompt 剥离 IM 特殊 token＋信封标记（ENTRIES/END/TEXT）
- **C-F3 llm_apply 布尔强转 fail-unsafe:** HTTP body "llm_apply": "false" 字符串真值翻 True。修复＝`body.get("llm_apply") is True` 只认 JSON 布尔；dry_run 误真方向安全保持 bool() 不动
- **Prevention:** 手工拼 chat 模板嵌入不可信内容一律先剥模板特殊 token；llama_cpp 异常分类＝ValueError（良性：溢出/响应形状）≠RuntimeError（CUDA）；HTTP 布尔参数删除类开关禁 bool() 强转

### C-F1 维持现状：升域判定留模型（2026-11-29 用户裁定）
- **Id:** hotmem-llm-gate/scope-judgment-stays-llm
- **Source:** 终闸 C 册 warning＋用户裁定
- **裁定:** 「是否跨项目」＝「是否项目特有」判定继续由蒸馏模型按内容执行（prompt 既有规则），不机械化（机械化候选＝自动捕获蒸馏产物一律落来源 project 域、global 只留显式 remember——被否）。理由：注入面已有 `<semantic-memory>` 参考资料非指令的安全边界声明兜底，且 chat 路本就同信任模型；代价＝格式合法的毒内容仍可经模型升域至 global（接受面）
- **Prevention:** 若日后把注入内容当高信任消费（如自动执行记忆里的命令类内容），本条须重开

代码指纹: QUEUED_SOURCES, Distiller.review, _parse_review, noise_sweep, _llm_review_suspicious, _sanitize_for_prompt, format_review_prompt, DEFAULT_INSTRUCT, rerank_instruct, ./server/src/semantic_memory/{server,distiller,lifecycle,reranker,config}.py
