# AGENTS.md

Project instructions for AI-assisted development in this repository.

## What this is

`dsh-intelligent-ui-plus` (IUI+) is a **DSH Web-only** plugin (target: DSH
`0.3.0-rc.2+`, Node `^24.22.3 || >=26.13.1`) that adds generative, interactive UI
to answers. It is a **new plugin**: do not add compatibility shims for
`dsh-intelligent-ui` or `deepseek-harness-intelligent-ui` (`openui` fences, old tool
arguments), unless a decision record explicitly asks for it.

## Current milestone

**M0 scaffold.** The plugin row, build, tests and release plumbing exist. Do not
pretend `ui_render` / `/iui` exist until they are implemented. The first user-facing
release (v0.1) is M0 + M1: inline/tail, 15 components, profile injection,
`(messageId, widgetId)` state isolation and a basic widget.

## Read before changing behaviour

- `internal-docs/README.md` — research summary and confirmed decisions.
- `internal-docs/04-plugin-design.md` — architecture and protocol.
- `internal-docs/05-roadmap-validation.md` — milestones and acceptance.
- `internal-docs/06-decisions-and-absorption.md` — why the design is what it is.

`internal-docs/` is local-only by default (`.gitignore`); it is not part of the npm
package.

## Local environment

Local DSH source checkout and machine paths: `internal-docs/07-local-environment.md`
(ignored by git). Use the source launcher (`pnpm dsh ...`) for debugging; do not
assume the published CLI is the target runtime.

## Commands

```sh
npm install
npm run check          # typecheck + tests + build
npm run pack:check
```

## Non-negotiables

1. **DSH Web only for v0.x.** Desktop/Remote/TUI are best-effort, not acceptance targets.
2. **`@openuidev/lang-core` is the parser.** Do not write a new parser; add a
   `ParseGuard`/adapter around it.
3. **15 components in v0.1.** Current list: Stack, Grid, Card, Text, Markdown, Code,
   Table, Chart, Form, Button, Choice, Timeline, Tabs, Accordion, HtmlView.
   `Image` and `Diff` are deferred. New components need a profile/tag and tests.
4. **One component registry.** It generates schema, DSL signatures, validation,
   Skill docs and fixtures. Do not hand-maintain a second catalog.
5. **Host-authoritative artifacts.** Revisions live in the Host; interaction state is
   isolated by `(sessionId, messageId, widgetId)` and never overwritten by stale
   stream updates.
6. **Local-first.** Sorting, filtering, tabs, sliders and formulas run in the browser.
   Only explicit user actions go back to the model.
7. **Security defaults.** Native UI is text/schema only; no model HTML/JS. Widgets use
   opaque-origin `srcdoc` + CSP + token handshake. Outbound prompts/actions need a
   native confirmation outside the iframe.
8. **No install scripts.** Do not add `prepare`/`postinstall`. `lib/` is prebuilt and
   published; `prepack` builds it, `prepublishOnly` runs typecheck + tests.
9. **English docs first.** Quick start/usage is user-facing; Chinese translation
   happens after feature freeze.
10. **npm + GitHub only.** Do not add marketplace-specific release machinery.

## Style

- TypeScript strict, ESM host, browser client bundled through the DSH module-loader
  protocol.
- Keep the Host runtime dependencies external in `scripts/build.mjs`.
- Tests live in `tests/`; use Vitest.
