# dsh-intelligent-ui-plus

Generative, interactive UI for **DeepSeek Harness (DSH) Web** — answers can contain
inline, interactive artifacts instead of only static Markdown.

> **Status: M0 scaffold.** The plugin row, TypeScript build, tests and release
> plumbing are in place. The first user-facing UI lands in **v0.1 Preview (M0+M1)**:
> inline/tail artifacts, 14 native components (Widget channel off by default),
> Host-authoritative revisions, minimal read-only DataRef and the security baseline.
> Until then this package only loads and exposes its configuration schema.

## What it will do

- **Inline UI**: an explanation can contain a compact, interactive `iui` block in
  the middle of the prose.
- **Turn-tail artifacts**: standalone pages, dashboards and forms arrive at the end
  of a turn and can be edited, revised and exported.
- **Local-first**: filters, tabs, sliders and formulas run in the browser without
  a model round trip.
- **Host authoritative**: artifacts are durable (Artifact / append-only Revision /
  RenderInstance / pinned reference); interaction state is isolated per
  `(messageId, widgetId)`, with business/view/transient state separated and
  optimistic concurrency (`STATE_CONFLICT`) instead of last-write-wins.
- **Resilient inline references**: history references are pinned
  (`iui:art_7f3a@rN`); if the model omits or mistypes the token, Host `turnTail`
  fallback still makes the artifact visible.
- **Standards-aware, not overclaiming**: a distinct M4 MCP Apps adapter targets
  conformance; AG-UI-style event semantics are internal only. Widgets use an
  isolated, opt-in sandbox channel (`window.iuiPlus` is the native bridge;
  `window.openai` is only an optional alias).

First release targets **DSH Web only** and **`deepseek-flash` / DeepSeek V4.1 Flash**.
Other models and hosts are best-effort.

## Requirements

- DeepSeek Harness **0.3.0-rc.2+** (the local source checkout is `0.3.0-rc.2`;
  the `iui` fence slot requires a Web client with `conversation.chat.markdown.fence`).
- Node.js **`^24.22.3 || >=26.13.1`** (matches DSH 0.3).
- pnpm for `dsh plugin` (DSH installs plugins with pnpm).

## Install (source checkout)

```sh
cd /path/to/dsh-intelligent-ui-plus
npm install
npm run check          # typecheck + tests + build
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
reload the DSH Web profile. The machine-specific checkout path and version live in
`internal-docs/07-local-environment.md` (not published).

## Usage (target, M1+)

Once M1 is available:

```text
/ui on
Explain how the request lifecycle works, with an interactive diagram.
Plan a two-day Shanghai trip that I can check off and adjust.
```

Until M1, `/ui` is not registered. This scaffold intentionally has no fake UI.

## Documentation

- End-user Quick start and usage guide: **v0.1 (M1)**, English first; final polish
  in M5; Chinese translation after feature freeze.
- Internal research/design docs live in `internal-docs/`. They are **not** part of
  the npm package and are ignored by git by default (remove that rule if you want
  them versioned). Start with `internal-docs/README.md`.

## Development

```sh
npm run typecheck
npm test
npm run build          # lib/index.js (ESM host) + lib/client.js (DSH module-loader bundle)
npm run check          # typecheck + test + build
npm run smoke:m0       # 5 fixture pages + temporary fixture binding/fallback matrix
npm run pack:check
```

Layout:

```text
src/index.ts            Host plugin entry (ESM)
src/client/index.ts     Browser plugin entry (bundled for DSH Web)
src/shared/             Host/client shared constants and types
scripts/build.mjs       esbuild build
tests/                  Vitest tests
internal-docs/          Research and design docs (not published)
```

## Release policy

- **v0.1 Preview (first release)**: M0+M1, inline/tail + 14 native components +
  Widget off by default + profile + Artifact/Revision + minimal read-only DataRef +
  state isolation + security baseline.
- **v0.2**: M2 editing/versioning → M3 data/actions/display.
- **v0.3**: M4 interop/adapter/SDK → M5 deep hardening.
- Distribution: **npm + GitHub only** (no plugin marketplace).
- Docs: English Quick start/usage first; Chinese translation after feature freeze.

## License

MIT. See `LICENSE` and `NOTICE`.
