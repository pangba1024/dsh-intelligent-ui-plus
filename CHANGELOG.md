# Changelog

All notable changes to this project are documented here. The format follows
Keep a Changelog; versions use Semantic Versioning.

## [Unreleased]

### Added

- M0 scaffold: DSH bundle patch, ESM host entry, DSH Web client entry.
- Target compatibility: DSH `0.3.0-rc.2+`, Node `^24.22.3 || >=26.13.1`.
- TypeScript strict configuration, esbuild host/client build and Vitest smoke tests.
- MIT license, third-party NOTICE, English README and development commands.
- GitHub CI (Node 24.x) and tag-based npm release workflow.
- Core protocol layer (M0): single-source registry for the 14 native components,
  profile catalog docs, ParseGuard DSL/JSON compiler with deterministic loose
  normalization, schema/semantic/expression/dataRef validation, and bounded
  single-repair compilation with text/JSON fallback.
- Host render binding (M0-14): artifact token parsing and `iui` fence
  extraction, `RenderBindingEngine` for primary/duplicate/tail/turnTail
  `widgetId` reuse with snapshot restore and idempotent retries, plus an SSE
  fixture decoder and fake-model fixtures for the binding matrix.
- M0 fixture pages and smoke runner (M0-15): five fixture pages (explain
  diagram, dashboard, itinerary, form, 3D widget scene), widget `WidgetFields`
  validation with `<script>`/URL/inline-handler rejection and size budget, and
  `npm run smoke:m0` covering 21 temporary A/B/C/E/K fixtures with first-pass,
  token reiteration, fallback, partial-rejection, profile and repair metrics.
- M0 conclusion memo (M0-16): recorded the six feasibility answers, the
  conditional-Go decision, and the M0 gaps carried into M1 as release gates
  (live DSH Web fence/turnTail integration, transactional Artifact store with
  crash recovery, minimal `ui_render` with renderers, state concurrency, and
  real deepseek-flash smoke).

### Notes

- No user-facing UI yet. `/iui`, `ui_render`, inline/tail artifacts, the 14
  native components and the Widget channel (off by default) land in
  **v0.1 Preview (M0+M1)**; v0.1 also ships the security baseline.
