# Harness integrations

The HTTP API (`/recall` `/ingest` `/health`) makes every control-plane adapter a
thin "hook event → POST localhost:8765" client. opencode v2, dsh and pi carry
in-process TypeScript adapters (`opencode/`, `dsh/`, `pi/`); the shell-hook
harnesses reuse the shared scripts here.

| Harness | Support | Wiring |
|---|---|---|
| opencode v2 | ✅ | in-process plugin: lifecycle hooks + native `memory_store` / `memory_recall` tools (`opencode/`) |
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

## dsh (DeepSeek Harness)

cordis overlay plugin, same `-insert` mechanism as the worker shims. Add to your
overlay yml (path relative to the yml file; needs dsh ≥ 0.2.2-rc.5 — the
`agent/pre-step` / `session/event` / `session/flush` hook surface):

```yaml
- insert:
    - id: silicon-memory
      name: '/path/to/silicon-memory/server/integrations/dsh/memory.ts'
```

Recall injection rides `agent/pre-step` (the composed in-step message batch,
next()-first so the built-in runtime-context message survives); capture filters
`session/event` (user/assistant/tool) into an in-memory queue drained at the
awaited `session/flush` window (no per-event I/O). Injected messages carry
`source: {kind: "silicon-memory", form: "recall"}` and persist in the session
log — uid-set dedup keeps one block per recall set.

## pi

pi extension, loaded via `PI_EXTENSIONS` (jiti direct load; needs pi ≥ 1.7.0):

```bash
PI_EXTENSIONS=/path/to/silicon-memory/server/integrations/pi/memory.ts pi <args>
```

Injection is dual-channel: `before_agent_start` appends the frozen head block
(top-2 preference/decision) to the turn's system prompt, `context` re-mounts the
round's recall block on every LLM call (pi request transforms are per-call and
non-persistent, so the cached block is re-mounted; only added, never removed —
pi restores host prompt/tool state). Capture falls out per edge
(`message_end` user/assistant, `turn_end` tool results) — never batched to
session end (`session_shutdown` has no awaited window); a sync
`process.on("exit")` hook emits a final stats line.
