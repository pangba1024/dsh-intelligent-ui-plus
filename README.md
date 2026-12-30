# dsh-intelligent-ui-plus

[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-red.svg)](https://github.com/the-shop/mitnc/blob/main/LICENSE)

Generative, durable interactive UI for **DeepSeek Harness (DSH) Web** — answers can
contain inline interactive artifacts and turn-tail dashboards, forms and diagrams
instead of only static Markdown.

> **Status: v0.1 Preview + M2 editing/versioning implementation.** `ui_render`, the 14
> native components, inline `iui` blocks, turn-tail fallback, `/ui`, durable SQLite
> artifacts/revisions, local-first state with optimistic concurrency, read-only DataRefs,
> native confirmation, the security/accessibility baseline, and the M2 editing surface
> (structure edits, gated `ui_edit`, history/diff/restore/fork, state migration and
> HTML/JSON/Markdown export) are implemented and covered by the test suite (35 files /
> 594 tests). The Widget channel stays **off by default** (`ui_widget` is not registered
> or exposed). Live DSH Web verification against a source-launched DSH Web `0.3.0-rc.2`
> (isolated profile, mock provider) passed the M2 end-to-end checks on 2026-12-30; the
> deterministic M2 mock evaluation (60 cases ×3) passes all gates. The M1 real
> `deepseek-flash` smoke and 40×3 acceptance evaluation passed all three M1 gates
> (90.5% first-pass parameter validity, 97.2% routing pairs, 98.8% artifact visibility).
> The real M2 `deepseek-flash` evaluation (60 cases ×3, 2026-12-30) did not pass the
> M2 gates (first-pass 88.9% vs 95%, artifact visible 97.4% vs 98%; routing pairs
> 97.2% passed; 59/60 M2 checks), with all residual failures attributable to model
> behavior; details are in the M2 execution plan. See [Quick start](docs/quick-start.md) and
> [Usage guide](docs/usage.md).

## What it does

- **Inline UI**: an explanation can contain a compact, interactive `iui` block in the
  middle of the prose.
- **Turn-tail artifacts**: standalone tables, charts, forms and dashboards arrive at the
  end of a turn (and are also the fallback when an inline reference is missing or wrong).
- **14 native components**: Stack, Grid, Card, Text, Markdown, Code, Table, Chart, Form,
  Button, Choice, Timeline, Tabs, Accordion. Model HTML/JS/CSS is never executed in
  native UI.
- **Local-first**: filters, sorting, tabs, accordions, sliders and form edits run in the
  browser without a model round trip.
- **Host authoritative**: artifacts are durable (Artifact / append-only Revision /
  RenderInstance / pinned reference in SQLite); interaction state is isolated per
  session/message/widget, with business/view/transient state separated and optimistic
  concurrency (`STATE_CONFLICT`) instead of last-write-wins.
- **Resilient inline references**: history references are pinned
  (`iui:art_7f3a@rN`); if the model omits or mistypes the token, Host `turnTail`
  fallback still makes the artifact visible without editing the model's text.
- **Confirmation before outbound actions**: prompts to the model require a native
  confirmation dialog outside any artifact; links are `https://` only.
- **Editing and version history**: an artifact editor supports zero-model structure
  edits (reorder, duplicate, delete), confirmed instruction-driven content edits through
  `ui_edit` (`blocks`/`patch`/`program`), revision history with diff, restore (append a
  new revision) and fork (new artifact from an older revision). Every write carries
  `baseRevision`; stale writes return `REVISION_CONFLICT`/`TARGET_STALE` and never
  overwrite newer data. `ui_edit` is offered to the model only on turns whose confirmed
  user message contains an `<iui-edit>` envelope. See
  [Usage guide](docs/usage.md#editing-revisions-and-export).
- **Export**: local HTML (offline, static, no scripts or network), JSON (re-importable
  program tree) and Markdown; business state, credentials and raw DataRef data are
  omitted by default.
- **Read-only DataRefs**: structured tool results from an explicit Host allowlist can
  populate tables/charts; metadata, credentials and cross-session data are excluded.
- **Widget channel off by default**: the sandbox/srcdoc/CSP/token code path exists for
  future work and is tested, but models and clients never expose or create widget
  iframes in this release.

First release targets **DSH Web only** and **`deepseek-flash` / DeepSeek V4.1 Flash**.
Other hosts and models are best-effort. Not yet included: `ui_widget`, the broader M3
data/action registries and server-authoritative refresh, PiP/PNG export,
`Image`/`Diff`, MCP Apps compatibility.

## Requirements

- DeepSeek Harness **0.3.0-rc.2+** (the local source checkout is `0.3.0-rc.2`; the Web
  client provides the `conversation.chat.markdown.fence` and
  `conversation.chat.turnTail` slots).
- Node.js **`^24.22.3 || >=26.13.1`** (matches DSH 0.3).
- pnpm for `dsh plugin` (DSH installs plugins with pnpm).

## Install (source checkout)

```sh
cd /path/to/dsh-intelligent-ui-plus
npm install
npm run check          # typecheck + tests + build + client bundle budget
dsh plugin --profile web add .
dsh web
```

Once published (v0.1+), install from npm:

```sh
dsh plugin --profile web add dsh-intelligent-ui-plus
```

The npm package is prebuilt (`lib/`); it has no `prepare`/`postinstall` hook, so
DSH's pnpm does not need to run a build.

## Debug against a DSH source checkout

The repository is meant to be debugged against the latest DSH source checkout,
not only the published CLI. With a checkout at `DSH_SOURCE`:

```sh
cd "$DSH_SOURCE"
pnpm install
pnpm run build
pnpm dsh plugin --profile web add /absolute/path/to/dsh-intelligent-ui-plus
pnpm dsh web
```

`pnpm dsh` runs the source launcher and uses the built artifacts. Rebuild this
plugin (`npm run build` / `npm run check`) after each change, then restart or
reload the DSH Web profile. For isolated verification, point `DSH_HOME` at a
temporary directory so your daily DSH profile and data are not touched. 

## Usage

```text
/ui status
Explain how the request lifecycle works, with an interactive timeline.
Build a workshop sign-up form to show at the end of the turn.
Plot monthly revenue as a line chart.
/ui off
```

`/ui` reports whether rendering is on for the session; `/ui off` stops new artifacts
while keeping existing ones visible; `/ui on` re-enables it when globally enabled.
Models decide when to call `ui_render`; ask explicitly for a UI if a response stays
plain text. Click **Edit** on any artifact to reorder/duplicate/delete blocks, send a
confirmed edit instruction to the model, browse revision history, diff, restore, fork
or export HTML/JSON/Markdown. Widgets/HTML/3D/image requests fall back to text; widgets
stay off.

See the [Quick start](docs/quick-start.md) for installation, configuration keys and
troubleshooting, and the [Usage guide](docs/usage.md) for components, state,
confirmation, DataRefs, accessibility and security defaults.

## Documentation

- [Quick start](docs/quick-start.md) — install, configure and try the plugin.
- [Usage guide](docs/usage.md) — components, interactions, state, confirmation and limits.
- [ARCHITECTURE.md](ARCHITECTURE.md) — short working contract for the codebase.
- [CHANGELOG.md](CHANGELOG.md) — release history.
- Internal research/design docs live in `internal-docs/`. They are **not** part of
  the npm package and are ignored by git by default. Start with
  `internal-docs/README.md`. End-user docs are written in English first; Chinese
  translation follows feature freeze.

## Development

```sh
npm run typecheck
npm test
npm run build          # lib/index.js (ESM host) + lib/client.js (DSH module-loader bundle)
npm run check          # typecheck + test + build + check:bundle
npm run check:bundle   # client gzip budget (250 KB)
npm run smoke:m0       # 5 fixture pages + temporary fixture binding/fallback matrix
npm run eval:m1        # deterministic 40-case x3 evaluation (A/B/C/E, no network)
npm run eval:real      # real deepseek-flash 40-case x3 (needs DEEPSEEK_API_KEY)
npm run smoke:m1       # real deepseek-flash 12-case smoke (needs DEEPSEEK_API_KEY)
npm run eval:m2        # deterministic 60-case x3 M2 evaluation (editing/versioning)
npm run eval:m2:real   # real deepseek-flash 60-case x3 M2 run (needs DEEPSEEK_API_KEY)
npm run smoke:m2       # real deepseek-flash 12-case M2 smoke (needs DEEPSEEK_API_KEY)
npm run pack:check
```

Evaluation commands write transcripts/reports to `coverage/eval/` (gitignored) and support
offline rescoring with `node scripts/eval-m1.mjs --rescore <transcript.json>`.
`DEEPSEEK_API_KEY` is read only from the environment; when it is absent, the real-model
stage prints `[NOT EXECUTED]` and exits non-zero instead of fabricating results.

Layout:

```text
src/index.ts            Host plugin entry (ESM)
src/client/index.ts     Browser plugin entry (bundled for DSH Web)
src/shared/             Host/client shared constants, types, tokens
src/core/               parser adapter/ParseGuard, compiler, validator, profiles, registry
src/components/         14 native component manifests + React renderer/view-model
src/bridge/             Host service, SQLite stores, DataRefs, routes, ui_render/ui_edit tools, versioning, export
src/sandbox/            default-off Widget channel: CSP, srcdoc, protocol, iframe mount
scripts/build.mjs       esbuild build
scripts/eval/           M1/M2 evaluation cases, harness, DeepSeek adapter, CLI
docs/                   published Quick start and usage guide
tests/                  Vitest tests
internal-docs/          Research and design docs (not published)
```

## Release policy

- **v0.1 Preview (first release)**: M0+M1 — inline/tail + 14 native components +
  Widget off by default + profiles + Artifact/Revision + minimal read-only DataRef +
  state isolation + security/accessibility baseline.
- **v0.2**: M2 editing/versioning (implemented and tested) → M3 data/actions/display.
- **v0.3**: M4 interop/adapter/SDK → M5 deep hardening.
- Distribution: **npm + GitHub only** (no plugin marketplace).
- Docs: English Quick start/usage first; Chinese translation after feature freeze.

## License

MITNC-1.0. See `LICENSE` and `NOTICE`.
