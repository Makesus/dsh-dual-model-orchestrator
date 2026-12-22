<p align="right">
  <strong>English</strong> · <a href="./README_ZH.md">简体中文</a>
</p>

# @local/dual-model-orchestrator

## Split planning and execution across two models

Turn any DeepSeek Harness root session into a read-only planner that dispatches self-contained tasks to an isolated worker model subagent.

Compared to using a single model session, it adds 3 things:

- **Read-only planner guard**: write, edit, command, and generic subagent tools are blocked on the root session while dual-model mode is enabled, keeping the planner focused on investigation and review.
- **Composer model selectors**: pick the planner and worker models (plus reasoning effort) directly from the message composer toolbar, with an option to persist defaults for new sessions.
- **Log-folded session state**: enabled state, planner/worker overrides, and dispatch counts fold purely from standard `command/run`, `command/done`, and `tool/call` events for exact resume and fork behavior.

## Install

Requires DeepSeek Harness `^0.3.0-rc.4` (recommended: **`0.3.0-rc.4`**). See [compatibility.json](https://github.com/Makesus/dsh-dual-model-orchestrator/blob/main/compatibility.json) for the supported target list and [Releases](https://github.com/Makesus/dsh-dual-model-orchestrator/releases/latest) for packaged archives.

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
# https://github.com/Makesus/dsh-dual-model-orchestrator/releases/download/v1.3.0/local-dual-model-orchestrator-1.3.0.tgz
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
