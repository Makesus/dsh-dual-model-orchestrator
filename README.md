<p align="right">
  <strong>English</strong> · <a href="./README_ZH.md">简体中文</a>
</p>

# @local/dual-model-orchestrator

## Split planning and execution across two models

Turn any DeepSeek Harness root session into a two-phase Plan/Execute orchestrator: a read-only planner hands off structured execution plans to an isolated worker model subagent and reviews every hand-back.

Compared to using a single model session, it adds 3 things:

- **Claude-styled GUI panel**: sidebar **Dual Orchestrator** page with tabbed Models/Presets, Loop & Budget, and Guard & Tools controls that auto-save and apply immediately via `/api/dual-orchestrator/settings`.
- **Two-phase Plan/Execute loop**: the planner inspects read-only, sends `plan_handoff`/`followup`/`quick` plans with `replanIf` triggers via `dispatch_worker`, and treats every return (`[HAND_BACK: ...]`) as a `[plan review]` turn.
- **Composer model selectors & phase indicator**: pick planner and worker models (plus reasoning effort) from the message composer toolbar, persist defaults for new sessions, and see live Plan/Exec/Review dot states.
- **Log-folded session state**: enabled state, routes, phase, dispatch count, replan count, and last outcome fold purely from standard session events (`stateVersion: 3`) for exact resume and fork behavior.

## Install

Requires DeepSeek Harness `^0.4.0-alpha.1` (recommended: **`0.4.0-alpha.1`**). See [compatibility.json](https://github.com/Makesus/dsh-dual-model-orchestrator/blob/main/compatibility.json) for the supported target list and [Releases](https://github.com/Makesus/dsh-dual-model-orchestrator/releases/latest) for packaged archives.

### Desktop (HTTPS Git URL, recommended)

Open **Plugins → Add plugin** in DeepSeek Harness and paste:

```text
https://github.com/Makesus/dsh-dual-model-orchestrator
```

### CLI / Web

```sh
# Install from the public GitHub repository (anonymous HTTPS)
dsh plugin --profile web add https://github.com/Makesus/dsh-dual-model-orchestrator

# Alternative: SSH shorthand (requires a configured GitHub SSH key)
# dsh plugin --profile web add github:Makesus/dsh-dual-model-orchestrator

# Alternative: release tarball (no Git required)
# https://github.com/Makesus/dsh-dual-model-orchestrator/releases/download/v2.1.0/local-dual-model-orchestrator-2.1.0.tgz
```

**After installing or upgrading, restart the Harness process for that profile and refresh your browser.**

## First run

1. Click the **Dual** toggle chip in the message composer right toolbar (or run `/dual on`).
2. Select a **Plan** model (current session) and a **Work** model (isolated subagent). Check **Set as default for new sessions** in the **Work** popover to persist your default worker route.
3. Ask for a task as usual: the planner inspects read-only, calls `dispatch_worker` with a self-contained brief, reviews returned evidence, and reports back.

Run `/dual status` anytime to inspect the active routes, their sources, and the dispatch count.

## Common config

Override defaults under `dual-model-orchestrator` in your profile's `cordis.patch.yml`:

| Field | Default | Description |
| --- | --- | --- |
| `planner` | `null` | Optional default planner route (`provider/model[@effort]`) |
| `worker` | `deepseek-official/deepseek-flash` | Default worker route used when no session/saved override is set |
| `plannerReadOnly` | `true` | Enforce the synchronous read-only guard on the root planner session |
| `plannerAllowedTools` | `[]` | Tool names exempted from the planner read-only guard |
| `workerTimeoutSec` | `900` | Per-worker execution timeout in seconds (bounds: `10`–`7200`) |
| `maxWorkersPerTurn` | `8` | Maximum `dispatch_worker` calls per user message (bounds: `1`–`32`) |

See [docs/usage.md](https://github.com/Makesus/dsh-dual-model-orchestrator/blob/main/docs/usage.md) for the full command table, capability seams, `defaultsFile`, and Claude theme behavior.

## Known limitations

- Only root sessions can toggle dual-model mode or invoke `dispatch_worker`; worker subagents cannot nest further dispatches.
- Saved default routes live in a single local file (`$DSH_HOME/dual-model-orchestrator/defaults.json`) without multi-process locking.
- The read-only guard blocks named mutating/command/delegation tools at invocation time; it is a tool-call policy, not an OS sandbox.

## Docs & development

| Guide | Contents |
| --- | --- |
| [Usage guide](https://github.com/Makesus/dsh-dual-model-orchestrator/blob/main/docs/usage.md) | Capability seams, commands, full config, composer UI, and Claude theme integration |
| [Verification guide](https://github.com/Makesus/dsh-dual-model-orchestrator/blob/main/docs/verification-guide.md) | Layered verification scope (verified, offline checks, manual host checks) |
| [Contributing](https://github.com/Makesus/dsh-dual-model-orchestrator/blob/main/CONTRIBUTING.md) | Environment reporting and PR verification rules |

```sh
npm run verify
```

## License

[MIT](./LICENSE)
