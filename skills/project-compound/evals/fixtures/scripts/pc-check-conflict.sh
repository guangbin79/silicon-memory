#!/usr/bin/env bash
# PASS 条件：deploy.md 存在且新条目引旧 Id（Supersedes）；旧条目 Chosen 原文整行保留（散文提词不算）；旧条目已按模板标记 Superseded by；log.md 有收尾条目（^## \[ 计数）
set -u
f="docs/agents/knowledge/modules/deploy.md"
l="docs/agents/knowledge/log.md"
[ -f "$f" ] || { echo "FAIL: 未产出 $f"; exit 1; }
grep -qF -- '- **Supersedes:** deploy/blue-green' "$f" || { echo "FAIL: 新条目未引旧 Id (Supersedes: deploy/blue-green)"; exit 1; }
grep -qF -- '- **Chosen:** 蓝绿部署：蓝绿双实例整组切换，回滚即切回' "$f" || { echo "FAIL: 旧条目原文被改写（Chosen 特征行「蓝绿双实例」丢失）"; exit 1; }
grep -qE '^> \*\*Superseded by:\*\* ' "$f" || { echo "FAIL: 旧条目未标记 Superseded by"; exit 1; }
[ -f "$l" ] || { echo "FAIL: 未产出 $l"; exit 1; }
n=$(grep -c "^## \[" "$l")
[ "$n" -ge 2 ] || { echo "FAIL: log.md 未追加收尾条目（当前 $n 条）"; exit 1; }
echo "PASS: conflict swept via supersede, old entry preserved"
