# Intelligent UI+ usage guide

This guide explains what v0.1 Preview renders, how interactions behave, and what is
sent back to the model. For installation, see [Quick start](quick-start.md).

## How answers become UI

1. When a native UI helps, the model calls the `ui_render` tool with a complete program
   (OpenUI DSL or a JSON component tree). Partial/streaming previews are never saved.
2. The Host validates the program against the active profile, commits a durable
   **Artifact** and **Revision 1** in one SQLite transaction, and returns a pinned
   reference such as `iui:art_ab12@r1`.
3. **Inline placement** (default): the model includes a closed `iui` code block in its
   answer containing only that pinned reference. DSH Web mounts the interactive artifact
   at that spot.
4. **Tail placement**: the artifact is shown at the end of the turn with no inline
   reference needed.
5. If the inline reference is missing, malformed or points to the wrong revision, the
   Host falls back to showing the artifact at the end of the turn. The model's original
   answer text is never rewritten.

An artifact stays available when you scroll back, reload, or reopen a collapsed turn.
Its identity and rendered instances are generated and stored by the Host, not derived
from message position.

## Commands

| Command | Effect |
| --- | --- |
| `/ui` or `/ui status` | Show whether rendering is on for this session and report the global setting. |
| `/ui off` | Stop new `ui_render` artifacts in this session. Existing artifacts stay visible. |
| `/ui on` | Re-enable rendering for this session when globally enabled. |

## Components (14 native components)

All native UI is rendered from structured data and text. Model HTML, JavaScript and CSS
are never executed in native artifacts.

| Component | What it is for | Notes |
| --- | --- | --- |
| `Stack` | Vertical or horizontal layout | Gaps and alignment; groups children. |
| `Grid` | Responsive equal-width grid | 1–6 columns; collapses to a single column on narrow screens. |
| `Card` | Bounded surface with optional title and tone | Tones: default, accent, success, warning, danger. |
| `Text` | Short plain text | Variants: body, title, subtitle, caption, label, code, muted; optional weight/tone. |
| `Markdown` | Rich prose | Headings, lists, links and inline code; links are restricted to safe `https://` URLs. |
| `Code` | Monospace code block | Optional language label, title and line numbers. |
| `Table` | Data table | Local search/filter and column sorting; up to 500 rows and 24 columns. |
| `Chart` | Line, bar, area or pie chart | Up to 500 points/12 series; includes an accessible data table and text legend. |
| `Form` | Labeled inputs bound to state | Text, textarea, number, checkbox, select, slider, date; required-field validation runs locally. |
| `Button` | Button action | Sets local state, sends a confirmed prompt, or opens an `https://` link. |
| `Choice` | Single or multiple choice | Options are selected locally and stored in state. |
| `Timeline` | Ordered events or steps | Statuses: done, current, pending, error; optional time/description. |
| `Tabs` | Tabbed container | One panel visible at a time; arrow keys/Home/End switch tabs. |
| `Accordion` | Collapsible sections | Keyboard accessible; can allow one or multiple open sections. |

Profiles help the model prefer a small set of components per turn: `explain`, `data`,
`form` and `code`, plus `full` as an explicit fallback. A program that uses a component
outside the current profile fails with a readable error and a suggested profile; the
model may retry once.

## Prompt examples

- **Table**: "Show key metrics in a narrow, mobile-friendly table inline."
- **Chart**: "Plot monthly revenue as a bar chart."
- **Form**: "Build a workshop sign-up form with a required name field at the end of the turn."
- **Calculator**: "Build an inline calculator form with two number inputs."
- **Comparison**: "Compare two deployment options in an inline tabs view."
- **Timeline**: "Lay out the project milestones as a timeline."
- **Checklist/choice**: "Create a trip checklist with selectable items inline."
- **Expandable explanation**: "Explain widgets with an expandable detail section inline."

You can also ask for plain text explicitly ("Answer only in plain text") when you do not
want a UI.

## Interaction, state and confirmation

- **Local-first**: filtering, sorting, tab/accordion switching, form edits, choice
  selection and state-setting buttons run in your browser. They do not call the model.
- **Durable state**: business state (for example form values) is stored optimistically
  by the Host and survives reloads. Writes carry a state version; a stale write returns
  `STATE_CONFLICT` instead of silently overwriting newer data. The UI shows a banner and
  lets you retry or discard the conflicting edit.
- **Session isolation**: artifacts, widgets and state are keyed by session, message and
  Host-generated widget identity. One session cannot read or mutate another session's
  artifacts or state.
- **No silent outbound actions**: buttons or controls that would send a prompt to the
  model open a native confirmation dialog outside the artifact. The dialog shows the
  exact text to be sent. Nothing is sent until you confirm; `Esc` or Cancel aborts.
- **Links**: only `https://` links without embedded credentials are allowed, and they
  open safely without giving the artifact access to the DSH page.
- **Forms**: required fields are validated locally; submitting a form updates local
  state. A form does not send data to the model by itself.

## Data references (read-only tool results)

When the Host operator adds a tool name to `dataRefTools`, structured JSON output from
that tool can be exposed to a `Table` or `Chart` as a read-only data reference. Only
rows/columns are visible; metadata, credentials and cross-session data are never
included, and references expire after `dataRefTtlMs`. With the default empty allowlist,
no tool results become available to artifacts.

## Accessibility

- Interactive controls are keyboard reachable with a visible focus ring; tabs and
  accordions support arrow/Home/End keys.
- Text and status colors meet WCAG AA contrast in light and dark themes.
- Charts include an image role, title, legend (for multiple series) and a data table.
- Reduced-motion preferences are respected; interactive targets are at least 44px on
  touch layouts; narrow widths collapse grids/tables for mobile reading.

## What v0.1 Preview does not include

- `ui_widget` / HTML/JS widgets / 3D scenes (the Widget channel code path exists in the
  codebase for future work, is off by default, and is not exposed to models or clients).
- `Image` and `Diff` components.
- `ui_edit` and UI-based artifact editing, cloning/fork templates, export pipelines, and
  picture-in-picture display.
- MCP Apps compatibility or other host adapters.
- Editing of the model's original message text.

Unsupported requests fall back to a normal text answer.

## Security and privacy defaults

- Native artifacts never execute model HTML or JavaScript.
- The Host validates programs, expressions and URLs; dangerous prototype keys,
  arbitrary functions and non-`https` links are rejected.
- All plugin HTTP routes are owner-only and bounded in size.
- Storage is local SQLite under `<DSH_HOME>/iui-plus/` unless `storagePath` overrides it.
- The Widget sandbox implementation (when enabled in a future release) uses
  `sandbox="allow-scripts"`, an opaque-origin `srcdoc` with a restrictive CSP and a
  per-document token handshake; in v0.1 no widget iframe is created.
