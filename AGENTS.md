# AGENTS.md

Project instructions for AI-assisted development in this repository.

## What this is

`dsh-intelligent-ui-plus` (IUI+) is a **DSH Web-only** plugin (target: DSH
`0.3.0-rc.2+`, Node `^24.22.3 || >=26.13.1`) that adds generative, interactive UI
to answers. It is a **new plugin**: do not add compatibility shims for
`dsh-intelligent-ui` or `deepseek-harness-intelligent-ui` (`openui` fences, old tool
arguments), unless a decision record explicitly asks for it.

## Current milestone

**M1 Preview (v0.1) implementation.** `ui_render`, `/ui [on|off|status]`, the 14
native components, inline `iui` fences + turn-tail fallback, durable SQLite
Artifact/Revision storage, optimistic state, minimal read-only DataRef, native
confirmation, security baseline and evaluation harness are implemented and tested.
Live DSH Web verification (isolated `DSH_HOME`, mock provider) and the real
`deepseek-flash` smoke + 40×3 acceptance run passed on 2026-12-25; metrics and
residual failures are recorded truthfully in the M1 execution plan. `ui_widget` and `ui_edit` are **not**
implemented or registered; the Widget channel code path stays off by default and no
widget iframe is created. Do not claim a capability beyond what is implemented and
tested.

## Read before changing behaviour

- `internal-docs/README.md` — research summary and confirmed decisions.
- `internal-docs/04-plugin-design.md` — architecture and protocol.
- `internal-docs/09-dsh-plugin-debugging.md` — reusable DSH Web live-debugging and real-model evaluation playbook.
- `internal-docs/05-roadmap-validation.md` — milestones and acceptance.
- `internal-docs/06-decisions-and-absorption.md` — why the design is what it is.
- `internal-docs/08-review-absorption.md` — external review P0/P1 absorption.

`internal-docs/` is local-only by default (`.gitignore`); it is not part of the npm
package.

## Local environment

Local DSH source checkout and machine paths: `internal-docs/07-local-environment.md`
(ignored by git). Use the source launcher (`pnpm dsh ...`) for debugging; do not
assume the published CLI is the target runtime.

## Search tooling

Use `rg` (ripgrep, installed locally: 15.2.0) instead of `grep` for searching and
reading content; it respects `.gitignore`, skips binaries, and supports type filters.
Prefer it over shell `grep`/`find` combos, e.g.:

```sh
rg -n 'artifact_visible_rate' internal-docs
rg -n --glob '*.ts' 'STATE_CONFLICT' src
rg --files -g '*.md' internal-docs
```

`internal-docs/` is git-ignored, so repo-wide `rg` without a path skips it; pass the
path explicitly (`rg 'STATE_CONFLICT' internal-docs`) to search it. Use `-uu` only when
you also need to search other ignored trees (e.g. `lib/`).

Fall back to `grep`/`perl` only when a GNU-grep-specific flag or non-RE2 Perl syntax
is genuinely required.

## Commands

```sh
npm install
npm run check          # typecheck + tests + build + client bundle budget
npm run smoke:m0
npm run eval:m1        # deterministic 40-case x3 evaluation
npm run pack:check
```

## Non-negotiables

1. **DSH Web only for v0.x.** Desktop/Remote/TUI are best-effort, not acceptance targets.
2. **`@openuidev/lang-core` is the parser.** Do not write a new parser; add a
   `ParseGuard`/adapter around it.
3. **14 native components in v0.1 + Widget channel off by default.** Native list:
   Stack, Grid, Card, Text, Markdown, Code, Table, Chart, Form, Button, Choice,
   Timeline, Tabs, Accordion. `HtmlView` / `ui_widget` is a separate, opt-in sandbox
   channel, not a native component. `Image` and `Diff` are deferred. New components
   need a profile/tag and tests.
4. **One component registry.** It generates schema, DSL signatures, validation,
   Skill docs and fixtures. Do not hand-maintain a second catalog.
5. **Host-authoritative durable artifacts.** Use the four-entity model (Artifact /
   append-only Revision / RenderInstance / Reference). `placement`/`displayMode`
   belong to RenderInstance; chat refs are pinned `iui:art_x@rN`; Host `turnTail`
   fallback is mandatory. `widgetId`/`nodeId` are Host-generated and persisted;
   never derive nodeId from paths. Interaction state is isolated by
   `(sessionId, messageId, widgetId)`, split into business/view/transient state,
   and uses optimistic concurrency (`stateVersion`/`revisionBase`, `STATE_CONFLICT`),
   never last-write-wins or stale stream overwrite.
6. **Local-first.** Sorting, filtering, tabs, sliders and formulas run in the browser.
   Only explicit user actions go back to the model.
7. **Security defaults.** Native UI is text/schema only; no model HTML/JS. Widgets use
   opaque-origin `srcdoc` + `sandbox="allow-scripts"` (no `allow-forms`/`allow-same-origin`)
   + CSP + token handshake, and are off by default. `window.iuiPlus` is the native
   bridge; `window.openai` is only an optional alias. MCP Apps is a separate M4
   adapter that must pass conformance before any "compatible" claim. The v0.1
   security baseline is a release gate, not M5 work. Outbound prompts/actions need
   native confirmation outside the iframe.
8. **No install scripts.** Do not add `prepare`/`postinstall`. `lib/` is prebuilt and
   published; `prepack` builds it, `prepublishOnly` runs typecheck + tests.
9. **English docs first.** Quick start/usage is user-facing; Chinese translation
   happens after feature freeze.
10. **npm + GitHub only.** Do not add marketplace-specific release machinery.

## Style

- TypeScript strict, ESM host, browser client bundled through the DSH module-loader
  protocol.
- Keep the Host runtime dependencies external in `scripts/build.mjs`; build-time
  devDependencies used by the Host bundle (`@openuidev/lang-core`, `zod` `^4.6.7`) are
  bundled so plugin users never install zod separately.
- Tests live in `tests/`; use Vitest.
