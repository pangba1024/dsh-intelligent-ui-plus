# Architecture (working contract)

This is the short, living contract for `dsh-intelligent-ui-plus` (IUI+). Read it before
changing code; it only fixes what is agreed so far and is updated as milestones land.
The full research/design set is local-only in `internal-docs/` (`04-plugin-design.md`
§4–§10, `appendix-protocol.md`, `08-review-absorption.md`); if this file and a frozen
decision conflict, the decision record wins — update this file.

## 1. Layers and ownership

```
src/shared/      constants, protocol types (Host + Client)
src/core/        parser adapter (lang-core) + ParseGuard, compiler → IR, validator,
                 catalog profile, component registry (single source of truth)
src/components/  14 native components (manifest + renderer)
src/sandbox/     widget channel: srcdoc + CSP + opaque-origin iframe
src/bridge/      DSH slots/services glue, event normalizer, MessageChannel/token bridge,
                 native confirmation, HTTP routes
src/index.ts     Host entry (name, inject, Config, apply)
src/client/      Client entry (name, inject, apply) — DSH module-loader bundle
```

- Host → Client communication goes through the bridge/protocol types in `shared` or
  through the HTTP routes; client code never imports Host modules.
- Native components render schema/text only. The widget channel is a separate,
  default-off surface; it must not expose native renderer state.
- `@openuidev/lang-core` (1.3.0, devDependency -> bundled into Host) is the parser.
  Own code only adds `ParseGuard`/`ParserAdapter`, compiler, validator.
- Reach for a new dependency only with an explicit decision; keep the Host runtime
  dependencies external in `scripts/build.mjs`.

## 2. Component registry

- The registry is the only catalog: each entry declares `name`, `version`, `props`
  (JSON Schema subset), `children`, `dsl` signature, `profiles`, `tags`, `a11y`,
  `tokens`; schema, DSL signatures, validation, Skill docs and fixtures are generated
  from it.
- v0.1 native set (14): `Stack`, `Grid`, `Card`, `Text`, `Markdown`, `Code`, `Table`,
  `Chart`, `Form`, `Button`, `Choice`, `Timeline`, `Tabs`, `Accordion`.
  `Image` and `Diff` are deferred. `HtmlView` / `ui_widget` is the widget channel, not
  a native component.
- Profiles (≤8 signatures per turn): `explain` (Stack, Card, Text, Markdown, Code,
  Tabs, Accordion, Timeline), `data` (Stack, Grid, Card, Text, Table, Chart, Button),
  `form` (Stack, Card, Text, Form, Button, Choice), `code` (Stack, Card, Text,
  Markdown, Code, Accordion), `widget` (Stack, Card, Text + widget channel, only when
  enabled), `full` (all 14; retry/explicit only). No `media` profile.
- A component outside the active profile fails with `NOT_IN_PROFILE` and lists the
  current components plus a suggested profile; one upgrade-to-`full` retry is allowed.

## 3. Protocol and identifier formats

| Thing | Shape (agreed so far) |
| --- | --- |
| Package | `dsh-intelligent-ui-plus`; plugin name `intelligent-ui-plus` |
| Fence key | `iui` (no `openui` fences) |
| Chat reference | `iui:art_<base36>@r<N>` — pinned by default; `head` only on explicit request |
| Tools | `ui_render`, `ui_widget`, `ui_edit`; `/ui` command later |
| IDs | `artifactId` = `art_<base36>`; `widgetId` = `wgt_<...>`; `nodeId` = `n_<...>`; all Host-generated and persisted, never path-derived |
| Instance key | `(sessionId, messageId, widgetId)`; client map key `sessionId/messageId/widgetId` |
| State counters | `stateVersion` (ETag/optimistic lock), `revisionBase`; stale write → `409 STATE_CONFLICT` (no last-write-wins) |
| Revision counters | `revision` 1..N append-only; edit must carry `baseRevision`, mismatch → `REVISION_CONFLICT` / `TARGET_STALE` |
| Schema versions | every wire object has `schemaVersion` starting at 1; unknown version rejected, no fuzzy downgrade |
| Error envelope | `{ error: { code, message } }` for HTTP; `{ ok: false, code, message }` for intents; model-readable codes per `appendix-protocol.md` §D |

Entities (four, separate): **Artifact** (content identity + `headRevision` only) —
**Revision** (immutable, append-only; `styleRef` lives here) — **RenderInstance**
(`widgetId`, `placement` ∈ inline/tail/document, `displayMode` ∈ inline/fullscreen/pip) —
**Reference** (pinned `iui:art_x@rN` or head). `placement`/`displayMode` never belong to
the Artifact; switching `displayMode` creates no revision.

## 4. Bridge / widget messaging (draft shape)

All messages are `postMessage` between the iframe and the host page over a
`MessageChannel` opened after a one-time handshake; every message carries `v: 1` and an
`id` (idempotency), the host checks `event.source`, `event.origin === 'null'` and the
document token, and deduplicates retries by `id`.

```
iframe → host  { v: 1, type: "hello", token, capabilities }
host → iframe  { v: 1, type: "welcome", artifactId, revision, widgetId,
                 renderInstance: { placement, displayMode },
                 host: { theme, locale, displayMode, maxHeight, safeArea, platform, reducedMotion } }

iframe → host  { v: 1, id, type: "state.patch", scope: "artifact" | "instance",
                 artifactId, revisionBase, stateVersion, patch }
host → iframe  state.patch   -> { v: 1, id, ok: true, stateVersion }
                                 or { v: 1, id, ok: false, error: "STATE_CONFLICT", current: { stateVersion, revisionBase, value } }
prompt.send -> staged only -> { v: 1, id, ok: true, data: { accepted: true } } after native confirmation
action.invoke -> { v: 1, id, ok: true, data: { status, receipt } }
display.request / link.open -> { v: 1, id, type, ... }
height.report -> { v: 1, type: "height.report", height }
```

Intent kinds: `state.patch`, `display.request`, `link.open`, `clipboard.write`,
`prompt.send`, `action.invoke`, `context.update`, `height.report`. Host returns
`{ ok: false, code: 'DENIED'|'RATE_LIMITED'|'STALE'|'INVALID'|'CANCELLED', message }`.
Widgets see `window.iuiPlus` (native) and, when enabled, `window.openai` as a thin alias
mapping; nothing wider. `prompt.send` / `action.invoke` are never executed from the
iframe: they land on a native confirmation bar outside the iframe and only run after a
trusted user click. Rule: sandbox is `sandbox="allow-scripts"` only, opaque-origin
`srcdoc`, CSP `default-src 'none'` with Host-manifest origins; widget channel is off
unless `enableWidget: true`.

## 5. State and persistence

- Three state classes: **business** (`Artifact` state bucket, `scope: "artifact"`,
  durable), **view** (`RenderInstance` bucket, `scope: "instance"`, local by default),
  **transient** (client memory only, never sent).
- One `StateBucket` shape: `{ artifactId, scope, scopeId, stateSchemaVersion,
  revisionBase, stateVersion, updatedAt, value }`; unknown fields dropped; ≤64 KiB;
  JSON scalars/arrays/objects only; depth ≤8; arrays ≤1000.
- Streaming writes only replace content, never the state bag; a patch carrying an older
  `revision` or `stateVersion` is discarded and reported as `STATE_CONFLICT`.
- Host storage (M0/M1) prefers a single SQLite transaction store; otherwise a
  single-writer queue + append-only journal + rebuildable index (never pretend
  cross-file `rename` is a transaction). Revision creation and head movement happen in
  the same logical transaction.
- Client persistence is a cache; the Host artifact/revision/state buckets are the
  source of truth.

## 6. Streaming and degradation

- Preview is non-authoritative: partial chunks never create a Revision. Commit only
  after final validation; a failed parse keeps the proven-safe prefix and falls back to
  a plain code block / structured text (or JSON tree input when the model cannot write
  DSL). At most one automatic repair attempt.
- Native widgets render as complete, valid nodes only; missing children are fixed-height
  skeletons; each node has its own error boundary. Widget fields stream in the order
  `title → initialHeight → placeholderMessages → css → html → jsFunctions →
  jsExpressions`; the iframe is not rebuilt after `load`.
- Host `turnTail` always re-presents tail/document artifacts that are not visible via
  an inline token; the model's original text is never edited.

## 7. Rules for adding to this file

- Add only what is decided and implemented (or explicitly frozen in `internal-docs/`),
  keep sections short, and update the affected section in the same change as the code.
- Do not paste long design-doc prose here; link the decision record instead.
