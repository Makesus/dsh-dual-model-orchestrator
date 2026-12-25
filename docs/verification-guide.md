# Verification Guide

Following the layered verification convention, this document separates what is automatically verified from what requires manual host or live-provider checks.

## Layer 0: Recorded Scope

- Target host declared in [compatibility.json](../compatibility.json): DeepSeek Harness `0.4.0-alpha.1` (`recommended`).
- Node runtime verified locally: Node `24.21.0` (Windows).

## Layer 1: Offline Automated Checks

Run all automated checks with zero external dependencies:

```sh
npm run verify
```

Included suites:

| Script | What it checks |
| --- | --- |
| `test/orchestrator.test.mjs` | Route parsing, config bounds, `/dual` parsing, pure projection folding (ignoring failed commands), worker brief builder, guard/tool/command wiring, turn budget reset, defaults HTTP route, planner switching, restore-on-off |
| `scripts/plugin-meta.test.mjs` | `package.json` `icon`, `exports` (`./package.json`, `./cordis.patch.yml`, `./locale/*.json`), `files` coverage, `locale/*.json` `meta.title`/`meta.description`/`meta.detail`, valid semver, `dsh.bundle.patch`, `engines.dsh` |
| `scripts/readme-version.test.mjs` | `README.md` and `README_ZH.md` H2 section parity (ignoring fenced code blocks), ≤130-line budget, and absence of stale/unpinned specs |
| `scripts/compatibility.test.mjs` | `compatibility.json` schema, `recommendedHost` presence in `supportedHosts`, and alignment with `package.json` `engines.dsh` |

Individual suites can also be run via `npm test`, `npm run verify:plugin-meta`, `npm run verify:readme`, and `npm run verify:compatibility`.

## Layer 2: Manual Host & UI Checks (Not Covered by CI)

Automated unit and contract tests do **not** verify:

1. **Real LLM provider calls**: End-to-end `dispatch_worker` execution against live planner/worker providers and reasoning-effort options.
2. **Browser UI rendering**: Composer toolbar placement, model search popover, current-selection summary badge, `Set as default for new sessions` checkbox, and `dsh-claude-style` bidirectional synchronization.
3. **Desktop runtime installation**: Installing via HTTPS Git URL or release `.tgz` in DeepSeek Harness Desktop and confirming plugin icon/locale discovery after restart.

To test manually in a DSH profile:

1. Install into a profile via **Plugins → Add plugin** or `dsh plugin --profile <name> add https://github.com/Makesus/dsh-dual-model-orchestrator`.
2. Restart the Harness process for that profile and refresh the browser.
3. Toggle **Dual** ON, select planner and worker models, ask for a small edit task, and verify the planner delegates via `dispatch_worker` instead of calling write/command tools directly.
4. Run `/dual status` and verify the reported routes and dispatch count match expectations.
