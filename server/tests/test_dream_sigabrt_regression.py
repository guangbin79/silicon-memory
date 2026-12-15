"""ag-1b5d40 回归：dream worker 进程隔离——GGML abort 家族进程死不再报废四相位。

2026-12-15 02:00 实证：GGML abort（SIGABRT）Python 层不可捕获，dream CLI 单进程
内嵌 GGML 推理，一次 abort＝apply 静默停摆两晚。修复＝GGML 推理放 worker 子进程：
worker 死于信号 → 编排面显式 stderr＋BM25-only 降级重跑（rc=0、报告 degraded）。
用例全走真 CLI 子进程（进程死无法在 pytest 进程内断言）；模型文件用假桩
（available 只查存在性，惰性加载前 worker 已被注入钩子杀死，不触真模型）。
"""
import json
import os
import subprocess
import sys
from pathlib import Path

SRC = Path(__file__).resolve().parents[1] / "src"

_DEGRADE_ENV = {
    "MEMORY_MODEL_PATH": "",
    "MEMORY_RERANK_MODEL": "",
    "MEMORY_DISTILL_MODEL": "",
}


def _run_dream_cli(data_dir: Path, model_path: str | None, fault: bool):
    env = {
        **os.environ,
        "PYTHONPATH": str(SRC),
        "MEMORY_DATA_DIR": str(data_dir),
        "MEMORY_RERANK_MODEL": "",
        "MEMORY_NOISE_SWEEP_AT": "off",
        "MEMORY_NOISE_PREFIXES": "[agora]",
    }
    env["MEMORY_MODEL_PATH"] = str(model_path) if model_path else ""
    if fault:
        env["MEMORY_DREAM_FAULT"] = "sigabrt"
    return subprocess.run(
        [sys.executable, "-m", "semantic_memory", "dream", "--apply"],
        capture_output=True, text=True, env=env, timeout=120, check=False)


def test_sigabrt_degrades_to_bm25_and_completes(tmp_path):
    """worker 被信号杀死 → 显式 stderr＋BM25-only 降级重跑：rc=0、报告 degraded 可辨。"""
    fake = tmp_path / "fake.gguf"
    fake.write_bytes(b"")  # available 只查存在性（惰性加载前 worker 已被钩子杀死）
    r = _run_dream_cli(tmp_path / "data", model_path=str(fake), fault=True)
    assert r.returncode == 0, f"rc={r.returncode}\nstderr={r.stderr[-3000:]}"
    report = json.loads(r.stdout.strip().splitlines()[-1])
    assert report["status"] == "degraded", report["status"]
    assert any(e.get("phase") == "worker" for e in report["errors"]), report["errors"]
    assert "GGML abort" in r.stderr  # A4：失败路径显式报错，不再 rcnull 静默
    # 降级重跑真完成四相位（day_state=apply 落锚，purge/noise 面在）
    assert "day_state" in report and "phases" in report
    assert set(report["phases"]) == {"supersede", "distill", "purge", "noise"}


def test_bm25_only_inline_never_hits_fault_hook(tmp_path):
    """BM25-only 无 GGML 崩溃面：无 worker、钩子不触发（fault 在场也不 abort）、报告 ok。"""
    r = _run_dream_cli(tmp_path / "data", model_path=None, fault=True)
    assert r.returncode == 0, f"rc={r.returncode}\nstderr={r.stderr[-3000:]}"
    report = json.loads(r.stdout.strip().splitlines()[-1])
    assert report["status"] == "ok", report["status"]
    assert not any(e.get("phase") == "worker" for e in report["errors"])


def test_degrade_env_disables_all_model_paths(tmp_path, monkeypatch):
    """降级契约：三空串 env → model_path/distill_model 全 None（BM25-only 形态）。"""
    for k, v in _DEGRADE_ENV.items():
        monkeypatch.setenv(k, v)
    monkeypatch.setenv("MEMORY_DATA_DIR", str(tmp_path))
    monkeypatch.delenv("XDG_DATA_HOME", raising=False)
    from semantic_memory.config import Config

    cfg = Config.from_env()
    assert cfg.model_path is None
    assert cfg.distill_model is None
    assert cfg.rerank_model is None
