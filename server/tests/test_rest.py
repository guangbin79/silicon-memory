"""REST 面与 API 路由测试：进程内 ThreadingHTTPServer(port 0) + http.client。

覆盖：health / ingest / recall / api stats / api memories(过滤分页) /
单条删除 / 批量维护双闸门（无 token 403、错票 401、对票 200）/
传输硬性属性（HTTP/1.1+Content-Length、411/415/400、500 JSON 兜底）/
Host 与 Origin 白名单 / 旧 MCP 工具面语义迁移（去重、kind 校验、
空查询、stats、forget——MCP 面已删，契约并入对应端点用例）。
server 模块在导入时按环境建库，本模块导入前指向临时库。
"""
import http.client
import os
import subprocess
import tempfile
import threading
from types import SimpleNamespace

import pytest

from conftest import raw_request

os.environ["MEMORY_DB_PATH"] = os.path.join(tempfile.mkdtemp(prefix="rest-"), "rest.db")
os.environ.pop("MEMORY_TOKEN", None)

from semantic_memory import gpu_breaker, server


def test_health(client):
    r = client.get("/health")
    assert r.status_code == 200
    body = r.json()
    assert body["status"] == "ok" and "db_bytes" in body


def test_ingest_and_recall_roundtrip(client):
    r = client.post("/ingest", json={
        "content": "REST 路由级测试：混合检索往返验证",
        "kind": "fact", "source": "test", "project": "rest-proj",
    })
    assert r.status_code == 200 and r.json()["uid"]
    r = client.post("/recall", json={"query": "往返验证", "limit": 5, "project": "rest-proj"})
    hits = r.json()["hits"]
    assert hits and "往返验证" in hits[0]["content"]


def test_ingest_dedup_via_rest(client):
    """旧 MCP memory_store 去重契约：重复内容刷新既有条目而非新增。"""
    body = {"content": "重复写入的 REST 条目", "kind": "fact", "source": "test"}
    u1 = client.post("/ingest", json=body).json()["uid"]
    r2 = client.post("/ingest", json=body).json()
    assert r2["uid"] == u1 and r2["deduped"] is True


def test_ingest_path_project_stored_normalized(client, monkeypatch):
    """/ingest 传工作区目录路径 → 库里存的是 git origin 归一化键。"""
    monkeypatch.setattr(subprocess, "run", lambda *a, **k: SimpleNamespace(
        returncode=0, stdout="git@github.com:acme/restrepo.git\n"))
    r = client.post("/ingest", json={
        "content": "归一化键存取验证 QX9norm", "kind": "fact", "source": "test",
        "project": "/home/me/restrepo"})
    assert r.status_code == 200
    # 检索/管理面按归一化键命中——路径字符串已不再是库内键
    monkeypatch.setattr(subprocess, "run", lambda *a, **k: SimpleNamespace(
        returncode=128, stdout=""))
    rows = client.get("/api/memories",
                      params={"project": "github.com/acme/restrepo"}).json()["memories"]
    assert any(m["content"] == "归一化键存取验证 QX9norm" for m in rows)


def test_api_stats_and_memories_filter(client):
    s = client.get("/api/stats").json()
    assert s["total"] >= 2
    assert s["by_kind"].get("fact", 0) >= 1  # 旧 MCP memory_stats 契约：按 kind 分布
    r = client.get("/api/memories", params={"project": "rest-proj", "limit": 10})
    assert all(m["project"] == "rest-proj" for m in r.json()["memories"])
    r = client.get("/api/memories", params={"kind": "decision"})
    assert all(m["kind"] == "decision" for m in r.json()["memories"])


def test_api_memories_pagination(client):
    for i in range(5):
        client.post("/ingest", json={"content": f"分页条目 {i}", "kind": "fact",
                                     "source": "test", "project": "page-proj"})
    page1 = client.get("/api/memories",
                       params={"project": "page-proj", "limit": 3, "offset": 0}).json()["memories"]
    page2 = client.get("/api/memories",
                       params={"project": "page-proj", "limit": 3, "offset": 3}).json()["memories"]
    assert len(page1) == 3 and len(page2) == 2
    assert {m["uid"] for m in page1}.isdisjoint({m["uid"] for m in page2})


def test_api_forget_single(client):
    """旧 MCP memory_forget/memory_list 契约：单条软删除 + 列表同步消失。"""
    uid = client.post("/ingest", json={"content": "将被删除的唯一条目 qx7delete",
                                       "kind": "fact", "source": "test"}).json()["uid"]
    assert client.delete(f"/api/memories/{uid}").json()["forgotten"] is True
    assert client.delete(f"/api/memories/{uid}").json()["forgotten"] is False
    # 遗忘后召回为空（FTS 触发器同步删除；查询词对本库唯一）
    assert client.post("/recall", json={"query": "qx7delete"}).json()["hits"] == []


def test_web_index_served(client):
    r = client.get("/")
    assert r.status_code == 200 and "semantic-memory" in r.text


# ---------- 鉴权与双闸门（运行时切换 cfg.token） ----------

@pytest.fixture()
def with_token():
    object.__setattr__(server.cfg, "token", "secret")
    yield
    object.__setattr__(server.cfg, "token", None)


def test_bulk_guard_403_without_token(client):
    r = client.post("/api/maintenance/purge", json={})
    assert r.status_code == 403 and "MEMORY_TOKEN" in r.json()["error"]


def test_bulk_guard_401_and_200_with_token(client, with_token):
    assert client.post("/api/maintenance/purge", json={}).status_code == 401
    assert client.post("/api/maintenance/purge", json={},
                       headers={"authorization": "Bearer bad"}).status_code == 401
    r = client.post("/api/maintenance/purge", json={},
                    headers={"authorization": "Bearer secret"})
    assert r.status_code == 200 and "total_removed" in r.json()


def test_noise_sweep_endpoint_llm_apply_strict_json_bool(client, with_token, monkeypatch):
    """C-F3：llm_apply 只认 JSON 布尔——字符串 "false" 真值不得翻转删除开关。"""
    captured = {}
    monkeypatch.setattr(server, "noise_sweep",
                        lambda store, **kw: captured.update(kw)
                        or {"scanned": 0, "forgotten": [], "suspicious": []})
    client.post("/api/maintenance/noise_sweep", json={"llm_apply": "false"},
                headers={"authorization": "Bearer secret"})
    assert captured["llm_apply"] is False  # 字符串真值＝fail-unsafe，拒收
    client.post("/api/maintenance/noise_sweep", json={"llm_apply": True},
                headers={"authorization": "Bearer secret"})
    assert captured["llm_apply"] is True


def test_noise_sweep_endpoint_bulk_guard_403_without_token(client):
    r = client.post("/api/maintenance/noise_sweep", json={})
    assert r.status_code == 403 and "MEMORY_TOKEN" in r.json()["error"]


def test_noise_sweep_endpoint_auth_and_dry_run(client, with_token):
    assert client.post("/api/maintenance/noise_sweep", json={}).status_code == 401
    assert client.post("/api/maintenance/noise_sweep", json={},
                       headers={"authorization": "Bearer bad"}).status_code == 401
    r = client.post("/api/maintenance/noise_sweep", json={"dry_run": True},
                    headers={"authorization": "Bearer secret"})
    assert r.status_code == 200 and r.json()["dry_run"] is True
    assert "scanned" in r.json() and "suspicious" in r.json()
    r = client.post("/api/maintenance/noise_sweep", json={},  # body 可带 dry_run:true（缺省 False）
                    headers={"authorization": "Bearer secret"})
    assert r.status_code == 200 and "dry_run" not in r.json()


def test_read_routes_require_auth_when_token_set(client, with_token):
    assert client.get("/api/stats").status_code == 401
    assert client.get("/api/stats",
                      headers={"authorization": "Bearer secret"}).status_code == 200
    # 写入信道同样受护
    assert client.post("/ingest", json={"content": "x"}).status_code == 401
    assert client.post("/idle").status_code == 401


# ---------- 传输硬性属性（stdlib http.server 评审钉死项） ----------

def test_http11_content_length_and_keepalive(client):
    """HTTP/1.1 + 每响应带准确 Content-Length + 同连接可复用。"""
    conn = http.client.HTTPConnection(client.host, client.port, timeout=10)
    try:
        for _ in range(2):
            conn.request("GET", "/health")
            r = conn.getresponse()
            body = r.read()
            assert r.status == 200 and r.version == 11
            assert int(r.headers["Content-Length"]) == len(body)
            assert r.headers["Content-Type"] == "application/json"
    finally:
        conn.close()


def test_204_no_body_no_content_length(client):
    r = client.post("/idle", json={})
    assert r.status_code == 204
    assert r._body == b""
    assert "Content-Length" not in r.headers  # RFC 7230：204 禁带


def test_unknown_path_404_including_mcp(client):
    """MCP 面已删：/mcp 及任意未知路径一律 404 JSON。"""
    assert client.get("/mcp").status_code == 404
    assert client.post("/mcp", json={}).status_code == 404
    assert client.get("/nope").status_code == 404


def test_host_allowlist_403(client):
    """DNS rebinding 防护：非回环 Host → 403（GET /health 亦不豁免）。"""
    out = raw_request(client.port,
                      b"GET /health HTTP/1.1\r\nHost: evil.example\r\n"
                      b"Connection: close\r\n\r\n")
    assert b" 403 " in out.split(b"\r\n", 1)[0] and b"host not allowed" in out


def test_missing_content_length_411(client):
    out = raw_request(client.port,
                      b"POST /ingest HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n")
    assert b" 411 " in out.split(b"\r\n", 1)[0]


def test_chunked_body_411(client):
    out = raw_request(client.port,
                      b"POST /ingest HTTP/1.1\r\nHost: 127.0.0.1\r\n"
                      b"Transfer-Encoding: chunked\r\nConnection: close\r\n\r\n")
    assert b" 411 " in out.split(b"\r\n", 1)[0]


def test_text_plain_rejected_415(client):
    """no-cors 盲写封堵：非 application/json 的 POST 一律 415（未落库）。"""
    before = server.store.stats()["total"]
    r = client.post("/ingest", data=b'{"content": "smuggled"}',
                    headers={"Content-Type": "text/plain"})
    assert r.status_code == 415
    assert server.store.stats()["total"] == before


def test_bad_json_400(client):
    r = client.post("/ingest", data=b"not-json{",
                    headers={"Content-Type": "application/json"})
    assert r.status_code == 400


def test_dispatcher_500_json_fallback(client, monkeypatch):
    def boom(body):
        raise RuntimeError("boom")
    monkeypatch.setattr(server, "rest_recall", boom)
    r = client.post("/recall", json={"query": "x"})
    assert r.status_code == 500 and r.json()["error"] == "internal server error"
    assert r.headers["Content-Type"] == "application/json"


# ---------- 写端点双重防 drive-by（Origin 白名单） ----------

def test_origin_evil_403(client):
    """浏览器跨源必带 Origin：非回环 Origin 的写请求 → 403（curl/插件不带→零摩擦）。"""
    r = client.post("/ingest", json={"content": "drive-by"},
                    headers={"Origin": "https://evil.com"})
    assert r.status_code == 403


def test_origin_loopback_allowed(client):
    """同源（Web UI 自身）写请求零摩擦：回环 Origin 放行。"""
    r = client.post("/ingest", json={"content": "同源写入验证 QXorg", "source": "test"},
                    headers={"Origin": f"http://127.0.0.1:{client.port}"})
    assert r.status_code == 200


# ---------- task10：project+global 两路召回 ----------

def _ingest(client, content, project=None):
    body = {"content": content, "kind": "fact", "source": "test"}
    if project:
        body["project"] = project
    return client.post("/ingest", json=body).json()["uid"]


def test_web_index_has_global_toggle(client):
    html = client.get("/").text
    assert 'id="global"' in html and "global_limit" in html


def test_global_merge_order(client):
    """global_limit=2：项目条目在前、全局补足其后，各占配额，is_global 如实标注。"""
    p1 = _ingest(client, "两路召回项目条目甲 QX10A", project="two-path")
    p2 = _ingest(client, "两路召回项目条目乙 QX10B", project="two-path")
    g1 = _ingest(client, "两路召回全局条目丙 QX10C")
    g2 = _ingest(client, "两路召回全局条目丁 QX10D")
    r = client.post("/recall", json={
        "query": "两路召回", "limit": 4, "project": "two-path", "global_limit": 2})
    hits = r.json()["hits"]
    assert set(h["uid"] for h in hits[:2]) == {p1, p2}
    assert set(h["uid"] for h in hits[2:]) == {g1, g2}
    assert len(hits) == 4
    assert [h["is_global"] for h in hits] == [False, False, True, True]
    # 全局条目不得挤占项目配额：limit=2 时结果全为项目条目
    r = client.post("/recall", json={
        "query": "两路召回", "limit": 2, "project": "two-path", "global_limit": 2})
    assert {h["uid"] for h in r.json()["hits"]} == {p1, p2}
    # 不传 global_limit（=0）：现状语义（BM25 通道本就不按 project 过滤）
    r0 = client.post("/recall", json={
        "query": "两路召回", "limit": 4, "project": "two-path"})
    assert {p1, p2} <= {h["uid"] for h in r0.json()["hits"]}
    # 旧 MCP 契约迁移：不传 project 时 global_limit>0 退化为全局检索（两路开关不改语义）
    r_all = client.post("/recall", json={
        "query": "两路召回", "limit": 4, "global_limit": 2})
    assert {p1, p2, g1, g2} <= {h["uid"] for h in r_all.json()["hits"]}


def test_global_fills_project_remainder(client):
    """项目命中不足 limit 时全局条目补足，但全局侧只出自己的 global_limit 配额。"""
    p = _ingest(client, "补足验证项目条目 QX10E", project="two-path")
    g1 = _ingest(client, "补足验证全局条目一 QX10F")
    g2 = _ingest(client, "补足验证全局条目二 QX10G")
    _ingest(client, "补足验证全局条目三 QX10H")
    hits = client.post("/recall", json={
        "query": "补足验证", "limit": 3, "project": "two-path",
        "global_limit": 2}).json()["hits"]
    assert [h["uid"] for h in hits[:1]] == [p]
    assert {h["uid"] for h in hits[1:]} == {g1, g2}
    assert len(hits) == 3


def test_global_zero_byte_identical(client):
    """global_limit=0 与改动前单路 hybrid_recall 输出完全一致（uid 序列 + 全字段）。"""
    old = server.hybrid_recall(
        server.store, server.embedder, query="两路召回", limit=4,
        project=server.resolve_project("two-path"),
        rrf_k=server.cfg.rrf_k, inject_boost=server.cfg.inject_boost,
        min_cosine=server.cfg.recall_min_cosine,
        max_cosine=server.cfg.recall_max_cosine,
        reranker=server.reranker,
        rerank_candidates=server.cfg.rerank_candidates,
    )
    assert client.post("/recall", json={
        "query": "两路召回", "limit": 4, "project": "two-path",
        "global_limit": 0}).json() == {"hits": old, "folded": 0}
    assert client.post("/recall", json={
        "query": "两路召回", "limit": 4, "project": "two-path",
        "global_limit": 0}).json() == {"hits": old, "folded": 0}


def test_recall_empty_query(client):
    """旧 MCP 契约迁移：空查询返回空集（不炸、不凑数）。"""
    assert client.post("/recall", json={"query": ""}).json()["hits"] == []


def test_recall_and_ingest_strips_lone_surrogates(client):
    """2026-11-26 事故回归：query/content 含未配对 UTF-16 代理（JS/JSON 层
    漏入的坏字符）曾打穿 BM25 兜底成 500——REST 边界剥除，两端点 200。"""
    gpu_breaker.reset_for_test()
    try:
        r = client.post("/recall", json={"query": "熔断回归 \ud85a 查询", "limit": 1})
        assert r.status_code == 200 and "hits" in r.json()
        r2 = client.post("/ingest", json={
            "content": "孤代理回归 \ud85a 内容", "source": "chat", "project": "surro"})
        assert r2.status_code == 200 and r2.json()["queued"] is True
        r3 = client.post("/ingest", json={
            "content": "兄弟字段回归 B1 入队", "source": "chat",
            "project": "pj\ud85a", "session_id": "s\ud85a"})
        assert r3.status_code == 200 and r3.json()["queued"] is True
        r4 = client.post("/ingest", json={
            "content": "兄弟字段回归 B1 直存", "source": "rememb\ud85ar",
            "project": "pj\ud85b", "tags": ["t\ud85a"]})
        assert r4.status_code == 200 and r4.json()["uid"]
        r5 = client.post("/recall", json={"query": "任意", "project": "pr\ud85a", "limit": 1})
        assert r5.status_code == 200 and "hits" in r5.json()
        assert gpu_breaker.tripped() is False
    finally:
        gpu_breaker.reset_for_test()


def test_store_rejects_invalid_kind(client):
    """旧 MCP 契约迁移：非法 kind 拒收——存储层 ValueError 仍在，端点面 500 兜底且不落库。"""
    with pytest.raises(ValueError):
        server.store.store(content="bad kind", kind="nonsense")
    before = server.store.stats()["total"]
    r = client.post("/ingest", json={"content": "bad kind entry", "kind": "nonsense", "source": "test"})
    assert r.status_code == 500 and r.json()["error"] == "internal server error"
    assert server.store.stats()["total"] == before


# ---------- task5：蒸馏缓冲路由 + 批量阈值 + /idle ----------

def _pending_count():
    return server.store.conn.execute(
        "SELECT COUNT(*) c FROM distill_queue WHERE status='pending'"
    ).fetchone()["c"]


def test_ingest_routing_queue_vs_direct(client):
    """路由断言：compaction/chat/tool 入队不直存；remember 直存不入队。"""
    mem_before = server.store.stats()["total"]
    r = client.post("/ingest", json={"content": "压缩入队验证 QX5q", "source": "compaction",
                                     "project": "queue-proj", "session_id": "s5"})
    assert r.status_code == 200 and r.json()["queued"] is True
    r = client.post("/ingest", json={"content": "聊天入队验证 QX5q", "source": "chat"})
    assert r.json()["queued"] is True
    r = client.post("/ingest", json={"content": "工具入队验证 QX5q", "source": "tool"})
    assert r.json()["queued"] is True
    r = client.post("/ingest", json={"content": "显式记住直存验证 QX5q", "source": "remember"})
    assert r.json()["uid"]
    rows = server.store.conn.execute(
        "SELECT source FROM distill_queue WHERE status='pending' AND content LIKE '%QX5q%'"
    ).fetchall()
    assert sorted(r["source"] for r in rows) == ["chat", "compaction", "tool"]
    assert server.store.stats()["total"] == mem_before + 1


def test_batch_threshold_triggers_flush(client, monkeypatch):
    """触发器一路：入队使 pending 达 MEMORY_DISTILL_BATCH → _spawn_flush 恰一次。"""
    pending0 = _pending_count()
    calls = []
    monkeypatch.setattr(server, "_spawn_flush", lambda: calls.append(1))
    object.__setattr__(server.cfg, "distill_batch", pending0 + 3)
    try:
        for i in range(2):
            client.post("/ingest", json={"content": f"批量触发测试 {i} QX5b",
                                         "source": "compaction", "project": "batch-proj"})
        assert calls == []
        client.post("/ingest", json={"content": "批量触发第三条 QX5b",
                                     "source": "compaction", "project": "batch-proj"})
        assert len(calls) == 1
    finally:
        object.__setattr__(server.cfg, "distill_batch", 20)


def test_idle_returns_204_and_flushes_async(client, monkeypatch):
    """触发器二路：/idle 先回 204，flush 在 daemon 线程执行。"""
    done = threading.Event()
    calls = []

    def fake_flush(*args, **kwargs):
        calls.append(1)
        done.set()
        return {"typed": 0, "stored_raw": 0}

    monkeypatch.setattr(server, "flush_distill_queue", fake_flush)
    r = client.post("/idle", json={})
    assert r.status_code == 204
    assert done.wait(timeout=5)
    assert len(calls) == 1


# ---------- 统一生命周期绑定：/api/memory/settle｜/api/memory/retire（ag-609f9a） ----------

def test_settle_alias_204_and_flushes_async(client, monkeypatch):
    """POST /api/memory/settle 与 /idle 同语义：鉴权后 204 立即回，flush 在 daemon
    线程；请求体可选 {project,session_id}（当前 flush 全库，字段只接收不筛选）。"""
    done = threading.Event()
    calls = []

    def fake_flush(*args, **kwargs):
        calls.append(1)
        done.set()
        return {"typed": 0, "stored_raw": 0}

    monkeypatch.setattr(server, "flush_distill_queue", fake_flush)
    r = client.post("/api/memory/settle", json={"project": "p", "session_id": "s"})
    assert r.status_code == 204 and r._body == b""
    assert "Content-Length" not in r.headers
    assert done.wait(timeout=5)
    assert len(calls) == 1


def test_settle_alias_auth_like_ingest(client, with_token):
    assert client.post("/api/memory/settle", json={}).status_code == 401


def test_retire_alias_reuses_supersede_contract(client):
    """/api/memory/retire 复用 rest_supersede 同一业务函数与响应/错误码。"""
    a = client.post("/ingest", json={"content": "retire 别名旧条目 QX9retire",
                                     "kind": "fact", "source": "test"}).json()["uid"]
    b = client.post("/ingest", json={"content": "retire 别名新条目 QX9retire",
                                     "kind": "fact", "source": "test"}).json()["uid"]
    r = client.post("/api/memory/retire", json={"uid": a, "by": b})
    assert r.status_code == 200 and r.json()["superseded_by"] == b
    # 同款错误码：已退役 409（幂等保护）、未知 uid 404、自指 400
    assert client.post("/api/memory/retire", json={"uid": a, "by": b}).status_code == 409
    assert client.post("/api/memory/retire", json={"uid": "no-such", "by": b}).status_code == 404
    assert client.post("/api/memory/retire", json={"uid": b, "by": b}).status_code == 400


# ---------- task14：观测面 ----------

def test_recall_latency_recorded(client):
    r = client.post("/recall", json={"query": "观测面延迟验证"})
    assert r.status_code == 200
    assert len(server.recall_latencies) >= 1
    s = client.get("/api/stats").json()
    assert s["recall_p95_ms"] >= s["recall_p50_ms"] >= 0


def test_distill_queue_len_in_stats(client):
    before = client.get("/api/stats").json()["distill_queue_len"]
    r = client.post("/ingest", json={"content": "观测面队列验证 QX14", "source": "chat"})
    assert r.json()["queued"] is True
    after = client.get("/api/stats").json()["distill_queue_len"]
    assert after == before + 1


# ---------- 零依赖基座：install_hint 门控 ----------

def test_install_hint_gating(client, monkeypatch):
    """无 numpy 时 /health 与 /api/stats 出现 install_hint；有 numpy 时绝不出现。"""
    monkeypatch.setattr(server, "HAS_NUMPY", False)
    assert "install_hint" in client.get("/health").json()
    assert "install_hint" in client.get("/api/stats").json()
    monkeypatch.setattr(server, "HAS_NUMPY", True)
    assert "install_hint" not in client.get("/health").json()
    assert "install_hint" not in client.get("/api/stats").json()


# ---------- 跨项目记忆图谱（第四期） ----------

def test_recall_cross_project_co_injection_extra(client):
    """查 A 项目能带出 B 项目同源解法：共注入过的 B 条目以 cross_kind 标记追加。"""
    ua = client.post("/ingest", json={"content": "跨项目图谱种子条目 XG7", "kind": "fact",
                                "source": "test", "project": "cross-a"}).json()["uid"]
    ub = client.post("/ingest", json={"content": "跨项目同源解法条目 XG8", "kind": "fact",
                                "source": "test", "project": "cross-b"}).json()["uid"]
    client.post("/inject/report", json={"harness": "test", "hook": "context",
                                       "query": "xg", "uids": [ua, ub], "chars": 64,
                                       "project": "cross-a"})
    hits = client.post("/recall", json={"query": "图谱种子条目", "limit": 3,
                                       "project": "cross-a"}).json()["hits"]
    cross = [h for h in hits if h.get("cross_kind")]
    assert any(h["uid"] == ub and h["cross_kind"] == "co_injection"
               and h["via_uid"] == ua for h in cross)
    # 主结果在前、附加条目在后，不占用主配额
    assert [h for h in hits if not h.get("cross_kind")][0]["uid"] == ua


def test_api_graph_endpoint(client):
    """GET /api/graph?uid= 可遍历三种边（观测面，管理面含被取代前代）。"""
    r = client.get("/api/graph", params={"uid": "nonexistent"})
    assert r.status_code == 200 and r.json()["edges"] == []
    # cross_sim=nan：float() 能过但会令阈值比较恒 False——必须回落默认而非静默关掉阈值
    r2 = client.get("/api/graph", params={"uid": "nonexistent", "cross_sim": "nan"})
    assert r2.status_code == 200 and r2.json()["edges"] == []
    # 取代链：旧→新，从新条目可查到前代
    old = client.post("/ingest", json={"content": "图谱旧版条目 XG9", "source": "test", "project": "cross-a"}).json()["uid"]
    new = client.post("/ingest", json={"content": "图谱新版条目 XG10", "source": "test", "project": "cross-a"}).json()["uid"]
    with server.store.conn:
        server.store.conn.execute(
            "UPDATE memories SET superseded_by=?, superseded_at=? WHERE uid=?",
            (new, 1234.5, old))
    edges = client.get("/api/graph", params={"uid": new}).json()["edges"]
    assert any(e["kind"] == "supersedes" and e["to_uid"] == old
               and e["superseded"] is True for e in edges)


# ---------------- W 写侧门：非 git 目录（不可归一到 origin）的捕获治理 ----------------

def test_ingest_non_git_dir_drops_auto_capture(client, monkeypatch):
    """绝对路径无法归一到 git origin ⇒ 非 git/无 origin 工作区：chat/compaction
    自动捕获拒收（/tmp fixture 噪声入真库并跨项目注入的根修，2026-10-26 实证）。"""
    monkeypatch.setattr(subprocess, "run", lambda *a, **k: SimpleNamespace(
        returncode=1, stdout=""))
    proj = "/tmp/tmpWgate1/proj-remote"
    r = client.post("/ingest", json={
        "content": "Setup environment for task gt-wgate",
        "source": "chat", "project": proj})
    assert r.status_code == 200
    assert r.json() == {"queued": False, "dropped": "unresolvable_project"}
    n = server.store.conn.execute(
        "SELECT COUNT(*) FROM memories WHERE project=?", (proj,)).fetchone()[0]
    assert n == 0


def test_ingest_non_git_dir_explicit_remember_lands_global(client, monkeypatch):
    """W 门豁免：显式 remember 不拒收，project 置空落全局桶——显式调用即豁免。"""
    monkeypatch.setattr(subprocess, "run", lambda *a, **k: SimpleNamespace(
        returncode=1, stdout=""))
    r = client.post("/ingest", json={
        "content": "显式记住 W-gate 全局偏好", "kind": "preference",
        "source": "remember", "project": "/tmp/tmpWgate2/proj-remote"})
    assert r.status_code == 200 and r.json()["uid"]
    assert r.json()["project"] is None  # 终闸 B2：降级在响应回显，调用方可观测
    row = server.store.get_many([r.json()["uid"]])[0]
    assert row["project"] is None


def test_ingest_non_git_dir_drops_tool_capture(client, monkeypatch):
    """终闸 B1：tool 源也是插件钩子自动捕获（非显式）——同拒收，堵全局桶旁路。"""
    monkeypatch.setattr(subprocess, "run", lambda *a, **k: SimpleNamespace(
        returncode=1, stdout=""))
    proj = "/tmp/tmpWgate3/proj-remote"
    r = client.post("/ingest", json={
        "content": "tool bash produced: ls output", "kind": "artifact",
        "source": "tool", "project": proj})
    assert r.json() == {"queued": False, "dropped": "unresolvable_project"}
    n = server.store.conn.execute(
        "SELECT COUNT(*) FROM memories WHERE project=?", (proj,)).fetchone()[0]
    assert n == 0


def test_ingest_non_git_dir_drops_compaction_capture(client, monkeypatch):
    """W 门源集完备：compaction 与 chat 同为队列源，同样拒收。"""
    monkeypatch.setattr(subprocess, "run", lambda *a, **k: SimpleNamespace(
        returncode=1, stdout=""))
    r = client.post("/ingest", json={
        "content": "user: 被压缩托管的 transcript 片段",
        "source": "compaction", "project": "/tmp/tmpWgate4/proj-remote"})
    assert r.json() == {"queued": False, "dropped": "unresolvable_project"}


def test_ingest_auto_capture_nonpath_project_unchanged(client):
    """W 门只拦绝对路径：非路径串 project（工具调用方自选键）不受影响。"""
    r = client.post("/ingest", json={
        "content": "自动捕获但 project 是自选键 Wkeep1",
        "source": "chat", "project": "chosen-key-proj"})
    assert r.json().get("queued") is True  # 正常入蒸馏队列，未拒收


def test_ingest_explicit_git_repo_keeps_normalized_key(client, monkeypatch):
    """W 门豁免不误伤：显式 remember 来自可归一 git 目录 → project 保留归一键。"""
    monkeypatch.setattr(subprocess, "run", lambda *a, **k: SimpleNamespace(
        returncode=0, stdout="git@github.com:acme/wgate-repo.git\n"))
    r = client.post("/ingest", json={
        "content": "显式记住 git 工作区偏好 Wkeep2", "kind": "preference",
        "source": "remember", "project": "/home/me/wgate-repo"})
    assert r.status_code == 200
    assert r.json()["project"] == "github.com/acme/wgate-repo"
    row = server.store.get_many([r.json()["uid"]])[0]
    assert row["project"] == "github.com/acme/wgate-repo"


# ---------------- C 冲突聚簇：阈值与分域边界 ----------------

def test_recall_conflict_threshold_boundary(client):
    """C 边界：独立阈值 0.90——cos 0.901 标、0.899 不标（各 project 分别取样）。

    向量整体置于负象限：与套件内其余正向量点积全负，不产生 cross_sim
    synonym 边挤占他测的 cross_limit 附加位（0.901 方向与 [0.9,0.3] 点积
    0.941 的教训）。
    """
    import math
    for proj, dot, want in (("bound-a", 0.901, True), ("bound-b", 0.899, False)):
        v1 = [-1.0, 0.0]
        v2 = [-dot, -math.sqrt(1.0 - dot * dot)]
        server.store.store(f"边界对决策一 {proj} BndA", kind="decision",
                           project=proj, embedding=v1)
        server.store.store(f"边界对决策二 {proj} BndB", kind="decision",
                           project=proj, embedding=v2)
        r = client.post("/recall", json={
            "query": "边界对决策", "limit": 10, "project": proj,
            "global_limit": 0})
        hits = [h for h in r.json()["hits"] if h.get("project") == proj]
        assert len(hits) == 2
        assert all(bool(h.get("conflict")) is want for h in hits)


def test_recall_conflict_same_topic_cross_project_unflagged(client):
    """C 分域：近义 decision 分布在不同 project → 不互标（分域裁决，跨域是参考）。"""
    server.store.store("路线规划默认用 A 算法 Xcp1", kind="decision",
                       project="cp-a", embedding=[0.9, 0.3])
    server.store.store("路线规划默认用 B 算法 Xcp2", kind="decision",
                       project="cp-b", embedding=[0.9, 0.31])
    r = client.post("/recall", json={
        "query": "路线规划默认", "limit": 10, "project": "cp-a"})
    hits = [h for h in r.json()["hits"] if h.get("project") in ("cp-a", "cp-b")]
    assert len(hits) == 2
    assert all(not h.get("conflict") for h in hits)


def test_recall_conflict_global_decisions_not_scanned(client):
    """C 分域：project 为空（全局桶）的 decision 对不进聚簇扫描。

    向量取 conflict 带（cos∈[0.90,0.95)）——避开 dream 折叠带（≥fold_sim
    会被读取面折叠成一条），两条都返回且不带 conflict。"""
    server.store.store("全局决策一：构建输出目录约定 Gd1", kind="decision",
                       embedding=[1.0, 0.05])
    server.store.store("全局决策二：构建输出目录改约定 Gd2", kind="decision",
                       embedding=[0.90, 0.4359])
    r = client.post("/recall", json={"query": "构建输出目录", "limit": 5})
    hits = r.json()["hits"]
    assert len(hits) == 2
    assert all(not h.get("conflict") for h in hits)


# ---------------- C 冲突聚簇标注：同 project 高相似 decision 对 ----------------

def test_recall_flags_conflicting_decisions(client):
    """同 project 两条 decision 向量相似 ≥ conflict_min_sim（默认 0.90）→ hits 带 conflict 标记
    （机器只做候选发现，裁决交给当场有上下文的 agent）。

    向量取 conflict 带（cos∈[0.90,0.95)）——避开 dream 折叠带（≥fold_sim
    会被读取面折叠成一条），两条都返回且都带标记。"""
    server.store.store("决策甲：构建入口统一用 make CconfA", kind="decision",
                       project="conf-proj", embedding=[1.0, 0.1])
    server.store.store("决策乙：构建入口改用 just CconfB", kind="decision",
                       project="conf-proj", embedding=[0.90, 0.4359])
    r = client.post("/recall", json={
        "query": "构建入口", "limit": 5, "project": "conf-proj"})
    # 只看本项目命中（跨项目附加条目是既有行为）
    hits = [h for h in r.json()["hits"] if h.get("project") == "conf-proj"]
    assert len(hits) == 2
    assert all(h.get("conflict") is True for h in hits)


def test_recall_orthogonal_decisions_unflagged(client):
    """C 反例：正交向量的 decision 对不标 conflict——误报该花一眼，不该常驻。"""
    server.store.store("正交决策一：文档站用 vitepress Xorth1", kind="decision",
                       project="orth-proj", embedding=[1.0, 0.0])
    server.store.store("正交决策二：CI 缓存键带架构名 Xorth2", kind="decision",
                       project="orth-proj", embedding=[0.0, 1.0])
    r = client.post("/recall", json={
        "query": "Xorth", "limit": 5, "project": "orth-proj"})
    # 跨项目附加条目是既有行为（co_injection 图谱），断言只看本项目命中
    hits = [h for h in r.json()["hits"] if h.get("project") == "orth-proj"]
    assert len(hits) == 2
    assert all(not h.get("conflict") for h in hits)


def test_recall_conflict_skips_missing_vectors(client):
    """C3：参与聚簇的 decision 缺向量 → 静默跳过该条（不 crash、不误标）。"""
    server.store.store("有向量决策 Vconf1", kind="decision", project="novec-proj",
                       embedding=[1.0, 0.0])
    server.store.store("无向量决策 Vconf2", kind="decision", project="novec-proj")
    r = client.post("/recall", json={
        "query": "Vconf", "limit": 5, "project": "novec-proj"})
    hits = [h for h in r.json()["hits"] if h.get("project") == "novec-proj"]
    assert len(hits) == 2
    assert all(not h.get("conflict") for h in hits)


# ---------------- 人工退役端点 POST /supersede（确定性通道，LLM 自动通道在 cloud.py） ----------------

def _sup_ingest(client, content):
    return client.post("/ingest", json={
        "content": content, "kind": "decision", "source": "remember",
        "project": "sup-proj"}).json()["uid"]


def test_supersede_ok_and_recall_follows_successor(client):
    """①正常退役：200 {ok, uid, superseded_by}；recall 不再返回旧条，接替条照常召回。"""
    old = _sup_ingest(client, "部署方式统一走容器编排 SupDep1")
    new = _sup_ingest(client, "部署方式统一走虚拟机 SupDep2")
    r = client.post("/supersede", json={"uid": old, "by": new})
    assert r.status_code == 200
    assert r.json() == {"ok": True, "uid": old, "superseded_by": new}
    uids = [h["uid"] for h in client.post("/recall", json={
        "query": "部署方式统一", "limit": 10, "project": "sup-proj"}).json()["hits"]]
    assert old not in uids and new in uids


def test_supersede_unknown_uid_404(client):
    """②uid 不存在 → 404。"""
    r = client.post("/supersede", json={"uid": "no-such-uid", "by": "also-nothing"})
    assert r.status_code == 404


def test_supersede_repeat_409_keeps_first_by(client):
    """③已退役再调 → 409，且首次 superseded_by 不被覆盖（幂等保护）。"""
    old = _sup_ingest(client, "日志收集统一走 filebeat SupDep3")
    first = _sup_ingest(client, "日志收集统一走 vector SupDep4")
    second = _sup_ingest(client, "日志收集统一走 fluentbit SupDep5")
    assert client.post("/supersede", json={"uid": old, "by": first}).status_code == 200
    r = client.post("/supersede", json={"uid": old, "by": second})
    assert r.status_code == 409
    row = server.store.conn.execute(
        "SELECT superseded_by FROM memories WHERE uid=?", (old,)).fetchone()
    assert row["superseded_by"] == first


def test_supersede_bad_by_400(client):
    """④by 缺失/不存在/已删除 → 400。"""
    uid = _sup_ingest(client, "缓存层统一走 redis SupDep6")
    gone = _sup_ingest(client, "缓存层统一走 memcached SupDep7")
    client.delete(f"/api/memories/{gone}")
    assert client.post("/supersede", json={"uid": uid}).status_code == 400
    assert client.post("/supersede", json={"uid": uid, "by": "no-such-uid"}).status_code == 400
    assert client.post("/supersede", json={"uid": uid, "by": gone}).status_code == 400


def test_supersede_self_reference_400(client):
    """评审环 R1：uid==by 自我退役 → 400——自指被幂等保护永久锁死且自环边，
    一次调用方笔误即不可逆（与 _cmd_supersede / cloud 通道同款守卫）。"""
    uid = _sup_ingest(client, "消息队列统一走 nats SupDep10")
    assert client.post("/supersede", json={"uid": uid, "by": uid}).status_code == 400


def test_superseded_entry_still_listed_with_by(client):
    """⑤退役后管理面 /api/memories 仍含该条且带 superseded_by（审计留痕，不滤）。"""
    old = _sup_ingest(client, "包管理器统一走 pipenv SupDep8")
    new = _sup_ingest(client, "包管理器统一走 uv SupDep9")
    client.post("/supersede", json={"uid": old, "by": new})
    rows = client.get("/api/memories",
                      params={"project": "sup-proj", "limit": 200}).json()["memories"]
    entry = next(m for m in rows if m["uid"] == old)
    assert entry["superseded_by"] == new


# ---------------- 读口噪声过滤：历史遗留回执不返回（库不删，只不返回） ----------------

def test_recall_filters_legacy_task_receipts(client):
    """入口闸之前的存量回执（直接 store 落库绕过 ingest 闸）在 /recall 出口
    被滤除：hits 只含正常条目、filter_stats.noise 计数；库内条目不删。"""
    server.store.store(
        "任务 ag-7a77d3 已取消（actor=ses_e1e5b3c00ffehOog8TPs0Nvhkz）",
        kind="fact", project=None)
    uid = server.store.store("已取消的任务要人工复核并记录原因 QXng1",
                             kind="fact", project=None)
    body = client.post("/recall", json={"query": "已取消", "limit": 5}).json()
    hits = body["hits"]
    assert uid in {h["uid"] for h in hits}
    assert all("actor=" not in h["content"] for h in hits)  # 回执不出 hits
    assert body["filter_stats"]["noise"] >= 1


def test_recall_filters_entered_verification_receipt(client):
    """验证门回执变体（已进入/entered/多任务并列）绕过入口闸直接落库时，
    /recall 出口同样滤除：只返回同关键词知识行、filter_stats.noise 计数。"""
    server.store.store("任务 ag-e0478b 已进入验证门（verify 运行中）",
                       kind="fact", project=None)
    uid = server.store.store("验证门流程要人工复核的知识行 QXng2",
                             kind="fact", project=None)
    body = client.post("/recall", json={"query": "验证门", "limit": 5}).json()
    hits = body["hits"]
    assert uid in {h["uid"] for h in hits}
    assert all("已进入验证门" not in h["content"] for h in hits)  # 回执不注入
    assert body["filter_stats"]["noise"] >= 1


# ---------------- 统一相关度门：rerank 分阈值（MEMORY_RECALL_MIN_RERANK） ----------------

class _GateReranker:
    """可编程重排桩：scored=None 模拟配置在但打不出分（超预算/异常）；
    否则对任意候选集按 uid 映射回分（当前查询相关分）。"""

    available = True

    def __init__(self, scored: dict[str, float] | None):
        self.scored = scored

    def rerank(self, query, candidates):
        if self.scored is None:
            return None
        return [(u, self.scored[u]) for u, _ in candidates if u in self.scored]


def _gate_on(monkeypatch, reranker, threshold=0.5):
    monkeypatch.setattr(server, "reranker", reranker)
    object.__setattr__(server.cfg, "recall_min_rerank", threshold)


def test_recall_gate_drops_low_rerank_scores(client, monkeypatch):
    """threshold 0.5：低分条目出局且不用低分条目补足 limit，
    filter_stats.low_score 计数，高分条目带 reranked/score。"""
    uid_hi = server.store.store("门限验证高分条目 QXgateH", kind="fact", project="gate-proj")
    uid_lo = server.store.store("门限验证低分条目 QXgateL", kind="fact", project="gate-proj")
    _gate_on(monkeypatch, _GateReranker({uid_hi: 0.9, uid_lo: 0.1}))
    body = client.post("/recall", json={
        "query": "门限验证", "limit": 5, "project": "gate-proj"}).json()
    assert [h["uid"] for h in body["hits"]] == [uid_hi]  # 不补足 limit
    assert body["hits"][0]["reranked"] is True and body["hits"][0]["score"] == 0.9
    assert body["filter_stats"]["low_score"] == 1


def test_recall_gate_rescores_cross_extras(client, monkeypatch):
    """跨项目 co_injection 附加条目按当前查询补打分：低分被丢（边权重 4.0 不再
    直出）、高分保留且 cross_kind/via_uid 原样。"""
    ua = server.store.store("门限图谱种子条目 QXgx", kind="fact", project="gate-a")
    ub = server.store.store("门限跨项目同源条目 QXgy", kind="fact", project="gate-b")
    server.store.record_injection("opencode", "context", "q", [ua, ub], chars=64)
    _gate_on(monkeypatch, _GateReranker({ua: 0.9, ub: 0.1}))
    body = client.post("/recall", json={
        "query": "门限图谱种子条目", "limit": 3, "project": "gate-a"}).json()
    assert {h["uid"] for h in body["hits"]} == {ua}          # 低分 extras 出局
    assert body["filter_stats"]["low_score"] == 1
    _gate_on(monkeypatch, _GateReranker({ua: 0.9, ub: 0.95}))
    body = client.post("/recall", json={
        "query": "门限图谱种子条目", "limit": 3, "project": "gate-a"}).json()
    extra = next(h for h in body["hits"] if h["uid"] == ub)  # 高分 extras 保留
    assert extra["cross_kind"] == "co_injection" and extra["via_uid"] == ua
    assert extra["reranked"] is True and extra["score"] == 0.95


def test_recall_gate_degraded_when_reranker_cannot_score(client, monkeypatch):
    """threshold>0 且重排打不出分（返回 None）：响应含 gate_degraded、
    hits 保留给手动查询、不过滤。"""
    uid_a = server.store.store("降级验证条目甲 QXgd1", kind="fact", project="gate-proj")
    uid_b = server.store.store("降级验证条目乙 QXgd2", kind="fact", project="gate-proj")
    _gate_on(monkeypatch, _GateReranker(None))
    body = client.post("/recall", json={
        "query": "降级验证", "limit": 5, "project": "gate-proj"}).json()
    assert {h["uid"] for h in body["hits"]} == {uid_a, uid_b}
    assert body["gate_degraded"]
    assert "filter_stats" not in body                       # 不过滤零计数


def test_recall_gate_silent_without_reranker(client):
    """纯 BM25/重排关闭部署行为不变：reranker 未配置时门静默不生效——
    无 gate_degraded、无过滤（threshold 缺省即 >0 也不降级）。"""
    assert server.reranker.available is False  # 测试基座：MEMORY_RERANK_MODEL=空
    uid = server.store.store("无重排部署条目 QXgd3", kind="fact", project="gate-proj")
    body = client.post("/recall", json={
        "query": "无重排部署", "limit": 5, "project": "gate-proj"}).json()
    assert {h["uid"] for h in body["hits"]} == {uid}
    assert "gate_degraded" not in body and "filter_stats" not in body
