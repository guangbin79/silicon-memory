# Knowledge Log

## [2026-11-07] ingest | cli-retrieval-entry
- Bootstrap 知识层并沉淀 CLI 检索入口语义：`memory query` 是 dedup 查重别名，跨层检索真入口是 `knowledge query`；两 README FAQ 表格曾错指前者，已修 @383c334
- Types: Bug Experience
## [2026-11-11] ingest | unified-lifecycle
- 沉淀统一生命周期控制面结论：公开面＝load/settle/maintain/promote/retire 根命令（不加 cycle 前缀），旧 memory/knowledge 为兼容适配器；夜间调度单一拥有者（外部 02:00 maintain --apply＋MEMORY_NOISE_SWEEP_AT=off，standalone 留内置 03:30）；热维护走本地 semantic-memory CLI 不依赖 HTTP token；集成测试夹具须 git 化带独立 origin @f8ea3e1 @5a25c4a @cd8adf0(dotfiles) @772736e @3a88c2e
- Types: Decision/Strategy/Bug Experience/Module Info
## [2026-11-18] ingest | injection-quality
- 沉淀热记忆注入质量门与展示格式结论：/recall 出口统一终门（is_task_event_noise 过滤历史回执＋MEMORY_RECALL_MIN_RERANK 默认 0.5、低分整条丢弃、gate_degraded 停注入保手动查询）；注入块元数据前置＋正文缩进＋meta 折行防伪造列 0；TUI 只剥面板壳而模型上下文永远保留完整 <semantic-memory> 边界；冲突指引退役入口修正为 memory_supersede/silicon-memory retire @c4b8d15 @7446ee3 @65d3dd8 @64850c9 @7d3a98a @e57f266 @f5322ef
- Types: Decision/Strategy/Bug Experience/Module Info
## [2026-11-18] ingest | injection-quality
- 沉淀 injection-quality/symlink-store-capture-commit：Git 2.43 把 symlink 字面绝对路径的 pathspec 判 outside repository（rev-parse 能解析真实仓根也不行），gitCommitStore 改 `fs.realpathSync` 后 root/add/staged/commit 全链用 realStore；提交失败走 `capture-commit-failed id/stage/rc/error` 结构化输出且 capture rc 保持 0 防重复 @c1240e7 @237d5bd
- Types: Bug Experience
## [2026-11-18] ingest | injection-quality
- 沉淀 injection-quality/conflict-threshold（冲突标注阈值默认 cos 0.90：969 条 live decision 下 0.60 有 7542 对、0.90 仅 41 对，域外 fail-fast，⚠ 仅候选信号人工裁决）与 injection-quality/noise-credential-hardening（验证门/交付链回执覆盖收敛、`Credential <task-id>` 行首族＋无冒号 token 变体硬拒、分隔符匹配限行内防跨行误杀；noise-sweep 收口后活动库 3841 条、凭据谓词/粗筛均 0、noise 测试 83 passed） @1ca5c52 @d87b83d @dc0f412 @be1ec09 @789e5f3 @4265f07
- Types: Decision
## [2026-11-26] ingest | dream-retention
- 沉淀 dream（做梦）任务群知识（任务 ag-4b1d5d＋ag-581248 已合并 @1b41b0c @bc4e05c）：裁定链四条——取消 LLM 裁决（正确＝反复记忆的结果、复活重裁＝正确性机制本身）、LWW 键＝updated_at＋实例指针无人工豁免（人工仅立法与平局）、外层根命令砍除（引擎面 server 子命令／机面 maintain --apply 唯一入口／人面 notify 邮件）、经验层强度键＝reuses.md 只读聚合不回写 frontmatter；Bug×2——capture 预检闸「关键词重叠」谓词退化（停用词＋CJK 二元组＋共享键≥2 修复）、verify 门裸 pytest 下 CLI 子进程须 PYTHONPATH=src
- Types: Decision/Bug Experience

## [2026-11-26] ingest | dream-retention
- 沉淀 dream-retention/graded-retention-deferred：Nature 分裂吸引子论文评估＝架构同构验证（数据/控制面分离↔分裂吸引子、去抑制写入↔capture 三信号、行为边界锁存↔压缩前冲刷、复馈存活↔touch 再确认），唯一候选「按确认次数分级 TTL 视界」证据门控暂不做（判据＝dream 报告复活量），零代码变更
- Types: Decision

## [2026-11-29] ingest | hotmem-llm-gate
- 沉淀热记忆 LLM 判断四件套（写侧 tool 源并入 QUEUED_SOURCES 全自动捕获过蒸馏判断；夜扫 suspicious 池交蒸馏器 LLM 复核三铁律＝非 drop 即 keep/失败 skip/软删须 --llm-apply，模型侧序号回判防 uid 抄写失败；重排判别指令开 MEMORY_RERANK_INSTRUCT 配置缝；eval 数据裁定默认回退官方模板——场景版纯排序回归 recall@1 0.170→0.120、MRR 0.185→0.151，三档阈值逐位相同证排序本身变差）＋ Bug×2：run_eval 走 hybrid_recall 不过 rest_recall 阈值门，eval 验证不了 MEMORY_RECALL_MIN_RERANK（反过来可当排序/闸回归分离器）；终闸三分册评审加固×3（llama_cpp n_ctx 溢出 ValueError 曾被误包 CUDA 故障致重启级熔断——ValueError 先于硬件包装 re-raise＋复核拼接总额截 MAX_INPUT_CHARS；复核 prompt 未剥 <|im_end|>/<|im_start|> 可伪造 system 轮操纵 verdict——_sanitize_for_prompt 收口；HTTP llm_apply 布尔强转字符串真值 fail-unsafe——只认 JSON 布尔） @360181e @8bad009 @d968c31 @26dacb3 @07136b5
- Types: Decision/Strategy/Bug Experience

## [2026-12-29] ingest | recall-fail-open
- 沉淀 recall 降级链不归零：Bug×2（余弦地板清零归零——弱相关域/global 域 BM25 词面命中被 0.45 地板全灭、kept 空保 pre-floor 序 fail-open 修复；rerank 预算核算——CPU 降级态 _BudgetExceeded 风暴＋已算分整体丢弃被 gate 新预算双倍重算，改保已核算前缀＋截断 log）＋ Strategy（零命中三面对照诊断法：REST/MCP/project 三面对照＋快照分层 bisect，02:00 GPU 降级时间线相关≠因果，project 作用域是查询方上下文变量勿当服务端回归） @a602fd9 @40f738b @ab8e74e
- Types: Bug Experience/Strategy

## [2026-12-22] ingest | dream-retention
- 沉淀 dream-retention/capture-gate-conflicts-with-disposition：capture 预检闸已处置豁免集合在 related/supersedes 外纳入第三处置 conflicts-with（结论对立→草稿 frontmatter 链申报豁免放行＋汇报显式说明对立、勿静默入库），处置提示追加对立行；lint.sh v8 §9 配对 conflicts-with 悬空引用检查（只报不修）；selfcheck 未申报 rc2 store 零接触／申报豁免 rc0 @6ecc67d
- Types: Decision
