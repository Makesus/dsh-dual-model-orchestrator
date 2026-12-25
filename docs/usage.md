# Usage Guide

Detailed reference for `@local/dual-model-orchestrator`. For quick installation and first-run steps, see [README.md](../README.md) or [README_ZH.md](../README_ZH.md).

## Capability Seams

`@local/dual-model-orchestrator` reuses standard DeepSeek Harness capability seams without introducing custom session event types:

| DSH Capability | Plugin Usage |
| --- | --- |
| `ctx.sessionProjections` | Registers `dualModel` projection (`stateVersion: 3`), folding standard `command/run`, `command/done`, `user/message`, `tool/call`, and `tool/result` events into `{ enabled, planner, worker, phase, dispatchCount, replanCount, lastOutcome }`. Supports both `getProjections()` and `stateOf()` defensively for DSH `0.4.0-alpha.1`. |
| `ctx.commands` | Registers `/dual` slash command for toggling mode and managing session or default planner/worker routes |
| `ctx.tools.guard()` | Synchronous read-only planner guard that blocks mutating/command/delegation tools on root sessions when dual-model mode is enabled |
| `ctx.tools.register()` | Registers `dispatch_worker` (`host: 'independent'`) with two-phase Plan/Execute schemas (`mode`, `replanIf`, `checkpoint`, `outcome`) and per-turn budget enforcement |
| `ctx.subagents.startActivation()` | Launches an isolated `spawn` subagent (`delivery: 'caller'`) with `agentOptions` set to the resolved worker route |
| `ctx.systemPrompt.section()` | Injects the two-phase Plan/Execute & `[plan review]` protocol at order `3400` |
| `ctx.connection.fetch.register()` | Serves `/api/dual-orchestrator/defaults` (`GET`/`POST`), `/api/dual-orchestrator/settings` (`GET`/`POST`, live runtime overrides & named presets), and `/api/dual-orchestrator/models` (`GET`) for the browser UI |
| `sidebar.panellist` & `main` (client) | Mounts the Claude-styled **Dual Orchestrator** settings page with tabbed **Models / Presets**, **Loop & Budget**, and **Guard & Tools** controls (auto-save, live effect without restart) |
| `conversation.input.right` (client) | Mounts the `Dual` toggle chip (with Plan/Exec/Review dot state), `Plan ▾` selector, and `Work ▾` selector into the composer toolbar using DSH `0.4.0-alpha.1` `remote:session` / `remote:commands` service keys |
| Filesystem | Persists global default routes and per-session baseline models in `$DSH_HOME/dual-model-orchestrator/defaults.json` |

Data flow: composer action or `/dual` command → standard `command/run` + `command/done` session events → pure projection fold (`phase`: `idle` → `planning` → `executing` → `reviewing`) → host guard & `dispatch_worker` reads projection state → isolated worker subagent executes and ends with `[HAND_BACK: completed|replan_needed|needs_decision|checkpoint]` → planner performs `[plan review]` and either dispatches `mode: "followup"` or reports back.

## Two-Phase Plan/Execute Protocol

`dispatch_worker` accepts:
- `task` (required): self-contained execution plan for the worker model.
- `mode` (optional): `plan_handoff` (full plan), `followup` (continuation/replan after `[plan review]`), or `quick` (small settled edit).
- `replanIf` (optional): explicit triggers where the execution model must stop and hand back rather than improvising.
- `checkpoint` (optional): milestone where the execution model pauses for planner review.

Worker replies end with a structured tag parsed into `outcome`:
- `[HAND_BACK: completed]` → `outcome: "completed"`
- `[HAND_BACK: replan_needed]` → `outcome: "replan_needed"` (increments `replanCount`, prepends `[plan review]` guidance)
- `[HAND_BACK: needs_decision]` → `outcome: "needs_decision"` (increments `replanCount`, prepends `[plan review]` guidance)
- `[HAND_BACK: checkpoint]` → `outcome: "checkpoint"` (increments `replanCount`, prepends `[plan review]` guidance)
- Non-`completed` `stopReason` without a non-completed tag → `outcome: "failed"` (`isError: true`, increments `replanCount`).

## Commands

| Command | Action |
| --- | --- |
| `/dual on [provider/model[@effort]] [default]` | Enable dual-model mode (optionally setting session worker and saving as default) |
| `/dual off` | Disable dual-model mode and restore the session's previous model if saved |
| `/dual planner <provider/model[@effort]> [default]` | Set the current session planner model (optionally saving as default) |
| `/dual planner reset` | Clear the session planner override and fall back to the default planner |
| `/dual worker <provider/model[@effort]> [default]` | Set the current session worker model (optionally saving as default) |
| `/dual worker reset` | Clear the session worker override and fall back to the default worker |
| `/dual default <provider/model[@effort]\|reset>` | Set or clear the persisted default worker model for new sessions |
| `/dual default-planner <provider/model[@effort]\|reset>` | Set or clear the persisted default planner model for new sessions |
| `/dual status` | Show current mode, effective planner/worker routes, their sources, and dispatch count |

## Configuration

Configure under `dual-model-orchestrator` in your profile's `cordis.patch.yml`:

```yaml
- insert:
    - id: dual-model-orchestrator
      name: '@local/dual-model-orchestrator'
      config:
        planner: null
        worker:
          provider: deepseek-official
          model: deepseek-flash
        # Optional one-shot fallback route (never inherits primary reasoningEffort)
        # fallback:
        #   provider: openai
        #   model: gpt-5.5
        plannerReadOnly: true
        plannerAllowedTools: []
        workerTimeoutSec: 900
        maxWorkersPerTurn: 8
        # defaultsFile: '' # optional override; set to false/'' to disable persistence
```

| Field | Default | Bounds / Notes |
| --- | --- | --- |
| `planner` | `null` | Route string (`provider/model[@effort]`) or `{ provider, model, reasoningEffort? }` |
| `worker` | `null` | Same format; `cordis.patch.yml` ships with `deepseek-official/deepseek-flash` |
| `fallback` | `null` | Optional one-shot fallback route (`provider/model`) for recoverable provider failures (`QUOTA`, `RATE_LIMIT`, `AUTH`, `MISSING_CREDENTIAL`, `NO_ADAPTER`, `ACCOUNT_QUOTA`, `ACCOUNT_TOKEN_INVALID`, `ACCOUNT_SIGN_IN_REQUIRED`). Primary `reasoningEffort` is intentionally stripped when falling back. |
| `plannerReadOnly` | `true` | Blocks the default denied tool list on root sessions when dual-model mode is enabled |
| `plannerAllowedTools` | `[]` | Tool names removed from the default denied set (e.g., `["pwsh"]`) |
| `workerTimeoutSec` | `900` | Clamped to `[10, 7200]` |
| `maxWorkersPerTurn` | `8` | Clamped to `[1, 32]`; resets on each new user message |
| `defaultsFile` | `$DSH_HOME/dual-model-orchestrator/defaults.json` | Set to `false` or `""` to disable reading/writing persisted defaults |

## Default Denied Planner Tools

When `plannerReadOnly: true` and dual-model mode is enabled on a root session, the following tool names are blocked unless exempted in `plannerAllowedTools`:

`apply_patch`, `bash`, `cua_run_code`, `edit`, `edit_file`, `plugin_manager`, `pwsh`, `run_code`, `run_command`, `schedule_create`, `schedule_edit`, `send_message`, `str_replace_editor`, `subagent`, `subagent_fork`, `workflow`, `write`, `write_file`.

Subagent sessions are never restricted by this guard.

## Composer UI & Claude Theme Integration

- **Current selection summary**: Both `Plan ▾` and `Work ▾` popovers display `Current provider · model · effort` at the top, mark the active model row with `✓` and its effort badge, and label the reasoning effort column with the hovered/selected model.
- **Claude theme (`dsh-claude-style`)**: When `body[data-dsh-claude-style]` is active, the plugin preserves the theme's native model capsule and synchronizes planner model / reasoning effort selections bidirectionally with `/dual planner`.
- **Standard theme**: While dual-model mode is enabled, the duplicate native model anchor in the same toolbar row is hidden so only `Dual`, `Plan ▾`, and `Work ▾` are shown.

## Detailed Limitations

- Root sessions only: subagents cannot run `/dual` or call `dispatch_worker`.
- Local persistence: `defaults.json` is written synchronously without cross-process locking.
- Tool-name policy: `plannerReadOnly` guards known tool names via `ctx.tools.guard()`; custom third-party mutating tools not in the default list are not automatically blocked.
- Single-version host target: only `0.4.0-alpha.1` is listed in `compatibility.json`.
