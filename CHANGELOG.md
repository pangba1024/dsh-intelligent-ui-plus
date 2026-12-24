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

### Added — M1 Preview implementation

- Host service and tool: `ui_render` with plain JSON Schema parameters (no zod
  dependency), complete-program validation with at most one repair retry, profile
  selection/escalation, per-turn artifact limits, partial/truncated program rejection,
  idempotent receipts, system-prompt catalog section (≤8 signatures, ≤8 KiB) and
  `/ui [on|off|status]`.
- Durable storage on `node:sqlite`: single-transaction Artifact/Revision/head commits
  with crash-injection rollback, append-only revision triggers, restart recovery,
  persisted binding snapshots and receipts. Business state is stored in SQLite;
  view/transient state stays local/isolated.
- StateBucket model with business/view/transient classes, partial merges,
  `stateVersion`/`revisionBase` optimistic concurrency and `STATE_CONFLICT` (no
  last-write-wins); client optimistic state queue with conflict retry/discard banner.
- 14 native component renderers (Stack, Grid, Card, Text, Markdown, Code, Table, Chart,
  Form, Button, Choice, Timeline, Tabs, Accordion) with pure view-model/expressions,
  local table filter/sort, forms, choice toggling, tabs/accordion keyboard support,
  accessible SVG charts with data-table fallback, and safe lite Markdown (no raw HTML,
  `https://` links only).
- DSH Web client entry registering the `iui` fence (`conversation.chat.markdown.fence`)
  and `conversation.chat.turnTail` slots; Host fence/turnTail binding with pinned refs,
  duplicate pointers, inline missing/invalid token fallback and session-wide resolution.
- Native Bridge: serialized state patches with optimistic concurrency, `link.open`
  (https-only), `display.request` (inline/fullscreen; pip rejected), and native
  confirmation dialog (`alertdialog`) before `prompt.send`/`action.invoke`.
- Minimal read-only DataRefs for allowlisted structured tool results (`@Data("tool:...")`),
  with `_meta`/credential stripping, TTL, row/column/size limits and session binding.
- Security baseline: model HTML/JS never runs natively; hostile markup renders as text;
  URL/expression/prototype-pollution rejection; owner-only bounded HTTP routes; source
  scans for dangerous APIs and channel separation.
- Default-off Widget channel code path in `src/sandbox/`: `allow-scripts`-only srcdoc,
  strict CSP, per-document token handshake, unique MessageChannel port, method
  allowlist/size/depth validation, rate limiting and confirmation-gated intents. It is
  not exposed to clients or models in v0.1 (`ui_widget` is never registered).
- Accessibility/performance baseline: WCAG AA contrast tokens in light/dark themes,
  focus-visible styles, reduced motion, 44px touch targets, label/ARIA checks across all
  14 components, and a 250 KB client gzip budget gate in `npm run check`.
- M1 evaluation harness: 40-case set (A8 + B10 + C10 + E12 routing pairs), deterministic
  mock stage with Wilson 95% intervals, latency percentiles and prompt/case hashes,
  transcript save + offline `--rescore`, and a DeepSeek Messages API SSE adapter for
  `eval:real`/`smoke:m1` (reports `[NOT EXECUTED]` when `DEEPSEEK_API_KEY` is absent).
- English user documentation: `docs/quick-start.md`, `docs/usage.md`, updated README,
  CHANGELOG and ARCHITECTURE.

### Changed

- `npm run check` now also runs `check:bundle` (client gzip budget).
- Published package `files` includes `docs/`.
- Accordion panels stay rendered (hidden when closed) so `aria-controls` always resolves;
  `parseExprSource` rejects expressions over 2000 characters.

### Notes

- M1 Preview implementation is complete and unit-tested; live DSH Web verification and
  the real `deepseek-flash` acceptance/smoke run (requires `DEEPSEEK_API_KEY`) have not
  been executed in this environment and are tracked in the M1 plan. Deterministic mock
  evaluation passes all three M1 gates (first-pass parameter validity 96.4%, routing
  pairs 100%, artifact visibility 100%).
- Widget channel remains off by default; `ui_widget`, `ui_edit`, editing UI, fork/template
  flows, export pipelines, PiP, `Image`/`Diff` and MCP Apps compatibility are not part
  of v0.1.
- No dependencies were added; the zod 4.6.x devDependency decision remains pending.
