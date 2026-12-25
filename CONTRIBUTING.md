# Contributing to Dual-Model Orchestrator

Contributions are welcome: focused bug fixes, precise reproductions, documentation updates, and compatibility reports all help.

## Start with the actual environment

When reporting an issue, include the plugin version, exact DeepSeek Harness host version, OS, Node version, and profile. For Desktop, note both the application version and its embedded Harness version. Remove credentials or private config from logs.

[compatibility.json](compatibility.json) is the single source of truth for supported and recommended DSH host versions. Currently targeted host: `0.4.0-alpha.1` (`recommended`).

## Develop and verify a focused change

Use Node 22.19+ or Node 24:

```sh
npm run verify
```

This runs:

- `test/orchestrator.test.mjs` — host unit tests (route parsing, config normalization, command parsing, session projection fold, read-only guard, `dispatch_worker` execution, turn budget, default persistence, HTTP routes)
- `scripts/plugin-meta.test.mjs` — DSH plugin manifest, icon, `locale/*.json`, and `files` contract checks
- `scripts/readme-version.test.mjs` — bilingual `README.md` / `README_ZH.md` structure parity, line budget, and version hygiene checks
- `scripts/compatibility.test.mjs` — `compatibility.json` schema and `engines.dsh` consistency checks

These automated checks do **not** prove real-provider behavior, live browser UI rendering, or Desktop runtime compatibility. State anything untested explicitly in your PR or commit note.

## Documentation rules

- Keep `README.md` and `README_ZH.md` concise (≤130 lines) with matching `##` headings and order.
- Put capability seam tables, detailed configuration, and verification layers in `docs/usage.md` and `docs/verification-guide.md`.
- Keep `locale/*.json` `meta.detail` targets (`docs/DETAIL.md`, `docs/DETAIL.zh.md`) valid and included in `package.json` `files`.
