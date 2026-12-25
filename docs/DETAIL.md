# Dual-Model Orchestrator (`@local/dual-model-orchestrator`)

Brings an Antigravity-style two-phase Plan/Execute orchestrator to DeepSeek Harness `0.4.0-alpha.1`:

- **Planner model**: the session's selected model. When enabled, it stays read-only, writes self-contained execution plans (with `mode`, `replanIf`, and optional `checkpoint`) via `dispatch_worker`, and treats every return as a `[plan review]` turn.
- **Worker model**: chosen from the composer toolbar's **Worker** selector. Runs as an isolated `spawn` subagent with the full toolset and reports back with `[HAND_BACK: completed|replan_needed|needs_decision|checkpoint]`.
- **Claude-styled GUI panel**: sidebar **Dual Orchestrator** page with tabbed **Models / Presets** (named Planner/Worker combos, Provider → Model → Effort selects, Fallback route), **Loop & Budget** (`workerTimeoutSec`, `maxWorkersPerTurn`), and **Guard & Tools** (`plannerReadOnly` toggle, interactive `plannerAllowedTools` chips with high-risk warnings) backed by `/api/dual-orchestrator/settings`.
- **Phase indicator & persistence**: the toggle dot reflects live `Plan` / `Exec` / `Review` state folded purely from session events (`stateVersion: 3`), and settings/presets persist in `$DSH_HOME/dual-model-orchestrator/defaults.json`.

## Commands

- `/dual on [provider/model[@effort]]`
- `/dual off`
- `/dual worker <provider/model[@effort]> [default]`
- `/dual worker reset`
- `/dual default <provider/model[@effort]|reset>`
- `/dual status`
