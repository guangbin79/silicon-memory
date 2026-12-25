# Install notes

The edge cases behind the README's one-liners: CUDA wheel sharing, harness
wiring details, and what happens without a GPU.

## CUDA wheel sharing

Sibling installs (multiple checkouts of this repo on one machine) follow a
symmetric owner-borrower convention for the `llama_cpp` CUDA wheel: whoever
installs first physically holds the wheel; later installs borrow it by symlink
instead of reinstalling, e.g. from `~/apply-edit-mcp/.gpu-venv`. Self-install
falls back to the local wheel cache at `~/.local/backups/`.

## Wiring details

opencode v2 needs no manual wiring: the installer deploys
`server/integrations/opencode/memory.ts` and the `silicon-memory-tui/` directory
into `~/.config/opencode/plugins/` as real copies (re-run `./install.sh` after
pulling, or `cp -rfp` manually). The plugin delivers hook-driven recall /
injection / auto-capture **and** the native `memory_store` / `memory_recall`
tools; set `MEMORY_PLUGIN_AUTOSTART=1` to let it spawn the service. No MCP
registration needed.

Other harnesses:

- **dsh** — add one line to the worker's `cordis.worker.yml` insert list:
  `- id: silicon-memory`, `name: <path to server/integrations/dsh/memory.ts>`
- **pi** — set `PI_EXTENSIONS=<path to server/integrations/pi/memory.ts>`
- **Claude Code / Kimi Code / Codex** — hook adapters under
  [server/integrations/](../server/integrations/)

Step-by-step dsh/pi wiring — including making the adapter files reachable inside
worker containers — in
[server/integrations/README.md](../server/integrations/README.md#wiring-steps-dsh--pi).

Injection is quality-gated: `/recall` filters legacy task receipts and
below-threshold rerank scores (`filter_stats` counts the drops). When the gate
cannot be evaluated (`gate_degraded`) or the GPU breaker trips
(`gpu_degraded`), the plugin stops auto-injecting — manual recall keeps working.

The CLI and the two file layers (experience store, project knowledge pages) are
harness-agnostic from day one — any harness with lifecycle hooks can wire
"hook event → curl localhost:8765".

## No GPU / no models?

- No models configured → the service runs BM25-only, and it tells you so.
- Models configured but no CUDA, or free VRAM below the embedder estimate ×1.2 →
  the service refuses to start. The reason (needed vs free MiB) is surfaced in
  three places: the discovery file (`*.server.json`), the server log, and the
  plugin/TUI.
- Embedder fits but the reranker doesn't → rerank auto-disables; retrieval
  falls back to RRF order (no rerank).
- Adding models later: drop the GGUF files into `<SM_DATA_DIR>/models/`, then
  run `semantic-memory backfill` once to vectorize existing entries.
