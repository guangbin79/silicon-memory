"""记忆负反馈面测试：POST /feedback、GET /api/feedback/summary、/recall 标注、CLI。

契约：verdict 枚举（wrong|stale|ok）；wrong/stale 必带 reason（何者与它矛盾）；
404 未知 uid；计数聚合 append-only（正文零改动）；flagged 判据 wrong+stale>ok
（单次误标不毒化检索面，ok 可抵消）；召回面 local_feedback 仅 flagged 条目；
summary 只列在库（未删未退役）条目。
"""
import os
import tempfile

os.environ["MEMORY_DB_PATH"] = os.path.join(tempfile.mkdtemp(prefix="fb-"), "fb.db")
os.environ.pop("MEMORY_TOKEN", None)

from semantic_memory import server


def _ingest(client, content: str, project: str = "fb-proj") -> str:
    r = client.post("/ingest", json={"content": content, "kind": "fact",
                                     "source": "test", "project": project})
    assert r.status_code == 200
    return r.json()["uid"]


def test_feedback_wrong_requires_reason(client):
    """wrong/stale 必带 reason：无理由拒绝（防 agent 间互相乱标）。"""
    uid = _ingest(client, "负反馈契约测试甲：某 CLI 参数已移除")
    r = client.post("/feedback", json={"uid": uid, "verdict": "wrong"})
    assert r.status_code == 400
    r = client.post("/feedback", json={"uid": uid, "verdict": "stale"})
    assert r.status_code == 400
    r = client.post("/feedback", json={"uid": uid, "verdict": "wrong",
                                       "reason": "实测 3.2 版该参数已恢复"})
    assert r.status_code == 200
    body = r.json()
    assert body["flagged"] is True and body["counts"]["wrong"] == 1


def test_feedback_validation(client):
    """verdict 枚举校验 + 未知 uid 404。"""
    uid = _ingest(client, "负反馈契约测试乙：验证面")
    assert client.post("/feedback", json={"uid": uid, "verdict": "nope"}).status_code == 400
    assert client.post("/feedback", json={"uid": uid, "verdict": 1}).status_code == 400
    assert client.post("/feedback", json={"verdict": "ok"}).status_code == 400
    assert client.post("/feedback", json={"uid": "no-such-uid", "verdict": "ok"}).status_code == 404


def test_recall_annotation_and_ok_offset(client):
    """flagged 条目召回带 local_feedback；ok 抵消后标注消失（hit 形状复原）。"""
    uid = _ingest(client, "负反馈契约测试丙：构建走 Bazel")
    client.post("/feedback", json={"uid": uid, "verdict": "wrong",
                                   "reason": "仓库已迁回 CMake，见 commit abc123"})
    r = client.post("/recall", json={"query": "构建 Bazel", "project": "fb-proj"})
    hit = next(h for h in r.json()["hits"] if h["uid"] == uid)
    fb = hit["local_feedback"]
    assert fb["wrong"] == 1 and fb["verdict"] == "wrong" and fb["reason"]
    # ok ×2 抵消 wrong：负反馈不再占优
    for _ in range(2):
        client.post("/feedback", json={"uid": uid, "verdict": "ok"})
    r = client.post("/recall", json={"query": "构建 Bazel", "project": "fb-proj"})
    hit = next(h for h in r.json()["hits"] if h["uid"] == uid)
    assert "local_feedback" not in hit


def test_summary_excludes_retired(client):
    """summary 只列在库条目：已退役（superseded）与已删除的不再进汇总面。"""
    old = _ingest(client, "负反馈契约测试丁：服务端口 8765")
    new = _ingest(client, "负反馈契约测试戊：服务端口 9000")
    client.post("/feedback", json={"uid": old, "verdict": "stale",
                                   "reason": "端口已迁移 9000", "harness": "test"})
    assert client.post("/supersede", json={"uid": old, "by": new}).status_code == 200
    r = client.get("/api/feedback/summary")
    assert r.status_code == 200
    body = r.json()
    assert body["total"] == len(body["flagged"])
    assert old not in {row["uid"] for row in body["flagged"]}


def test_feedback_append_only_no_content_rewrite(client):
    """只计数不改写：反馈前后 memories 正文零变化。"""
    uid = _ingest(client, "负反馈契约测试己：append-only 验证")
    r = client.post("/recall", json={"query": "append-only 验证", "project": "fb-proj"})
    content_before = next(h for h in r.json()["hits"] if h["uid"] == uid)["content"]
    client.post("/feedback", json={"uid": uid, "verdict": "wrong", "reason": "与输出矛盾"})
    r = client.post("/recall", json={"query": "append-only 验证", "project": "fb-proj"})
    assert next(h for h in r.json()["hits"] if h["uid"] == uid)["content"] == content_before


def test_feedback_cli(client, capsys):
    """CLI 面：无 reason rc=2（argparse 拒绝）；带 reason 成功；--list 输出 JSON。"""
    uid = _ingest(client, "负反馈契约测试庚：CLI 面")
    assert server._cmd_feedback([uid, "wrong"]) == 2  # 无 reason 拒绝（JSON 错误进 stderr）
    assert server._cmd_feedback([uid, "wrong", "-r", "与实测输出矛盾"]) == 0
    out = capsys.readouterr().out
    assert '"flagged": true' in out and uid in out
    assert server._cmd_feedback(["--list"]) == 0
    assert '"flagged"' in capsys.readouterr().out
