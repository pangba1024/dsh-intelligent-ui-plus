# Intelligent UI+ quick start

Intelligent UI+ adds durable, interactive native UI to **DeepSeek Harness (DSH) Web**.
A model answer can include an inline interactive card, or a standalone table, chart,
timeline or form at the end of the turn.

This guide covers **v0.1 Preview** (`0.1.x`). In this version:

- Only **DSH Web** (`0.3.0-rc.2+`) is the target runtime.
- The **Widget channel is off**: HTML/JS/3D widgets and `ui_widget` are not exposed.
- `ui_render` and `/ui` are available. `ui_edit`, cloning/fork templates, export pipelines,
  PiP and MCP Apps compatibility are **not** part of v0.1.

## Requirements

- DeepSeek Harness Web **`0.3.0-rc.2` or newer** (the plugin uses the
  `conversation.chat.markdown.fence` and `conversation.chat.turnTail` slots).
- Node.js **`^24.22.3 || >=26.13.1`**.
- `pnpm` for installing plugins with DSH.

## Install from source

```sh
git clone <your-fork-or-checkout> dsh-intelligent-ui-plus
cd dsh-intelligent-ui-plus
npm install
npm run check            # typecheck + tests + build + client bundle budget
npm run pack:check       # verify the publish surface (optional)

dsh plugin --profile web add /absolute/path/to/dsh-intelligent-ui-plus
dsh web
```

The package is prebuilt (`lib/index.js` for the Host and `lib/client.js` for DSH Web)
and has no `prepare`/`postinstall` hook, so DSH's pnpm install does not need to build it.

## Install from npm (once published)

```sh
dsh plugin --profile web add dsh-intelligent-ui-plus
dsh web
```

## Try it against a DSH source checkout

When developing against a local DSH source tree (`DSH_SOURCE`), use the source
launcher rather than the published CLI:

```sh
cd "$DSH_SOURCE"
pnpm install
pnpm run build
pnpm dsh plugin --profile web add /absolute/path/to/dsh-intelligent-ui-plus
pnpm dsh web
```

After changing this plugin, run `npm run check`, then reload or restart the DSH Web
profile.

## First run

1. Open DSH Web and start a session.
2. Check that the plugin is enabled for the session by typing:

   ```text
   /ui
   ```

   You should see `Intelligent UI+ is on for this session ... widgets: off`.
   Use `/ui off` to turn rendering off for the current session and `/ui on` to turn it
   back on. `/ui on` cannot override a global `enabled: false` configuration.
3. Ask a question where a visual or interactive answer helps. UI is chosen by the model
   when it calls the `ui_render` tool, so you can ask explicitly if needed:

   ```text
   Explain the request lifecycle with an interactive timeline.
   Build a workshop sign-up form to show at the end of the turn.
   Plot monthly revenue as a line chart.
   Compare two deployment options in tabs.
   ```

4. What you should see:
   - **Inline UI**: an interactive card appears in the middle of the answer where the
     model placed the `iui` block.
   - **Turn-tail UI**: a dashboard, form or diagram appears below the answer.
   - If the model omits or mistypes its inline reference token, the Host still shows
     the artifact at the end of the turn instead of losing it.

## Configuration

The bundle patch inserts the `intelligent-ui-plus` plugin row automatically. Override
settings from your DSH profile patch using the plugin id and `config:` (the same shape
shown in `cordis.patch.yml`):

```yaml
- id: intelligent-ui-plus
  config:
    enabled: true
    inline: true
    dataRefTools: []
```

| Option | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | Enable Intelligent UI+ for new sessions. |
| `inline` | `true` | Allow inline artifacts mounted from `iui` blocks. When `false`, artifacts appear only at the turn tail. |
| `enableWidget` | `false` | Reserved for the future Widget channel. In v0.1 widget rendering stays off regardless of this value, and `ui_widget` is never registered. |
| `dataRefTools` | `[]` | Allowlist of tool names whose structured JSON results may be exposed to a chart/table as read-only data. Empty means none. |
| `storagePath` | `""` | Optional SQLite file override. Empty uses `<DSH_HOME>/iui-plus/iui-plus.sqlite`. |
| `dataRefTtlMs` | `1800000` | Read-only data reference lifetime in milliseconds. |
| `maxArtifactsPerTurn` | `4` | Maximum artifacts rendered in one turn. |
| `maxInlineArtifactsPerTurn` | `3` | Maximum inline artifacts in one turn. |
| `maxPromptChars` | `4000` | Maximum length of a confirmed prompt sent back to the model. |
| `maxActionsPerWindow` | `10` | Confirmed bridge intents allowed per rate-limit window. |
| `rateLimitWindowMs` | `60000` | Bridge intent rate-limit window in milliseconds. |

Artifacts, revisions and business state are stored locally in
`<DSH_HOME>/iui-plus/iui-plus.sqlite` unless `storagePath` is set. Change `DSH_HOME` to
test with an isolated profile without touching your daily DSH data.

## Verify the build locally

```sh
npm run check            # typecheck + tests + build + bundle budget
npm run smoke:m0         # protocol/binding fixture smoke
npm run eval:m1          # deterministic 40-case evaluation (no network)
npm run eval:real        # real deepseek-flash 40-case x3 run (needs DEEPSEEK_API_KEY)
npm run smoke:m1         # real deepseek-flash 10+ case smoke (needs DEEPSEEK_API_KEY)
```

`DEEPSEEK_API_KEY` is read only from the environment for `eval:real`/`smoke:m1`; `.env`
files are never loaded. When the key is missing, the real-model stage prints
`[NOT EXECUTED]` and exits non-zero rather than reporting fake results.

## Troubleshooting

- **The model answers in plain text.** UI is a model decision. Ask explicitly for a
  form/chart/dashboard, check `/ui` is on, and make sure the plugin configuration has
  `enabled: true`.
- **The UI appears at the end of the turn instead of inline.** This is the intended
  fallback when the inline reference is missing or wrong; history references are pinned
  as `iui:art_<id>@r<N>`.
- **A 3D scene or photo request only returns text.** Widgets, `Image` and `Diff` are not
  available in v0.1. The model falls back to a text explanation.
- **`/ui on` says it is disabled by configuration.** Set `enabled: true` in the DSH
  profile config and restart/reload the profile.
- **A state banner reports `STATE_CONFLICT`.** Another tab or view updated the same
  artifact first. Save/retry or discard the local edit; the plugin never silently
  overwrites newer state.

Next: [Usage guide](usage.md).
