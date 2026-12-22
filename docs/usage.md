# Usage Guide

Detailed reference for `@local/dual-model-orchestrator`. For quick installation and first-run steps, see [README.md](../README.md) or [README_ZH.md](../README_ZH.md).

## Capability Seams

`@local/dual-model-orchestrator` reuses standard DeepSeek Harness capability seams without introducing custom session event types:

| DSH Capability | Plugin Usage |
| --- | --- |
| `ctx.sessionProjections` | Registers `dualModel` projection (`stateVersion: 2`), folding standard `command/run`, `command/done`, and `tool/call` events into `{ enabled, planner, worker, dispatchCount }` |
| `ctx.commands` | Registers `/dual` slash command for toggling mode and managing session or default planner/worker routes |
| `ctx.tools.guard()` | Synchronous read-only planner guard that blocks mutating/command/delegation tools on root sessions when dual-model mode is enabled |
| `ctx.tools.register()` | Registers `dispatch_worker` (`host: 'independent'`) with structured input/output schemas and per-turn budget enforcement |
| `ctx.subagents.startActivation()` | Launches an isolated `spawn` subagent (`delivery: 'caller'`) with `agentOptions` set to the resolved worker route |
| `ctx.systemPrompt.section()` | Injects concise planner/worker orchestration guidance at order `3400` |
| `ctx.connection.fetch.register()` | Serves `/api/dual-orchestrator/defaults` (`GET`/`POST`) and `/api/dual-orchestrator/models` (`GET`) for the browser UI |
| `conversation.input.right` (client) | Mounts the `Dual` toggle chip, `Plan ▾` selector, and `Work ▾` selector into the composer toolbar |
| Filesystem | Persists global default routes and per-session baseline models in `$DSH_HOME/dual-model-orchestrator/defaults.json` |

Data flow: composer action or `/dual` command → standard `command/run` + `command/done` session events → pure projection fold → host guard & `dispatch_worker` reads projection state → isolated worker subagent executes and returns structured evidence.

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
- Single-version host target: only `0.3.0-rc.4` is listed in `compatibility.json`.
