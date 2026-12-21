# Dual-Model Orchestrator (`@local/dual-model-orchestrator`)

Brings an Antigravity-style planner/worker split to DeepSeek Harness:

- **Planner model**: the session's selected model. When enabled, it is guarded to stay read-only and dispatches self-contained tasks to the worker model via `dispatch_worker`, then reviews and reports back.
- **Worker model**: chosen from the composer toolbar's **Worker** selector. Runs as an isolated `spawn` subagent with the full toolset on the selected provider/model/effort route.
- **Default persistence**: checking **Set as default for new sessions** saves the worker route to `$DSH_HOME/dual-model-orchestrator/defaults.json` for all future sessions.

## Commands

- `/dual on [provider/model[@effort]]`
- `/dual off`
- `/dual worker <provider/model[@effort]> [default]`
- `/dual worker reset`
- `/dual default <provider/model[@effort]|reset>`
- `/dual status`
