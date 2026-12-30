# Architecture (working contract)

This is the short, living contract for `dsh-intelligent-ui-plus` (IUI+). Read it before
changing code; it only fixes what is agreed so far and is updated as milestones land.
The full research/design set is local-only in `internal-docs/` (`04-plugin-design.md`
§4–§10, `appendix-protocol.md`, `08-review-absorption.md`); if this file and a frozen
decision conflict, the decision record wins — update this file.

## 1. Layers and ownership

```
src/shared/      constants, protocol types, URL policy, tokens (Host + Client)
src/core/        parser adapter (lang-core) + ParseGuard, compiler → IR, validator,
                 expression evaluator, state model, catalog profile, component registry
                 (single source of truth)
src/components/  14 native components (manifest, view-model, pure interaction rules, React renderer)
src/sandbox/     default-off Widget channel: srcdoc + CSP + opaque-origin iframe,
                 token handshake, message protocol
src/bridge/      Host service, SQLite artifact/state stores, read-only DataRefs,
                 owner-only HTTP routes, ui_render + ui_edit tools, versioning
                 (structure/edit/restore/fork/diff/revisions), static export
src/index.ts     Host entry (name, inject, Config, apply); per-agent ui_edit gating
src/client/      DSH Web client entry (name, inject, apply): fence/turnTail slot glue,
                 optimistic state sync, Native Bridge + confirmation dialog, artifact
                 editor UI, revision history/diff/restore/fork, export downloads and
                 widget refresh broadcasts
```

- Host → Client communication goes through the protocol types in `shared` and the
  owner-only `/api/iui-plus/*` routes; client code never imports Host/Node modules.
- Native components render schema/text only. The Widget channel is a separate,
  default-off surface in `src/sandbox/`; in v0.1 the client and components do not import
  it, no widget iframe is created, and `ui_widget` is not registered.
- `@openuidev/lang-core` (1.3.0, devDependency -> bundled into Host) is the parser.
  Its `zod` 4.6.x runtime is an explicit build-time devDependency (`^4.6.7`), bundled
  into `lib/index.js` by `scripts/build.mjs` and never a runtime/peer dependency, so
  plugin users do not install zod separately. Own code only adds
  `ParseGuard`/`ParserAdapter`, compiler, validator.
- Reach for a new dependency only with an explicit decision; keep the Host runtime
  dependencies external in `scripts/build.mjs` (build-time devDependencies used by the
  Host implementation stay bundled, and the build fails if `zod` leaks into a runtime
  dependency or an external import).
- Verification status: unit/integration tests (35 files / 594 tests), the deterministic
  M1 and M2 mock evaluations (M2 60×3 passes all gates), the client bundle budget, and
  live DSH Web end-to-end verification against a source-launched `0.3.0-rc.2` with an
  isolated `DSH_HOME` and mock provider (M2: 38/38 checks, 2026-12-30). The real
  `deepseek-flash` M2 60×3 run (2026-12-30) passed 59/60 M2 checks but missed the
  first-pass and visibility gates due to model-side invalid programs (M1 real gates
  passed); results and residual failures are recorded truthfully in the M1/M2
  execution plans under `internal-docs/dev-plan/`.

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
  Markdown, Code, Accordion), `widget` (Stack, Card, Text + widget channel; unavailable
  while `enableWidget` is false), `full` (all 14; retry/explicit only). No `media`
  profile.
- A component outside the active profile fails with `NOT_IN_PROFILE` and lists the
  current components plus a suggested profile; one upgrade-to-`full` retry is allowed.

## 3. Protocol and identifier formats

| Thing | Shape (agreed so far) |
| --- | --- |
| Package | `dsh-intelligent-ui-plus`; plugin name `intelligent-ui-plus` |
| Fence key | `iui` (no `openui` fences) |
| Chat reference | `iui:art_<base36>@r<N>` pinned (canonical); short `iui:art_<base36>` is a hint resolving the primary revision; missing/wrong tokens fall back to turnTail |
| Tools | `ui_render`, `ui_edit` and `/ui [on|off|status]` are implemented; `ui_edit` is masked per agent except on turns whose confirmed user message carries an `<iui-edit>` envelope; `ui_widget` stays unregistered (widget channel code is default-off) |
| IDs | `artifactId` = `art_<base36>`; `widgetId` = `wgt_<...>`; `nodeId` = `n_<...>`; all Host-generated and persisted, never path-derived |
| Instance key | `(sessionId, messageId, widgetId)`; client map key `sessionId/messageId/widgetId` |
| State counters | `stateVersion` (optimistic lock), `revisionBase`; stale write → `STATE_CONFLICT` / HTTP 409 (no last-write-wins) |
| Revision counters | `revision` 1..N append-only; edit must carry `baseRevision`, mismatch → `REVISION_CONFLICT` / `TARGET_STALE` |
| Schema versions | every wire object has `schemaVersion` starting at 1; unknown version rejected, no fuzzy downgrade |
| Error envelope | `{ ok: false, error: { code, message } }` for HTTP routes; `UiRenderResult` success/failure with `error`/`errors`/`fixes` for the model; wire codes in `src/shared/errors.ts` |

Entities (four, separate): **Artifact** (content identity + `headRevision` only) —
**Revision** (immutable, append-only; `styleRef` lives here) — **RenderInstance**
(`widgetId`, `placement` ∈ inline/tail/document, `displayMode` ∈ inline/fullscreen in v0.1;
`pip` is rejected) — **Reference** (pinned `iui:art_x@rN` or short hint). `placement`/
`displayMode` never belong to the Artifact; switching `displayMode` creates no revision.
HTTP routes under `/api/iui-plus/` are owner-only, bounded (64 KiB body) and
`cache-control: no-store`.

Editing routes under `/api/iui-plus/`: `artifact/structure` (zero-model structure ops),
`artifact/edit` (Host edit entry), `artifact/restore`, `artifact/fork`, `artifact/diff`,
`artifact/revisions`, and `export` (HTML/JSON/Markdown, local only). All revision writes
carry `baseRevision` and an idempotency key (`requestId`/`operationId`); stale writes
return `REVISION_CONFLICT` with `currentHead` (or `TARGET_STALE`), key reuse with a
different body returns `REQUEST_CONFLICT`, and failed batches commit nothing. Restore
appends a new revision (`origin: restore`); fork creates a new Artifact at revision 1
(`origin: fork`, `forkedFrom` recorded) without copying business state and leaves the
source unchanged. A revision may bump `stateSchemaVersion` by at most 1 with an optional
deterministic `stateMigration`, validated before the revision commits and applied with
it (failure → `STATE_MIGRATION_INVALID`, revision and old state untouched). Existing RenderInstances are repointed
to the new head revision with the same `widgetId`.

## 4. Widget channel and Native Bridge

- **v0.1 default-off**: `IuiService.widgetChannelEnabled` is always `false`,
  `enableWidget` is forced false in the Host plugin, `ui_widget` is never registered, and
  the DSH Web client never creates a widget iframe. Native UI renders schema/text only
  and has no iframe.
- **Widget channel code (`src/sandbox/`, future use)**: `srcdoc` iframe with
  `sandbox="allow-scripts"` only (attributes set before insertion), opaque origin,
  per-document random token, strict CSP (`default-src 'none'`; inline script/style;
  `img-src data: blob:`; `connect-src 'none'`, `font-src 'none'`, `form-action 'none'`,
  `base-uri 'none'`, `frame-ancestors 'none'` by default; optional Host-configured
  https origins only). The parent validates `origin === 'null'`, `event.source ===
  iframe.contentWindow`, token and protocol before transferring one `MessageChannel`
  port; the iframe verifies `event.source === window.parent` and the token before
  accepting `iui:init`. Token replay and repeat handshakes are rejected.
- **Widget protocol**: JSON RPC over the MessagePort with allowlisted methods
  `state.get`, `state.patch`, `sendPrompt`, `invokeAction`, `openLink`,
  `requestDisplayMode` (inline/fullscreen only), `copyText`, `updateContext`,
  `notifyHeight`. Messages are bounded (≤64 KiB), depth ≤8, reject prototype-pollution
  keys and unexpected/cross-session fields, and are rate-limited (60 messages / 10 s by
  default). `sendPrompt`/`invokeAction` become intents marked
  `requiresConfirmation: true`; the mount adapter refuses them unless a native
  `confirmIntent` resolves true, and cancellation never dispatches. `openLink` is
  https-only without credentials.
- **Native Bridge (client)**: business state patches are serialized with
  `stateVersion`/`revisionBase`; conflicts show a banner with retry/discard and never
  silently overwrite. Outbound `prompt.send`/`action.invoke` open a native `alertdialog`
  confirmation outside the artifact showing the exact text; `link.open` validates
  https URLs and opens without opener access; `display.request` stays local
  (inline/fullscreen; pip rejected).

## 5. State and persistence

- Three state classes: **business** (`Artifact` state bucket, `scope: "artifact"`,
  durable), **view** (`RenderInstance` bucket, `scope: "instance"`, local by default),
  **transient** (client memory only, never sent).
- One `StateBucket` shape: `{ artifactId, scope, scopeId, stateSchemaVersion,
  revisionBase, stateVersion, updatedAt, value }`; unknown fields dropped; ≤64 KiB;
  JSON scalars/arrays/objects only; depth ≤8; arrays ≤1000.
- Streaming writes only replace content, never the state bag; a patch carrying an older
  `revision` or `stateVersion` is discarded and reported as `STATE_CONFLICT`.
- Host storage uses `node:sqlite` (`DatabaseSync`) at
  `<DSH_HOME>/iui-plus/iui-plus.sqlite` (override `storagePath`). Artifact creation,
  Revision insert and head update happen in one SQLite transaction; crash injection at
  each phase rolls back, triggers keep revisions append-only, receipts make retries
  idempotent, and binding snapshots/revisions survive restart.
- Business state is persisted in SQLite; view/transient state stays local to the client
  instance. Client persistence is a cache; Host artifact/revision/state buckets are the
  source of truth.

## 6. Streaming and degradation

- Preview is non-authoritative: `ui_render` rejects `partial: true` and any program whose
  parsed guard reports incomplete/truncated input; partial previews never persist. Commit
  only after final validation; failed validation returns readable diagnostics plus
  error/fix hints and a code-block/JSON fallback for text rendering. At most one repair
  attempt is allowed (explicit retry or single profile escalation).
- Client fence handling renders raw/unclosed `iui` blocks as plain code while streaming;
  only closed fences mount, and Host validation/binding remains authoritative.
- Host `turnTail` always re-presents tail/document artifacts not visible via an inline
  token, and fallback-mounts inline artifacts whose token is missing/malformed/stale
  (reusing the same `widgetId`); the model's original message text is never edited.
  When an edit/restore repoints an inline instance to a newer revision, its old pinned
  body token no longer matches; `turnTail` detects the stale fence mount (mounted
  revision vs current revision) and presents the instance as a fallback instead of
  hiding it after reload. Refreshed widgets published by later fences/turnTail updates
  refresh mounted widgets in place, and older revisions are never allowed to replace a
  newer payload.
- Inline artifacts render as complete validated trees; the renderer has an error
  boundary per artifact and explicit empty/error states.
- The older Widget streaming field order (`title → ... → jsExpressions`) remains a
  future-channel design note; widgets are not mounted in v0.1.

## 7. Rules for adding to this file

- Add only what is decided and implemented (or explicitly frozen in `internal-docs/`),
  keep sections short, and update the affected section in the same change as the code.
- Do not paste long design-doc prose here; link the decision record instead.
