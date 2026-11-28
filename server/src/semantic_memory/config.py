"""集中式配置：env > <data_dir>/config.toml > 内置默认（D4）。

文件键 = env 同名蛇形全集（Config 全字段，如 model_path/rerank_model/
distill_model/device/token/db_path/host/port/cloud_*）；tomllib 标准库读取，
零新依赖；不存在 → 空；语法错 → ValueError 带文件路径与行号（tomllib
消息内含"at line X"）→ 启动失败指明文件。write_config 供 setup 子命令
写文件（任务 8 接线）：含密钥字段（token/cloud_api_key）→ chmod 600。
"""
from __future__ import annotations

import json
import math
import os
import tomllib
from dataclasses import dataclass
from pathlib import Path

from .paths import default_db_path, resolve_data_dir
from .reranker import DEFAULT_INSTRUCT

CONFIG_FILENAME = "config.toml"
_SECRET_KEYS = ("token", "cloud_api_key")  # 写文件时触发 chmod 600 的密钥字段


def config_file_path() -> Path:
    return resolve_data_dir() / CONFIG_FILENAME


def load_config_file(path: Path | None = None) -> dict:
    """读 config.toml：不存在 → {}；语法错/编码错 → ValueError（含文件与行号）。"""
    p = path or config_file_path()
    try:
        raw = p.read_bytes()
    except FileNotFoundError:
        return {}
    try:
        return tomllib.loads(raw.decode("utf-8"))
    except (tomllib.TOMLDecodeError, UnicodeDecodeError) as e:
        raise ValueError(f"config.toml 无法解析（{p}）: {e}") from e


def write_config(data_dir: Path, values: dict) -> Path:
    """setup 写 config.toml：平铺标量 k=v；含密钥字段 → chmod 600。

    值限标量（str/int/float/bool/Path）；None 跳过（未配置不落盘）。
    整文件重写（setup 一次性成文，无增量合并语义）。
    """
    lines = []
    for k in sorted(values):
        v = values[k]
        if v is None:
            continue
        if isinstance(v, bool):
            rendered = "true" if v else "false"
        elif isinstance(v, (int, float)):
            rendered = repr(v)
        else:
            rendered = json.dumps(str(v))  # JSON 字符串转义是合法 TOML 基本串
        lines.append(f"{k} = {rendered}")
    data_dir.mkdir(parents=True, exist_ok=True)
    path = data_dir / CONFIG_FILENAME
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")
    if any(k in values for k in _SECRET_KEYS):
        os.chmod(path, 0o600)
    return path


# ---- 显存判据（2026-11-09 重排，取代 2026-10-29 固定阈值 5312MiB——
# 固定阈值在显存不足以运行时仍加载，6GB 卡重排器 100% 超时 fail-open）----
# 锚点（2026-11-07 真机实证）：0.6B Q8 权重 ~700MB → 嵌入器懒加载热态 1944MiB，比值≈2.8。
VRAM_PER_FILE_MIB = 2.8  # 每 MiB 权重的常驻显存系数（Q8 GGUF 锚点，Q4/Q8 通用近似）
VRAM_MARGIN = 1.2        # 判定余量：需 = 预估 × 1.2（吸收 nvidia-smi 记账差与迟到占用）
RERANK_GGUF_NAME = "qwen3-reranker-0.6b-q8_0.gguf"  # auto 常规路径文件名（单一事实源）

# ---- 蒸馏 auto 选型（2026-11-17）：整卡总显存 >6GiB → 4B，≤6GiB → 1.7B。
# 用总显存非空闲：选型是卡级稳定属性，不随瞬时占用翻转（rerank 用空闲——那是启停判据，语义不同）。
DISTILL_SMALL_GGUF_NAME = "Qwen3-1.7B-Q4_K_M.gguf"               # auto ≤6GiB 卡
DISTILL_LARGE_GGUF_NAME = "Qwen3-4B-Instruct-2507-Q4_K_M.gguf"  # auto >6GiB 卡
DISTILL_AUTO_LARGE_MIN_MIB = 6 * 1024


def estimate_vram_mib(model_path: Path | None) -> int | None:
    """按权重文件大小预估常驻显存（MiB）；未配置/文件缺失 → None。"""
    if model_path is None:
        return None
    try:
        size_mib = model_path.stat().st_size / 2**20
    except OSError:
        return None
    return math.ceil(size_mib * VRAM_PER_FILE_MIB)


def vram_need_mib(estimate: int | None) -> int:
    """判定需求线：预估 × 1.2 余量（ceil）；判定与日志的单一事实源。"""
    return math.ceil((estimate or 0) * VRAM_MARGIN)


def auto_rerank_enabled(free_mib: int | None, device: str, *,
                        embedder_mib: int = 0, rerank_mib: int = 0) -> bool:
    """auto 模式判定（2026-11-09）：嵌入器预留后，剩余显存装不下重排器预估×1.2 → 关。

    显存为代理判据（算力无可靠探测，超时已有 fail-open 兜底）。
    cpu 无显存约束恒开；探测不可得（None）宁可降级不赌 OOM。
    """
    if device == "cpu":
        return True
    if free_mib is None:
        return False
    return free_mib - embedder_mib >= vram_need_mib(rerank_mib)


def auto_distill_model_name(total_mib: int | None, device: str) -> str | None:
    """auto 蒸馏选型：>6GiB → 4B，≤6GiB → 1.7B；cpu/探测失败 → None（蒸馏关，不赌 OOM）。"""
    if device == "cpu" or total_mib is None:
        return None
    return DISTILL_LARGE_GGUF_NAME if total_mib > DISTILL_AUTO_LARGE_MIN_MIB else DISTILL_SMALL_GGUF_NAME


@dataclass(frozen=True)
class Config:
    db_path: Path
    host: str
    port: int
    token: str | None          # REST 侧车鉴权；None 表示仅本机回环保护
    model_path: Path | None    # Qwen3-Embedding-0.6B GGUF；None → 纯 BM25 降级
    embed_dim: int
    device: str                # cuda（默认）| cpu
    recall_limit_default: int
    rrf_k: int                 # RRF 常数，经典值 60
    inject_boost: float        # 遥测反哺强度：score × (1 + α·ln(1+注入次数))；0 = 关闭
    recall_min_cosine: float   # 纯向量命中（无 BM25 支持）的余弦门限；0 = 关闭
    recall_max_cosine: float   # 冗余上限：纯向量命中 cos 高于此值出局（过近=冗余）；1.0 = 关闭
    recall_min_rerank: float   # 统一相关度门：当前查询重排分低于此值出局；0 = 关闭（纯 BM25/重排关闭部署不受影响）
    conflict_min_sim: float    # decision 冲突聚簇候选余弦阈值（高置信近邻，非 lifecycle.NEAR_LO 介入带下沿）；无 0=关闭档——0.0＝全标，想几乎关闭设 1.0
    # ---- 跨项目图谱（查询侧派生边：取代链/共注入/同义跨域；见 graph.py）----
    cross_project: bool       # MEMORY_CROSS_PROJECT=0 关闭（默认开）
    cross_limit: int          # /recall 项目查询追加的跨项目条目上限（不占主配额）
    cross_sim: float          # synonym 边的跨项目近邻余弦阈值
    # ---- 生命周期维护（调用面：启动钩子 + CLI，刻意不在 MCP 工具面）----
    ttl_artifact_days: int     # artifact 类 TTL；0 = 不过期
    ttl_injection_days: int    # 注入遥测 TTL；0 = 不过期
    ttl_stale_days: int        # 使用度留存：fact/artifact 未召回超此天数清除；0 = 关闭
    maintenance_on_start: bool # 启动时跑维护例程
    noise_sweep_at: str        # 夜扫噪声清扫每日定点 "HH:MM"；调度线程常驻服务内
    dedup_sim: float           # 向量近似去重阈值（同 project 内）
    # ---- 重排（completions logprobs 法；调用面接线在 hybrid 召回）----
    rerank_model: Path | None  # Qwen3-Reranker GGUF；None → 重排关闭（RRF 序直出）
    rerank_auto: bool          # True → 启动时按空闲显存自动决定（auto 模式）
    rerank_candidates: int     # 送入重排的候选条数（RRF 融合后截取）
    rerank_budget_ms: int      # 单次 rerank 总预算（毫秒）；超时整体 fail-open
    rerank_instruct: str       # 判别指令（记忆场景默认；空串回落内置默认，防空 prompt）
    # ---- 蒸馏（Qwen3-1.7B 非思考；调用面：flush_distill_queue + 三路触发）----
    distill_model: Path | None  # 蒸馏 GGUF；None → 蒸馏关闭（原文直存）
    distill_auto: bool          # True → 启动时按整卡总显存自动选型 1.7B/4B（auto 模式，2026-11-17）
    distill_batch: int          # distill_queue pending ≥ 此数即触发 flush；0 = 关闭批量触发
    # ---- 云端整合通道（OpenAI 兼容 /chat/completions；默认开 + 三道安全带）----
    cloud_base_url: str         # 端点；空 = 通道关闭
    cloud_api_key: str          # 空 = 关闭
    cloud_model: str            # 空 = 关闭
    cloud_enabled: bool         # MEMORY_CLOUD_ENABLED=0 显式 kill switch（优先于 env 存在性）
    cloud_daily_max_calls: int  # 每日调用硬顶；进程内存计数，服务重启即重置
    cloud_daily_max_tokens: int # 每日 token（估算）硬顶
    cloud_batch_n: int          # 待整合候选 ≥ 此数自动触发整合

    # ---- 服务发现（agent 自举：MEMORY_PORT=0 随机端口时靠它找到服务）----
    discovery_file: Path | None  # 启动后写入 {url,port,pid,...}；None = 不写
    allow_bm25_only: bool       # 启动门恒放行开关（任务 9/R2）：纯 BM25 显式合法
    noise_prefixes: tuple[str, ...] = ()  # 任务事件噪声前缀表（决策 11 泛化缝；公开默认空=惰性）
    # ---- dream（做梦：groom 定时调用的记忆自动整理统一面；全机械 LWW）----
    pair_sim: float = 0.92      # 同域近重配对余弦阈值（检测面）
    max_per_night: int = 200    # 遗忘限速：每自然日取代对上限（跨 invocation 记账）
    fold_sim: float = 0.95      # /recall 注入前近重折叠余弦阈值（读取面止血）

    @classmethod
    def from_env(cls) -> "Config":
        file_cfg = load_config_file()  # 语法错在此抛出 → 启动失败指明文件

        def s(env: str, key: str, default: str = "") -> str:
            """str 档：env > 文件 > 默认；env/文件值均剥首尾空白（检查/取值一致）。"""
            v = os.environ.get(env)
            if v is not None:
                return v.strip()
            fv = file_cfg.get(key)
            return default if fv is None else str(fv).strip()

        def _prefixes_cfg(env_v, file_v):
            """list 档：env 逗号分隔 > toml 列表 > ()；元素剥空白，空段丢弃。"""
            raw = env_v if env_v is not None and env_v.strip() else (file_v if file_v is not None else "")
            if isinstance(raw, (list, tuple)):
                return tuple(str(x).strip() for x in raw if str(x).strip())
            return tuple(x.strip() for x in str(raw).split(",") if x.strip())

        def opt(env: str, key: str) -> str | None:
            """可选档：env 在场（含空串，原样不剥）→ 否则文件键；全无 → None。"""
            v = os.environ.get(env)
            if v is not None:
                return v
            fv = file_cfg.get(key)
            return None if fv is None else str(fv)

        def _bool(env: str, key: str, default: bool, env_literal) -> bool:
            """布尔档：env 按既有字面语义（env_literal）；文件 TOML 原生 bool。"""
            v = os.environ.get(env)
            if v is not None:
                return env_literal(v)
            fv = file_cfg.get(key)
            if fv is None:
                return default
            if isinstance(fv, bool):
                return fv
            if isinstance(fv, str):  # 宽容：字符串 "1"/"true"
                return env_literal(fv.strip())
            raise ValueError(f"config.toml 字段 {key} 应为布尔，得到 {type(fv).__name__}")

        # ---- 模型路径三件（空串=显式禁用的既有语义逐字段保留） ----
        model = opt("MEMORY_MODEL_PATH", "model_path")
        # 门禁 PASSED（.omo/evidence/rerank-gate.md 2026-10-16：recall@5 0.939≥基线 0.909）
        # 后默认启用：全未配置 → <data_dir>/models/ 常规路径（文件存在即生效，缺失优雅关闭）
        # 三态：缺省/"auto" → 按显存自动；"" → 显式关；路径 → 显式开。
        # 旧缺省（键缺省即恒开）由 auto 取代（2026-10-29）：小卡自动降级，免手工改配置。
        rerank_raw = opt("MEMORY_RERANK_MODEL", "rerank_model")
        if rerank_raw is None:  # 键缺省 → auto；""（显式禁用）必须原样保留
            rerank_raw = "auto"
        rerank_raw = rerank_raw.strip()
        rerank_auto = rerank_raw.lower() == "auto"
        rerank_model = "" if rerank_auto else rerank_raw
        # 与 rerank 同三态（2026-11-17）：缺省/"auto" → 按整卡总显存选型；"" → 显式关；路径 → 显式开
        distill_raw = opt("MEMORY_DISTILL_MODEL", "distill_model")
        if distill_raw is None:
            distill_raw = "auto"
        distill_raw = distill_raw.strip()
        distill_auto = distill_raw.lower() == "auto"
        distill_model = "" if distill_auto else distill_raw

        db_path = Path(s("MEMORY_DB_PATH", "db_path") or default_db_path())
        discovery = opt("MEMORY_DISCOVERY_FILE", "discovery_file")
        if discovery is None:
            discovery_file: Path | None = db_path.with_name(db_path.name + ".server.json")
        elif discovery.strip().lower() in ("", "off", "none"):
            discovery_file = None
        else:
            discovery_file = Path(discovery)
        conflict_min_sim = float(s("MEMORY_CONFLICT_MIN_SIM", "conflict_min_sim", "0.90"))
        if not 0.0 <= conflict_min_sim <= 1.0:
            raise ValueError(f"conflict_min_sim 应在 0~1，得到 {conflict_min_sim}")
        return cls(
            db_path=db_path,
            host=s("MEMORY_HOST", "host", "127.0.0.1"),
            port=int(s("MEMORY_PORT", "port", "8765")),
            token=s("MEMORY_TOKEN", "token") or None,
            model_path=Path(model) if model else None,
            embed_dim=int(s("MEMORY_EMBED_DIM", "embed_dim", "1024")),
            device=s("MEMORY_DEVICE", "device", "cuda").lower(),
            recall_limit_default=int(s("MEMORY_RECALL_LIMIT", "recall_limit_default", "5")),
            rrf_k=int(s("MEMORY_RRF_K", "rrf_k", "60")),
            inject_boost=float(s("MEMORY_INJECT_BOOST", "inject_boost", "0.15")),
            recall_min_cosine=float(s("MEMORY_RECALL_MIN_COSINE", "recall_min_cosine", "0.45")),
            recall_max_cosine=float(s("MEMORY_RECALL_MAX_COSINE", "recall_max_cosine", "0.92")),
            recall_min_rerank=float(s("MEMORY_RECALL_MIN_RERANK", "recall_min_rerank", "0.5")),
            conflict_min_sim=conflict_min_sim,
            cross_project=_bool(
                "MEMORY_CROSS_PROJECT", "cross_project",
                True, lambda v: v != "0"),
            cross_limit=int(s("MEMORY_CROSS_LIMIT", "cross_limit", "2")),
            cross_sim=float(s("MEMORY_CROSS_SIM", "cross_sim", "0.90")),
            ttl_artifact_days=int(s("MEMORY_TTL_ARTIFACT_DAYS", "ttl_artifact_days", "90")),
            ttl_injection_days=int(s("MEMORY_TTL_INJECTION_DAYS", "ttl_injection_days", "90")),
            ttl_stale_days=int(s("MEMORY_TTL_STALE_DAYS", "ttl_stale_days", "180")),
            maintenance_on_start=_bool(
                "MEMORY_MAINTENANCE_ON_START", "maintenance_on_start",
                True, lambda v: v == "1"),
            noise_sweep_at=s("MEMORY_NOISE_SWEEP_AT", "noise_sweep_at", "03:30"),
            noise_prefixes=_prefixes_cfg(os.environ.get("MEMORY_NOISE_PREFIXES"), file_cfg.get("noise_prefixes")),
            dedup_sim=float(s("MEMORY_DEDUP_SIM", "dedup_sim", "0.98")),
            rerank_model=Path(rerank_model) if rerank_model.strip() else None,
            rerank_auto=rerank_auto,
            rerank_candidates=int(s("MEMORY_RERANK_CANDIDATES", "rerank_candidates", "20")),
            rerank_budget_ms=int(s("MEMORY_RERANK_BUDGET_MS", "rerank_budget_ms", "1500")),  # 500→1500：2026-10-29 实测真实 20 候选热态 ~490ms，500 纯赌运气；1500 覆盖含首载冷调用
            rerank_instruct=s("MEMORY_RERANK_INSTRUCT", "rerank_instruct", DEFAULT_INSTRUCT) or DEFAULT_INSTRUCT,
            distill_model=Path(distill_model) if distill_model else None,
            distill_auto=distill_auto,
            distill_batch=int(s("MEMORY_DISTILL_BATCH", "distill_batch", "20")),
            cloud_enabled=_bool(
                "MEMORY_CLOUD_ENABLED", "cloud_enabled",
                True, lambda v: v != "0"),
            cloud_base_url=s("MEMORY_CLOUD_BASE_URL", "cloud_base_url"),
            cloud_api_key=s("MEMORY_CLOUD_API_KEY", "cloud_api_key"),
            cloud_model=s("MEMORY_CLOUD_MODEL", "cloud_model"),
            cloud_daily_max_calls=int(s("MEMORY_CLOUD_DAILY_MAX_CALLS", "cloud_daily_max_calls", "20")),
            cloud_daily_max_tokens=int(s("MEMORY_CLOUD_DAILY_MAX_TOKENS", "cloud_daily_max_tokens", "200000")),
            cloud_batch_n=int(s("MEMORY_CLOUD_BATCH_N", "cloud_batch_n", "30")),
            discovery_file=discovery_file,
            allow_bm25_only=_bool(
                "MEMORY_ALLOW_BM25_ONLY", "allow_bm25_only",
                False, lambda v: v == "1"),
            pair_sim=float(s("MEMORY_DREAM_PAIR_SIM", "pair_sim", "0.92")),
            max_per_night=int(s("MEMORY_DREAM_MAX_PER_NIGHT", "max_per_night", "200")),
            fold_sim=float(s("MEMORY_FOLD_SIM", "fold_sim", "0.95")),
        )
