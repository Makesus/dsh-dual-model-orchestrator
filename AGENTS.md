# Project maintenance rules

These rules align `@local/dual-model-orchestrator` with DeepSeek Harness plugin maintenance conventions:

1. **Compatibility source of truth**: `compatibility.json` is the single source for supported/recommended DSH host versions. Keep `package.json` `engines.dsh` aligned with it.
2. **Manifest contract**: Keep `exports["./package.json"]`, `exports["./cordis.patch.yml"]`, `exports["./locale/*.json"]`, `icon`, `dsh.bundle.patch`, and `files` valid and covered by `scripts/plugin-meta.test.mjs`.
3. **Bilingual README discipline**: Keep `README.md` (English) and `README_ZH.md` (Simplified Chinese) concise (≤130 lines each) with matching `##` section structure and order. Put detailed architecture, configuration, and verification notes in `docs/`.
4. **Honest verification**: Run `npm run verify` before committing. State untested host versions, real-provider behavior, and Desktop/browser UI checks explicitly rather than implying coverage.
5. **User authority**: User instructions and authorization take precedence over project defaults. Do not repeat confirmation for work the user has already authorized.
