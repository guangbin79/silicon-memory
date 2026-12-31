# Harness integrations

The HTTP API (`/recall` `/ingest` `/health`) makes every control-plane adapter a
thin "hook event → POST localhost:8765" client. opencode v2, dsh and pi carry
in-process TypeScript adapters (`opencode/`, `dsh/`, `pi/`); the shell-hook
harnesses reuse the shared scripts here.

| Harness | Support | Wiring |
|---|---|---|
| opencode v2 | ✅ | in-process plugin: lifecycle hooks + native `memory_store` / `memory_recall` / `memory_feedback` / `memory_supersede` / `knowledge_query` tools (`opencode/`; `knowledge_query`＝薄壳 spawn CLI，opencode-only——其余 harness 同能力走 CLI 通道) |
| Claude Code | ✅ | hooks: `UserPromptSubmit` + `PreCompact` (`claude-code/`) |
| Kimi Code | ✅ | hooks: `[[hooks]]` or plugin manifest (`kimi-code/`) |
| dsh (DeepSeek Harness) | ✅ | cordis overlay `-insert` adapter: `agent/pre-step` recall injection + `session/event` capture drained at the awaited `session/flush` window (`dsh/`) |
| pi | ✅ | `PI_EXTENSIONS` extension: `before_agent_start` + `context` injection, `message_end` / `turn_end` capture (`pi/`) |
| Codex | ⚠️ | template only — hook plugins need per-hook user trust (`codex/`) |
| ZCode | ❌ | no lifecycle hooks available; MCP cannot deliver them (hooks are process/HTTP lifecycle events, not invocable tools) — revisit when that harness ships hooks |

## Shared scripts (`common/`)

- `recall.sh "query" [limit]` — prints a `<semantic-memory>` block on stdout
  (empty when no hits). Fail-open, 1.5s budget.
- `ingest.sh "content" [kind] [source] [project]` — stores one memory. Fail-open.
- `memory-client.ts` — shared TypeScript client face for the dsh/pi adapters
  (env config, fail-open 1.5s budget, `/recall` block formatting, uid-set dedup,
  remember/chat/tool capture gates, tail injection positioning). Zero runtime
  deps, erasable-TS only — loadable via node24 type-stripping (dsh) and jiti (pi).
- Idle flush notification (`POST /api/memory/settle`; legacy `/idle` alias) is
  opencode-only (v2 `session.idle` event). Shell adapters have no idle
  counterpart — their queued entries (chat/compaction sources) flush via the
  batch threshold (pending ≥ 20) or `semantic-memory distill` manually.
- 跨项目知识/经验检索所有 harness 通用通道＝`silicon-memory knowledge query <词>
  --scope <仓路径>`（本地文件层，只读免 ingest；不依赖 HTTP 服务与钩子面）。

Environment: `MEMORY_PLUGIN_URL` (default `http://127.0.0.1:8765`),
`MEMORY_PLUGIN_TOKEN`, `MEMORY_PLUGIN_LIMIT`, `MEMORY_PLUGIN_BUDGET_CHARS`,
`MEMORY_PLUGIN_TOOL_CAPTURE`, `MEMORY_PROJECT` — same names as the opencode
plugin.

## Claude Code

```bash
# 1. make scripts executable
chmod +x integrations/common/*.sh integrations/claude-code/*.sh
# 2. merge settings.snippet.json into ~/.claude/settings.json (absolute paths!)
```

`on-prompt.sh` captures explicit "记住…/remember …" signals AND injects recalled
memories via `hookSpecificOutput.additionalContext`; `pre-compact.sh` escrows the
latest user content before compaction.

## Kimi Code

Merge `kimi-code/config.snippet.toml` into `~/.kimi/config.toml`, or package the
repo as a plugin using `kimi-code/kimi-plugin.example.json`
(`.kimi-plugin/plugin.json` at repo root, then `/plugins install <repo>`).
First session: verify the injection actually lands — hook event names/payloads
follow the Kimi Code hooks documentation.

## Codex

Template only: plugins carrying hooks are excluded from the public directory and
must be trusted per-hook. Copy `codex/hooks.template.json`, point it at the
Claude Code scripts (identical payloads).

## Wiring steps (dsh / pi)

opencode needs no manual wiring — the installer deploys the plugin. dsh and pi
are consumer-side opt-in: one loading entry each, added by whoever runs the
worker. That is also why `install.sh` deliberately ships nothing for them —
the adapters are plain source files with no deployment artifacts, so the
installer stays unchanged and wiring belongs to the harness consumer.

Both adapters import their shared logic from `../common/memory-client.ts`
(zero runtime deps), so the whole `server/integrations/` tree must be
reachable, not just the entry file. Inside dsh/pi worker containers it is not
reachable by default — resolve
[Container file reachability](#container-file-reachability-prerequisite) first,
or the paths below are dangling pointers.

### dsh (DeepSeek Harness)

cordis overlay plugin, same `-insert` mechanism as the worker shims (needs
dsh ≥ 0.2.2-rc.5 — the `agent/pre-step` / `session/event` / `session/flush`
hook surface). One entry in the worker's `cordis.worker.yml` insert list (the
default worker overlay is `<worker-harness-repo>/dsh-shim/cordis.worker.yml` —
edit the host copy; the container sees it through the read-only repo mount):

```yaml
- insert:
    - id: silicon-memory
      name: '/work/silicon-memory/server/integrations/dsh/memory.ts'
```

Field by field:
- `- insert:` — the overlay's insert list; each entry is a source-TS plugin the
  dsh worker loads directly (node24 native ESM, explicit `.ts` imports).
- `id` — plugin instance id, unique within the list; `silicon-memory` by
  convention.
- `name` — path to `dsh/memory.ts`, resolved relative to the yml file (an
  absolute path sidesteps the relativity). In a worker container this must be
  the in-container path from the reachability step, not a host path.

Recall injection rides `agent/pre-step` (the composed in-step message batch,
next()-first so the built-in runtime-context message survives); capture filters
`session/event` (user/assistant/tool) into an in-memory queue drained at the
awaited `session/flush` window (no per-event I/O). Injected messages carry
`source: {kind: "silicon-memory", form: "recall"}` and persist in the session
log — uid-set dedup keeps one block per recall set.

### pi

pi extension, jiti direct load (needs pi ≥ 1.7.0). The pi worker driver (RPC /
verify flows) reads the `PI_EXTENSIONS` env — colon-separated list, entries
loaded in order:

```bash
PI_EXTENSIONS=/work/silicon-memory/server/integrations/pi/memory.ts
```

With bare pi (no worker driver), load the same file via the native flag:
`pi --extension /work/silicon-memory/server/integrations/pi/memory.ts`.

Field by field:
- `PI_EXTENSIONS` — env var listing extension entry files (colon-separated when
  there are several); the pi worker driver passes each entry to pi as
  `--extension`. The silicon-memory entry is the path to `pi/memory.ts` as seen
  by the pi process — in a worker container, the in-container path from the
  reachability step, not a host path.

Injection is dual-channel: `before_agent_start` appends the frozen head block
(top-2 preference/decision) to the turn's system prompt, `context` re-mounts the
round's recall block on every LLM call (pi request transforms are per-call and
non-persistent, so the cached block is re-mounted; only added, never removed —
pi restores host prompt/tool state). Capture falls out per edge
(`message_end` user/assistant, `turn_end` tool results) — never batched to
session end (`session_shutdown` has no awaited window); a sync
`process.on("exit")` hook emits a final stats line.

### Container file reachability (prerequisite)

dsh/pi worker containers do not see this repo by default, so the adapter files
are not reachable inside them. Both run recipes (`dsh-shim/run-worker.sh` and
`pi-shim/run-pi-worker.sh` in the worker-harness repo) mount only that repo
(`-v <repo>:/work/repo:ro`), the task env and the isolated homes — the
silicon-memory checkout is not on the mount list, so a `name:` or
`PI_EXTENSIONS` path pointing into it never resolves. Make the adapter
reachable first, one of three ways:

1. **Mount this repo read-only into the container (recommended — the same
   pattern as the harness repo mount).** Both run scripts pass extra docker
   args through the `--` passthrough:
   `./run-worker.sh run <task-env> <agora-home> -- -v /home/you/silicon-memory:/work/silicon-memory:ro --`
   (for `run-pi-worker.sh` the passthrough sits after `<pi-home>`; the inner pi
   args append in the second `--` group:
   `-- --extension /work/silicon-memory/server/integrations/pi/memory.ts`).
   Then point the yml/env at the `/work/silicon-memory/...` paths as written
   above.
2. **Deploy the adapter files into an already-mounted path** (the task env or
   the harness repo mount) — keep `dsh/` / `pi/` / `common/` together; the
   adapters import `../common/memory-client.ts`.
3. **Bake them into the container image** — for a fixed deployment.

Skip this and the wiring above fails silently: the loader finds no file at the
path, and the memory hooks simply never fire.
