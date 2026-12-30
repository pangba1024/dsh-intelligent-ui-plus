/**
 * Client stylesheet for the native component renderer and native bridge.
 *
 * Injected once by the client plugin into a `<style data-iui-plus>` element.
 * Colors use the validated chart palette plus AA-contrast text tokens; dark
 * mode and reduced motion are selected explicitly.
 */
export const STYLE_ELEMENT_ID = 'iui-plus-client-styles';

export const CLIENT_CSS = `
.iui-root {
  --iui-surface: #ffffff;
  --iui-surface-2: #f6f7f9;
  --iui-border: #d6dae2;
  --iui-ink: #191919;
  --iui-muted: #5d6470;
  --iui-accent: #1757ac;
  --iui-accent-ink: #ffffff;
  --iui-danger: #b3261e;
  --iui-success: #0a6b1a;
  --iui-warning: #7a5200;
  --iui-grid: #e3e6ec;
  --iui-series-1: #257de0;
  --iui-series-2: #f47230;
  --iui-series-3: #00b894;
  --iui-series-4: #f2a600;
  --iui-series-5: #ee7fac;
  --iui-series-6: #008a17;
  --iui-series-7: #6a4ce2;
  --iui-series-8: #ec4647;
  color: var(--iui-ink);
  font: inherit;
  font-size: 14px;
  line-height: 1.5;
  overflow-wrap: anywhere;
}
@media (prefers-color-scheme: dark) {
  :root:where(:not([data-theme="light"])) .iui-root {
    --iui-surface: #191919;
    --iui-surface-2: #22252a;
    --iui-border: #3a3f47;
    --iui-ink: #efefef;
    --iui-muted: #b3b9c2;
    --iui-accent: #6aabf1;
    --iui-accent-ink: #0b1220;
    --iui-danger: #ff8a84;
    --iui-success: #6fd47f;
    --iui-warning: #f0c36a;
    --iui-grid: #2f343b;
    --iui-series-1: #338ced;
    --iui-series-2: #e76624;
    --iui-series-3: #00a888;
    --iui-series-4: #d28e05;
    --iui-series-5: #e24d8b;
    --iui-series-6: #0aac23;
    --iui-series-7: #9887ef;
    --iui-series-8: #eb6263;
  }
}
:root[data-theme="dark"] .iui-root {
  --iui-surface: #191919;
  --iui-surface-2: #22252a;
  --iui-border: #3a3f47;
  --iui-ink: #efefef;
  --iui-muted: #b3b9c2;
  --iui-accent: #6aabf1;
  --iui-accent-ink: #0b1220;
  --iui-danger: #ff8a84;
  --iui-success: #6fd47f;
  --iui-warning: #f0c36a;
  --iui-grid: #2f343b;
  --iui-series-1: #338ced;
  --iui-series-2: #e76624;
  --iui-series-3: #00a888;
  --iui-series-4: #d28e05;
  --iui-series-5: #e24d8b;
  --iui-series-6: #0aac23;
  --iui-series-7: #9887ef;
  --iui-series-8: #eb6263;
}
.iui-root *, .iui-root *::before, .iui-root *::after { box-sizing: border-box; }
.iui-root button, .iui-root input, .iui-root select, .iui-root textarea { font: inherit; color: inherit; }
.iui-root :focus-visible { outline: 2px solid var(--iui-accent); outline-offset: 2px; }
.iui-sr-only {
  position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px;
  overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0;
}
.iui-stack { display: flex; gap: 12px; min-width: 0; }
.iui-stack--vertical { flex-direction: column; }
.iui-stack--horizontal { flex-direction: row; flex-wrap: wrap; align-items: center; }
.iui-gap-none { gap: 0; }
.iui-gap-sm { gap: 8px; }
.iui-gap-md { gap: 12px; }
.iui-gap-lg { gap: 20px; }
.iui-align-stretch { align-items: stretch; }
.iui-align-start { align-items: flex-start; }
.iui-align-center { align-items: center; }
.iui-align-end { align-items: flex-end; }
.iui-stack--horizontal.iui-align-stretch { align-items: stretch; }
.iui-grid {
  display: grid; gap: 12px;
  grid-template-columns: repeat(var(--iui-cols, 2), minmax(0, 1fr));
}
@media (max-width: 640px) {
  .iui-grid { grid-template-columns: minmax(0, 1fr); }
  .iui-stack--horizontal { flex-direction: column; align-items: stretch; }
}
.iui-card {
  background: var(--iui-surface); border: 1px solid var(--iui-border);
  border-radius: 12px; padding: 14px; min-width: 0;
}
.iui-card--accent { border-left: 4px solid var(--iui-accent); }
.iui-card--success { border-left: 4px solid var(--iui-success); }
.iui-card--warning { border-left: 4px solid var(--iui-warning); }
.iui-card--danger { border-left: 4px solid var(--iui-danger); }
.iui-card-title { margin: 0 0 8px; font-size: 13px; font-weight: 600; color: var(--iui-muted); }
.iui-card-body { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.iui-text { margin: 0; }
.iui-text--title { font-size: 20px; line-height: 1.25; }
.iui-text--subtitle { font-size: 16px; line-height: 1.3; }
.iui-text--body { font-size: 14px; }
.iui-text--caption { font-size: 12px; }
.iui-text--label { font-size: 13px; }
.iui-text--muted { font-size: 13px; color: var(--iui-muted); }
.iui-text--code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 13px; }
.iui-weight-normal { font-weight: 400; }
.iui-weight-medium { font-weight: 500; }
.iui-weight-semibold { font-weight: 600; }
.iui-weight-bold { font-weight: 700; }
.iui-tone-default { color: var(--iui-ink); }
.iui-tone-muted { color: var(--iui-muted); }
.iui-tone-accent { color: var(--iui-accent); }
.iui-tone-success { color: var(--iui-success); }
.iui-tone-warning { color: var(--iui-warning); }
.iui-tone-danger { color: var(--iui-danger); }
.iui-markdown { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.iui-markdown p, .iui-markdown ul, .iui-markdown ol, .iui-markdown blockquote, .iui-markdown pre { margin: 0; }
.iui-markdown h1, .iui-markdown h2, .iui-markdown h3, .iui-markdown h4, .iui-markdown h5, .iui-markdown h6 {
  margin: 0; font-size: 16px; line-height: 1.3;
}
.iui-markdown ul, .iui-markdown ol { padding-left: 22px; display: flex; flex-direction: column; gap: 4px; }
.iui-markdown blockquote {
  border-left: 3px solid var(--iui-border); padding-left: 10px; color: var(--iui-muted);
}
.iui-markdown--muted { color: var(--iui-muted); }
.iui-inline-code {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 0.92em; background: var(--iui-surface-2); border-radius: 4px; padding: 1px 4px;
}
.iui-link { color: var(--iui-accent); text-decoration: underline; text-underline-offset: 2px; }
.iui-code {
  margin: 0; border: 1px solid var(--iui-border); border-radius: 10px;
  background: var(--iui-surface-2); overflow: hidden; min-width: 0;
}
.iui-code figcaption {
  display: flex; gap: 8px; justify-content: space-between; align-items: center;
  padding: 6px 10px; border-bottom: 1px solid var(--iui-border);
  font-size: 12px; color: var(--iui-muted);
}
.iui-code pre { margin: 0; padding: 10px; overflow-x: auto; font-size: 13px; line-height: 1.5; }
.iui-code code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
.iui-code-line { display: block; white-space: pre; }
.iui-code-ln { display: inline-block; width: 2.2em; margin-right: 10px; text-align: right; color: var(--iui-muted); user-select: none; }
.iui-table-wrap { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.iui-table-toolbar { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
.iui-table-scroll { overflow-x: auto; border: 1px solid var(--iui-border); border-radius: 10px; }
.iui-table { border-collapse: collapse; width: 100%; font-size: 13px; }
.iui-table th, .iui-table td { padding: 8px 10px; text-align: left; border-bottom: 1px solid var(--iui-border); vertical-align: top; }
.iui-table tr:last-child td { border-bottom: 0; }
.iui-table th { font-weight: 600; background: var(--iui-surface-2); white-space: nowrap; }
.iui-table-num { font-variant-numeric: tabular-nums; }
.iui-table-sort {
  display: inline-flex; align-items: center; gap: 4px; min-height: 44px; padding: 0 4px;
  background: transparent; border: 0; cursor: pointer; font-weight: 600;
}
.iui-input, .iui-select, .iui-textarea {
  width: 100%; min-height: 44px; padding: 8px 10px;
  background: var(--iui-surface); border: 1px solid var(--iui-border); border-radius: 8px;
}
.iui-textarea { min-height: 80px; resize: vertical; }
.iui-field { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.iui-field-label { font-size: 13px; font-weight: 600; }
.iui-field-hint { font-size: 12px; color: var(--iui-muted); }
.iui-field-error { font-size: 12px; color: var(--iui-danger); }
.iui-field-check { display: flex; align-items: center; gap: 8px; min-height: 44px; }
.iui-field-check input { width: 18px; height: 18px; }
.iui-form { display: flex; flex-direction: column; gap: 12px; min-width: 0; }
.iui-form-actions { display: flex; gap: 8px; flex-wrap: wrap; }
.iui-form-status { font-size: 12px; color: var(--iui-muted); }
.iui-button {
  display: inline-flex; align-items: center; justify-content: center; gap: 6px;
  min-height: 44px; padding: 8px 16px; border-radius: 10px; border: 1px solid transparent;
  cursor: pointer; font-weight: 600; background: var(--iui-surface-2); color: var(--iui-ink);
}
.iui-button:disabled { opacity: 0.55; cursor: not-allowed; }
.iui-button--primary { background: #1757ac; color: #ffffff; }
.iui-button--secondary { background: var(--iui-surface-2); border-color: var(--iui-border); color: var(--iui-ink); }
.iui-button--ghost { background: transparent; color: var(--iui-accent); }
.iui-button--danger { background: #a3231d; color: #ffffff; }
:root[data-theme="dark"] .iui-root .iui-button--primary,
:root:where(:not([data-theme="light"])) .iui-root .iui-button--primary { background: #257de0; color: #08111f; }
@media (prefers-color-scheme: dark) {
  :root:where(:not([data-theme="light"])) .iui-root .iui-button--primary { background: #257de0; color: #08111f; }
}
.iui-choice { border: 1px solid var(--iui-border); border-radius: 10px; padding: 10px 12px; margin: 0; min-width: 0; }
.iui-choice legend { font-weight: 600; padding: 0 4px; }
.iui-choice-options { display: flex; flex-direction: column; gap: 4px; }
.iui-choice-option {
  display: flex; align-items: flex-start; gap: 8px; min-height: 44px; padding: 6px 4px;
  border-radius: 8px; cursor: pointer;
}
.iui-choice-option input { margin-top: 4px; width: 18px; height: 18px; flex: none; }
.iui-choice-content { min-width: 0; flex: 1; }
.iui-timeline { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 0; }
.iui-timeline-item { position: relative; padding: 0 0 14px 22px; margin: 0; }
.iui-timeline-item::before {
  content: ""; position: absolute; left: 4px; top: 6px; width: 10px; height: 10px;
  border-radius: 50%; background: var(--iui-surface); border: 2px solid var(--iui-border);
}
.iui-timeline-item::after {
  content: ""; position: absolute; left: 8px; top: 18px; bottom: 0; width: 2px; background: var(--iui-border);
}
.iui-timeline-item:last-child::after { display: none; }
.iui-timeline-item--done::before { border-color: var(--iui-success); background: var(--iui-success); }
.iui-timeline-item--current::before { border-color: var(--iui-accent); }
.iui-timeline-item--error::before { border-color: var(--iui-danger); background: var(--iui-danger); }
.iui-timeline-head { display: flex; gap: 8px; align-items: baseline; flex-wrap: wrap; }
.iui-timeline-title { font-weight: 600; }
.iui-timeline-time { font-size: 12px; color: var(--iui-muted); font-variant-numeric: tabular-nums; }
.iui-badge {
  display: inline-block; font-size: 11px; line-height: 1.4; padding: 1px 6px; border-radius: 999px;
  border: 1px solid var(--iui-border); color: var(--iui-muted); white-space: nowrap;
}
.iui-badge--done { border-color: var(--iui-success); color: var(--iui-success); }
.iui-badge--current { border-color: var(--iui-accent); color: var(--iui-accent); }
.iui-badge--error { border-color: var(--iui-danger); color: var(--iui-danger); }
.iui-timeline-desc { margin: 2px 0 0; color: var(--iui-muted); font-size: 13px; }
.iui-tabs { min-width: 0; }
.iui-tablist { display: flex; gap: 2px; border-bottom: 1px solid var(--iui-border); overflow-x: auto; }
.iui-tab {
  min-height: 44px; padding: 8px 14px; background: transparent; border: 0;
  border-bottom: 3px solid transparent; cursor: pointer; color: var(--iui-muted); font-weight: 600;
  white-space: nowrap;
}
.iui-tab[aria-selected="true"] { color: var(--iui-ink); border-bottom-color: var(--iui-accent); }
.iui-tabpanel { padding-top: 10px; min-width: 0; }
.iui-accordion { border: 1px solid var(--iui-border); border-radius: 10px; overflow: hidden; min-width: 0; }
.iui-accordion-item + .iui-accordion-item { border-top: 1px solid var(--iui-border); }
.iui-accordion-heading { margin: 0; font-size: inherit; }
.iui-accordion-button {
  width: 100%; min-height: 44px; padding: 10px 12px; display: flex; align-items: center;
  justify-content: space-between; gap: 8px; background: transparent; border: 0;
  cursor: pointer; text-align: left; font-weight: 600;
}
.iui-accordion-chevron { display: inline-block; transition: transform 120ms ease; }
.iui-accordion-button[aria-expanded="true"] .iui-accordion-chevron { transform: rotate(90deg); }
.iui-accordion-panel { padding: 0 12px 12px; min-width: 0; }
.iui-chart { position: relative; display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.iui-chart-title { font-weight: 600; font-size: 13px; }
.iui-chart svg { display: block; width: 100%; height: auto; }
.iui-chart svg.iui-chart-pie-svg { max-width: 280px; }
.iui-chart-readout { min-height: 18px; font-size: 12px; color: var(--iui-muted); }
.iui-legend { list-style: none; margin: 0; padding: 0; display: flex; flex-wrap: wrap; gap: 8px 14px; font-size: 12px; }
.iui-legend li { display: inline-flex; align-items: center; gap: 6px; }
.iui-legend-swatch { width: 10px; height: 10px; border-radius: 2px; flex: none; }
.iui-chart-table summary { cursor: pointer; min-height: 44px; display: inline-flex; align-items: center; font-size: 12px; color: var(--iui-muted); }
.iui-chart-table table { border-collapse: collapse; width: 100%; font-size: 12px; }
.iui-chart-table th, .iui-chart-table td { padding: 4px 8px; border-bottom: 1px solid var(--iui-border); text-align: left; }
.iui-pointer { padding: 6px 10px; border: 1px dashed var(--iui-border); border-radius: 8px; color: var(--iui-muted); font-size: 12px; }
.iui-turn-tail { display: flex; flex-direction: column; gap: 10px; min-width: 0; }
.iui-empty { padding: 12px; border: 1px dashed var(--iui-border); border-radius: 10px; color: var(--iui-muted); font-size: 13px; }
.iui-node-error { padding: 8px 10px; border-radius: 8px; border: 1px solid var(--iui-border); color: var(--iui-muted); font-size: 12px; }
.iui-skeleton { display: flex; flex-direction: column; gap: 8px; padding: 12px; }
.iui-skeleton-bar { height: 12px; border-radius: 6px; background: var(--iui-surface-2); overflow: hidden; }
.iui-skeleton-bar::after {
  content: ""; display: block; width: 40%; height: 100%; background: var(--iui-border);
  animation: iui-shimmer 1.4s ease-in-out infinite;
}
@keyframes iui-shimmer { 0% { transform: translateX(-100%); } 100% { transform: translateX(300%); } }
.iui-fallback-text { white-space: pre-wrap; }
.iui-dialog-backdrop {
  position: fixed; inset: 0; z-index: 1000; display: flex; align-items: center; justify-content: center;
  padding: 16px; background: rgba(0, 0, 0, 0.45);
}
.iui-dialog {
  width: min(480px, 100%); max-height: 90vh; overflow: auto; background: var(--iui-surface);
  color: var(--iui-ink); border: 1px solid var(--iui-border); border-radius: 14px;
  padding: 18px; box-shadow: 0 12px 40px rgba(0, 0, 0, 0.25);
}
.iui-dialog h2 { margin: 0 0 6px; font-size: 17px; }
.iui-dialog p { margin: 0 0 10px; }
.iui-dialog-detail {
  margin: 0 0 14px; padding: 10px; border-radius: 8px; background: var(--iui-surface-2);
  border: 1px solid var(--iui-border); white-space: pre-wrap; max-height: 180px; overflow: auto; font-size: 13px;
}
.iui-dialog-actions { display: flex; justify-content: flex-end; gap: 8px; flex-wrap: wrap; }
.iui-state-banner {
  display: flex; gap: 8px; align-items: center; flex-wrap: wrap; padding: 8px 10px;
  border: 1px solid var(--iui-border); border-radius: 8px; font-size: 12px; color: var(--iui-muted);
}
.iui-widget-toolbar { display: flex; justify-content: flex-end; gap: 8px; flex-wrap: wrap; }
.iui-editor {
  display: flex; flex-direction: column; gap: 10px; padding: 12px; border-radius: 10px;
  border: 1px solid var(--iui-border); background: var(--iui-surface-2);
}
.iui-editor-toolbar { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.iui-editor-status { flex: 1 1 auto; min-width: 160px; font-size: 13px; font-weight: 600; color: var(--iui-ink); }
.iui-editor-blocks { display: flex; flex-direction: column; gap: 6px; margin: 0; padding: 10px; border: 1px solid var(--iui-border); border-radius: 8px; min-width: 0; }
.iui-editor-blocks legend { padding: 0 4px; font-size: 12px; color: var(--iui-muted); }
.iui-editor-block { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; padding: 4px 6px; border-radius: 6px; font-size: 13px; }
.iui-editor-block--selected { background: rgba(37, 125, 224, 0.12); }
.iui-editor-block-label { display: flex; align-items: center; gap: 6px; flex: 1 1 160px; min-width: 0; cursor: pointer; }
.iui-editor-block-label span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.iui-editor-block-type { font-size: 11px; padding: 1px 6px; border-radius: 999px; border: 1px solid var(--iui-border); color: var(--iui-muted); }
.iui-editor-instruction { display: flex; flex-direction: column; gap: 6px; font-size: 13px; }
.iui-editor-instruction-actions { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
.iui-editor-hint { font-size: 12px; color: var(--iui-muted); }
.iui-editor-history { display: flex; flex-direction: column; gap: 6px; padding: 10px; border: 1px solid var(--iui-border); border-radius: 8px; }
.iui-editor-history h4 { margin: 0; font-size: 13px; }
.iui-editor-history-actions { display: flex; gap: 6px; flex-wrap: wrap; }
.iui-editor-revision-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 4px; }
.iui-editor-revision-list li { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; font-size: 12px; }
.iui-editor-diff { font-size: 12px; color: var(--iui-muted); }
.iui-editor-diff p { margin: 0 0 4px; }
.iui-export-menu { display: inline-flex; gap: 6px; flex-wrap: wrap; }
@media (prefers-reduced-motion: reduce) {
  .iui-root *, .iui-root *::before, .iui-root *::after {
    animation-duration: 0.001ms !important; animation-iteration-count: 1 !important;
    transition-duration: 0.001ms !important; scroll-behavior: auto !important;
  }
}
`;

/** Insert the stylesheet once; returns a cleanup that removes it if we added it. */
export function injectClientStyles(doc: Document | undefined = typeof document === 'undefined' ? undefined : document): () => void {
  if (!doc) return () => {};
  if (doc.getElementById(STYLE_ELEMENT_ID)) return () => {};
  const style = doc.createElement('style');
  style.id = STYLE_ELEMENT_ID;
  style.textContent = CLIENT_CSS;
  doc.head.appendChild(style);
  return () => {
    if (style.parentNode) style.parentNode.removeChild(style);
  };
}
