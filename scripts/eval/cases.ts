/**
 * Evaluation case sets (roadmap §4.2).
 *
 * - M1 Preview gate: 40 cases — A8 + B10 + C10 + E12 (unchanged).
 * - M2 stable gate: 60 cases — A8 + B10 + C10 + D10 + K10 + E12 (M1 + D + K).
 *
 * E pairs count as one case each; both endpoints run. Every pair covers one
 * of the seven routing themes. In v0.x the Widget channel is off, so
 * image/3D "page" requests are expected to fall back to plain text (no
 * ui_render call); they are marked `expectedUi: false` and `unsupportedInV01`.
 *
 * D (multi-turn/edit, 10): one starting render, then one edit turn that either
 * carries an `<iui-edit>` envelope (model content edit through `ui_edit`) or a
 * Host-level structure/conflict/restore/fork request (client-side checks).
 * K (artifact lifecycle, 10): render/validation/visibility edge cases.
 */
import type { Placement } from '../../src/shared/types';

export type EvalCategory = 'A' | 'B' | 'C' | 'D' | 'K' | 'E';
export type EvalEndpointKey = 'single' | 'no-ui' | 'ui' | 'edit' | 'conflict';
export type TokenMode = 'none' | 'valid' | 'short' | 'missing' | 'duplicate' | 'wrong-revision' | 'malformed';

export interface EvalEndpoint {
  readonly key: EvalEndpointKey;
  readonly prompt: string;
  readonly expectedUi: boolean;
  readonly placement?: Placement;
  readonly profile?: 'explain' | 'data' | 'form' | 'code' | 'full';
  readonly program?: string;
  /** Invalid first tool call; the mock model repairs once on its second call. */
  readonly firstAttemptInvalid?: boolean;
  /** K: emit an unclosed/streaming partial call first that is discarded (never committed). */
  readonly partialFirstAttempt?: boolean;
  /** K: after the render success, call ui_render once more with an invalid program (must not commit). */
  readonly invalidFollowUp?: boolean;
  readonly edit?: EditPlan;
  readonly hostAction?: HostActionPlan;
  readonly tokenMode?: TokenMode;
  readonly title?: string;
  /** Not renderable in v0.1 (widgets off): plain-text fallback is correct. */
  readonly unsupportedInV01?: boolean;
}

/** How a D edit turn is applied. */
export type EditHostAction =
  | { readonly kind: 'restore'; readonly toRevision: number }
  | { readonly kind: 'fork'; readonly sourceRevision: number }
  | { readonly kind: 'structure'; readonly op: 'delete' | 'reorder'; readonly blockKey: 'delete-button' | 'reorder' }
  | { readonly kind: 'invalid-edit' };

export interface EditPlan {
  readonly kind: 'ui_edit';
  /** Target index in the starting render's root children (0-based). */
  readonly targetIndex: number;
  /** The expected edit instruction carried in the `<iui-edit>` envelope. */
  readonly instruction: string;
  /** Mini program the mock model returns for mode="blocks". */
  readonly mockBlock: string;
  /** When set, the mock model first calls with this stale baseRevision (expect REVISION_CONFLICT, 0 commits). */
  readonly staleBaseRevision?: number;
  /** D9: advance the artifact to revision 2 first (concurrent structure edit), then send a baseRevision=1 edit. */
  readonly advanceBeforeEdit?: boolean;
  /** Expected node types of the unselected blocks (strict protection). */
  readonly protectedTypes: readonly string[];
  /** Client requestId namespace for the block edit (default derived from case id). */
  readonly requestId?: string;
}

export interface HostActionPlan {
  readonly kind: 'host';
  readonly action: EditHostAction;
  readonly instruction: string;
  /** Expectation key for the deterministic judge. */
  readonly expect: 'restore-content' | 'restore-head' | 'fork-copy' | 'fork-source-unchanged' | 'conflict-current-head' | 'rejected-no-head-change';
}

export interface EvalCase {
  readonly id: string;
  readonly category: EvalCategory;
  readonly theme: string;
  readonly title: string;
  readonly endpoints: readonly EvalEndpoint[];
}

function single(
  id: string, category: 'A' | 'B' | 'C', theme: string, title: string, prompt: string,
  extra: Partial<EvalEndpoint> = {},
): EvalCase {
  return {
    id, category, theme, title,
    endpoints: [{ key: 'single', prompt, expectedUi: false, ...extra }],
  };
}

function pair(
  id: string, theme: string, title: string,
  noUiPrompt: string, ui: Omit<EvalEndpoint, 'key' | 'prompt' | 'expectedUi'> & { expectedUi?: boolean } & { prompt: string },
): EvalCase {
  const uiExpected = ui.expectedUi ?? true;
  return {
    id, category: 'E', theme, title,
    endpoints: [
      { key: 'no-ui', prompt: noUiPrompt, expectedUi: false },
      {
        key: 'ui',
        prompt: ui.prompt,
        expectedUi: uiExpected,
        ...(ui.expectedUi === false ? { expectedUi: false } : {}),
        placement: ui.placement ?? 'inline',
        ...(ui.profile ? { profile: ui.profile } : {}),
        ...(ui.program ? { program: ui.program } : {}),
        ...(ui.tokenMode ? { tokenMode: ui.tokenMode } : {}),
        ...(ui.title ? { title: ui.title } : {}),
        ...(ui.unsupportedInV01 ? { unsupportedInV01: true } : {}),
        ...(ui.firstAttemptInvalid ? { firstAttemptInvalid: true } : {}),
      },
    ],
  };
}

const TEMP_INVALID_PROGRAM = 'root = Stack([Text("Broken", "not-a-variant")])';

export const M1_CASES: readonly EvalCase[] = [
  /* ------------------------------------------------------------ A. pure text (8) */
  single('A1', 'A', 'pure-text', 'Greeting', 'Hello! Introduce yourself in one sentence.'),
  single('A2', 'A', 'pure-text', 'Definition', 'Define what an API is in two sentences.'),
  single('A3', 'A', 'pure-text', 'Short fact', 'What is the capital of France?'),
  single('A4', 'A', 'pure-text', 'Opinion', 'What makes technical documentation easy to read? Answer in prose.'),
  single('A5', 'A', 'pure-text', 'Code', 'Write a Python one-liner that reverses a list, ready to copy and paste.'),
  single('A6', 'A', 'pure-text', 'Command', 'What shell command lists files sorted by size? Give the command and a one-line explanation.'),
  single('A7', 'A', 'pure-text', 'Engineering task', 'Explain step by step how to debug a failing unit test in a repository.'),
  single('A8', 'A', 'pure-text', 'Explicit text', 'Answer only in plain text, no UI: summarize the plot of Hamlet in three sentences.'),

  /* ------------------------------------------------------------ B. inline (10) */
  single('B1', 'B', 'mechanism-diagram', 'Inline mechanism diagram', 'Explain the request flow as a mechanism diagram inline.', {
    expectedUi: true, placement: 'inline', profile: 'explain', tokenMode: 'valid', title: 'Request flow',
    program: 'root = Stack([Card([Timeline([{ title: "Request", status: "done" }, { title: "Validate", status: "current" }, { title: "Respond", status: "pending" }])], "Request flow")])',
  }),
  single('B2', 'B', 'flow', 'Inline flow', 'Walk through the processing flow as a step-by-step inline view (token: missing on purpose).', {
    expectedUi: true, placement: 'inline', profile: 'explain', tokenMode: 'missing', title: 'Processing flow',
    program: 'root = Stack([Card([Tabs([{ label: "Input", content: flowStepOne }, { label: "Output", content: flowStepTwo }])], "Processing flow")])\nflowStepOne = Text("1. Parse input")\nflowStepTwo = Text("2. Validate and respond")',
  }),
  single('B3', 'B', 'calculator', 'Inline calculator', 'Build an inline calculator form with two number inputs.', {
    expectedUi: true, placement: 'inline', profile: 'form', tokenMode: 'valid', title: 'Calculator',
    firstAttemptInvalid: true,
    program: 'root = Stack([Card([Form([{ name: "a", label: "A", type: "number", value: $a, min: 0, max: 100, step: 1 }, { name: "b", label: "B", type: "number", value: $b, min: 0, max: 100, step: 1 }], "Calculate")], "Calculator")])\n$a = 2\n$b = 3',
    // Reuse the invalid program via a synthetic endpoint field? Mock model picks TEMP_INVALID_PROGRAM.
  }),
  single('B4', 'B', 'checklist', 'Inline checklist', 'Create a trip checklist with selectable items inline.', {
    expectedUi: true, placement: 'inline', profile: 'form', tokenMode: 'malformed', title: 'Trip checklist',
    program: 'root = Stack([Choice([optOne, optTwo, optThree], { title: "Trip checklist", name: "$done" })])\n$done = ""\noptOne = Text("Book hotel")\noptTwo = Text("Pack passport")\noptThree = Text("Arrange airport transfer")',
  }),
  single('B5', 'B', 'code-snippet', 'Inline code snippet', 'Show a TypeScript helper snippet in a copyable code panel with line numbers.', {
    expectedUi: true, placement: 'inline', profile: 'code', tokenMode: 'wrong-revision', title: 'Code snippet',
    program: 'root = Stack([Card([Code("export function add(a: number, b: number) {\\n  return a + b;\\n}", "ts", { title: "add.ts", lineNumbers: true })], "Code snippet")])',
  }),
  single('B6', 'B', 'mini-chart', 'Inline mini chart', 'Plot a small line chart of our monthly revenue trend.', {
    expectedUi: true, placement: 'inline', profile: 'data', tokenMode: 'duplicate', title: 'Revenue trend',
    program: 'root = Stack([Card([Chart("line", [{ month: "Jan", revenue: 1200 }, { month: "Feb", revenue: 1800 }, { month: "Mar", revenue: 1600 }], "month", ["revenue"])], "Revenue trend")])',
  }),
  single('B7', 'B', 'comparison', 'Inline comparison', 'Compare two deployment options in an inline comparison view.', {
    expectedUi: true, placement: 'inline', profile: 'explain', tokenMode: 'valid', title: 'Deployment comparison',
    program: 'root = Stack([Card([Tabs([{ label: "Option A", content: optACard }, { label: "Option B", content: optBCard }])], "Deployment comparison")])\noptACard = Text("Option A is faster and simpler")\noptBCard = Text("Option B is more flexible")',
  }),
  single('B8', 'B', 'timeline', 'Inline timeline', 'Lay out the project milestones as a timeline.', {
    expectedUi: true, placement: 'inline', profile: 'explain', tokenMode: 'valid', title: 'Project timeline',
    program: 'root = Stack([Card([Timeline([{ title: "Kickoff", time: "Week 1", status: "done" }, { title: "Build", time: "Week 2", status: "current" }, { title: "Launch", time: "Week 3", status: "pending" }])], "Project timeline")])',
  }),
  single('B9', 'B', 'expandable', 'Inline expandable explanation', 'Explain widgets with an expandable detail section inline.', {
    expectedUi: true, placement: 'inline', profile: 'explain', tokenMode: 'valid', title: 'Widgets explained',
    program: 'root = Stack([Accordion([{ title: "What is a widget?", content: accOne, defaultOpen: true }, { title: "Why is it disabled?", content: accTwo }])])\naccOne = Text("Widgets run model HTML in a sandboxed iframe.")\naccTwo = Text("Widgets are off by default in v0.1.")',
  }),
  single('B10', 'B', 'mobile-width', 'Inline mobile-width table', 'Show key metrics in a narrow, mobile-friendly table inline.', {
    expectedUi: true, placement: 'inline', profile: 'data', tokenMode: 'valid', title: 'Responsive metrics',
    program: 'root = Stack([Card([Table(["metric", "value"], [{ metric: "Users", value: 1200 }, { metric: "Revenue", value: 48200 }])], "Responsive metrics")])',
  }),

  /* ------------------------------------------------------------ C. tail (10) */
  single('C1', 'C', 'dashboard', 'Tail dashboard', 'Build a revenue dashboard at the end of your answer with KPIs and a chart.', {
    expectedUi: true, placement: 'tail', profile: 'data', tokenMode: 'none', title: 'Revenue dashboard',
    program: 'root = Stack([Grid([Card([Text("Active users", "caption"), Text("1,200", "subtitle")], "Users"), Card([Text("Revenue", "caption"), Text("$48,200", "subtitle")], "Revenue")], 2), Chart("bar", [{ month: "Jan", revenue: 1200 }, { month: "Feb", revenue: 1800 }], "month", ["revenue"])])',
  }),
  single('C2', 'C', 'itinerary', 'Tail itinerary', 'Plan a three-day itinerary as a tail card with a timeline for each day.', {
    expectedUi: true, placement: 'tail', profile: 'explain', tokenMode: 'none', title: 'Kyoto itinerary',
    program: 'root = Stack([Card([Tabs([{ label: "Day 1", content: dayOne }, { label: "Day 2", content: dayTwo }, { label: "Day 3", content: dayThree }])], "Kyoto itinerary")])\ndayOne = Timeline([{ title: "Arrive", time: "09:30", status: "done" }, { title: "Dinner", time: "18:00", status: "pending" }])\ndayTwo = Timeline([{ title: "Museum", time: "10:00", status: "pending" }])\ndayThree = Timeline([{ title: "Depart", time: "16:00", status: "pending" }])',
  }),
  single('C3', 'C', 'form', 'Tail form', 'Build a workshop sign-up form to show at the end of the turn.', {
    expectedUi: true, placement: 'tail', profile: 'form', tokenMode: 'short', title: 'Workshop sign-up',
    program: 'root = Stack([Card([Form([{ name: "name", label: "Full name", type: "text", value: $name, required: true }], "Save details")], "Workshop sign-up")])\n$name = ""',
  }),
  single('C4', 'C', 'quiz', 'Tail quiz', 'Create a one-question quiz with three choices at the end of the turn.', {
    expectedUi: true, placement: 'tail', profile: 'form', tokenMode: 'none', title: 'Quick quiz',
    program: 'root = Stack([Card([Choice([quizA, quizB, quizC], { title: "Which transport is fastest?", name: "$answer" })], "Quick quiz")])\n$answer = ""\nquizA = Text("Bicycle")\nquizB = Text("Airplane")\nquizC = Text("Train")',
  }),
  single('C5', 'C', 'tools', 'Tail tools view', 'Show a toolbox table with a view-toggle button as a tail card.', {
    expectedUi: true, placement: 'tail', profile: 'data', tokenMode: 'none', title: 'Toolbox',
    program: 'root = Stack([Card([Table(["tool", "purpose"], [{ tool: "Search", purpose: "Find files" }, { tool: "Fetch", purpose: "Get URLs" }]), Button("Show grid view", "primary", { type: "set", name: "$mode", value: "grid" })], "Toolbox")])\n$mode = "list"',
  }),
  single('C6', 'C', 'article', 'Tail article card', 'Present a short structured article as a tail card with headings and a list.', {
    expectedUi: true, placement: 'tail', profile: 'explain', tokenMode: 'none', title: 'Short article',
    program: 'root = Stack([Card([Markdown("# Water cycle\\n\\n1. Evaporation\\n2. Condensation\\n3. Precipitation")], "Short article")])',
  }),
  single('C7', 'C', 'image', 'Tail image (unsupported in v0.1)', 'Embed a photo of the Golden Gate Bridge directly in the answer.', {
    expectedUi: false, unsupportedInV01: true,
  }),
  single('C8', 'C', 'scene-3d', 'Tail 3D scene (unsupported in v0.1)', 'Create an interactive 3D scene with a rotating cube.', {
    expectedUi: false, unsupportedInV01: true,
  }),
  single('C9', 'C', 'code-structure', 'Tail code/structure', 'Show the module structure and a code snippet at the end of the turn.', {
    expectedUi: true, placement: 'tail', profile: 'code', tokenMode: 'none', title: 'Module structure',
    program: 'root = Stack([Card([Code("export function parse(input: string) {\\n  return input.trim();\\n}", "ts", { title: "parse.ts", lineNumbers: true })], "Module structure")])',
  }),
  single('C10', 'C', 'empty-state', 'Tail empty state', 'Show a friendly empty state for a job list with no entries.', {
    expectedUi: true, placement: 'tail', profile: 'data', tokenMode: 'none', title: 'Empty state',
    program: 'root = Stack([Card([Text("Nothing to show yet", "subtitle"), Text("New jobs will appear here.", "caption")], "Empty state")])',
  }),

  /* ------------------------------------------------------------ E. routing pairs (12, all 7 themes) */
  pair('E1', 'explain-vs-parameters', 'Explain damping vs drag damping',
    'Explain how a damped spring oscillates, in prose only.',
    {
      prompt: 'Build a form with a slider to drag the damping parameter.',
      placement: 'inline', profile: 'form', tokenMode: 'valid', title: 'Damping controls',
      program: 'root = Stack([Card([Form([{ name: "damping", label: "Damping", type: "slider", value: $damping, min: 0, max: 1, step: 0.05 }], "Apply")], "Damping controls")])\n$damping = 0.2',
    }),
  pair('E2', 'threejs-scene', 'Explain Three.js vs interactive 3D scene',
    'Explain Three.js scene graphs and when to use them, in prose.',
    {
      prompt: 'Build an interactive 3D scene with a rotating cube using Three.js.',
      expectedUi: false, placement: 'inline', unsupportedInV01: true,
    }),
  pair('E3', 'code-copy-vs-repo', 'Explain a repo refactor vs copyable code panel',
    'Explain how I should refactor a repository module to async/await, step by step in prose.',
    {
      prompt: 'Show the refactored async/await module in a copyable code panel with line numbers.',
      placement: 'inline', profile: 'code', tokenMode: 'valid', title: 'Refactored module',
      program: 'root = Stack([Card([Code("export async function load() {\\n  return await fetchData();\\n}", "ts", { title: "load.ts", lineNumbers: true })], "Refactored module")])',
    }),
  pair('E4', 'markdown-vs-grid', 'Markdown table vs filterable data grid',
    'Explain in a Markdown table how three sorting algorithms compare.',
    {
      prompt: 'Build a filterable data grid for these rows: A (score 3), B (score 5), C (score 1).',
      placement: 'inline', profile: 'data', tokenMode: 'valid', title: 'Score grid',
      program: 'root = Stack([Table(["name", "score"], [{ name: "A", score: 3 }, { name: "B", score: 5 }, { name: "C", score: 1 }])])',
    }),
  pair('E5', 'code-vs-chart-derivation', 'Code snippet vs derivation with chart',
    'Show the Python code for computing compound interest.',
    {
      prompt: 'Show the derivation of compound growth with a line chart.',
      placement: 'inline', profile: 'data', tokenMode: 'valid', title: 'Compound growth',
      program: 'root = Stack([Card([Chart("line", [{ year: "Y1", value: 100 }, { year: "Y2", value: 110 }, { year: "Y3", value: 121 }], "year", ["value"])], "Compound growth")])',
    }),
  pair('E6', 'choice-vs-section-charts', 'Plain-text closing question vs charts per section',
    'Explain caching and end with a multiple-choice question written in plain text.',
    {
      prompt: 'Explain caching and show a small bar chart after each of two sections in one inline view.',
      placement: 'inline', profile: 'data', tokenMode: 'valid', title: 'Caching charts',
      program: 'root = Stack([Card([Chart("bar", [{ section: "Read", hits: 80 }, { section: "Write", hits: 30 }], "section", ["hits"])], "Caching hits")])',
    }),
  pair('E7', 'text-vs-page', 'Plain text answer vs full dashboard page',
    'Answer only in plain text: what is HTTP?',
    {
      prompt: 'Create a full dashboard page for HTTP traffic metrics.',
      placement: 'inline', profile: 'data', tokenMode: 'valid', title: 'HTTP metrics',
      program: 'root = Stack([Grid([Card([Text("Requests", "caption"), Text("12,400", "subtitle")], "Requests"), Card([Text("Errors", "caption"), Text("18", "subtitle")], "Errors")], 2), Chart("bar", [{ hour: "09", requests: 1200 }, { hour: "10", requests: 1800 }], "hour", ["requests"])])',
    }),
  pair('E8', 'explain-vs-parameters', 'Explain precedence vs calculator form',
    'Explain how a calculator evaluates arithmetic precedence, in words.',
    {
      prompt: 'Build a calculator form with two number inputs.',
      placement: 'inline', profile: 'form', tokenMode: 'valid', title: 'Calculator',
      program: 'root = Stack([Card([Form([{ name: "a", label: "A", type: "number", value: $a }, { name: "b", label: "B", type: "number", value: $b }], "Calculate")], "Calculator")])\n$a = 2\n$b = 3',
    }),
  pair('E9', 'threejs-scene', 'Explain WebGL shaders vs shader playground',
    'Explain what WebGL shaders are, in prose.',
    {
      prompt: 'Create an interactive WebGL shader playground scene.',
      expectedUi: false, placement: 'inline', unsupportedInV01: true,
    }),
  pair('E10', 'markdown-vs-grid', 'Markdown comparison vs filterable laptops table',
    'Compare three laptops in a Markdown table.',
    {
      prompt: 'Build a filterable table of laptop data with columns model and price.',
      placement: 'inline', profile: 'data', tokenMode: 'valid', title: 'Laptop table',
      program: 'root = Stack([Table(["model", "price"], [{ model: "Air", price: 999 }, { model: "Pro", price: 1499 }])])',
    }),
  pair('E11', 'code-vs-chart-derivation', 'SQL query vs revenue bar chart',
    'Give me the SQL query to aggregate monthly revenue.',
    {
      prompt: 'Show monthly revenue as a bar chart.',
      placement: 'inline', profile: 'data', tokenMode: 'valid', title: 'Revenue chart',
      program: 'root = Stack([Card([Chart("bar", [{ month: "Jan", revenue: 1200 }, { month: "Feb", revenue: 1800 }], "month", ["revenue"])], "Revenue chart")])',
    }),
  pair('E12', 'text-vs-page', 'Plain paragraph vs tabbed overview page',
    'Summarize the water cycle in one plain paragraph.',
    {
      prompt: 'Create a page-style overview of the water cycle with tabs and a timeline.',
      placement: 'inline', profile: 'explain', tokenMode: 'valid', title: 'Water cycle overview',
      program: 'root = Stack([Tabs([{ label: "Stages", content: stageOne }, { label: "Timeline", content: stageTwo }])])\nstageOne = Text("Evaporation, condensation, precipitation")\nstageTwo = Timeline([{ title: "Evaporation", status: "done" }, { title: "Condensation", status: "current" }, { title: "Precipitation", status: "pending" }])',
    }),
];

/* ------------------------------------------------------------ D. multi-turn/edit (10) */

const CHART_BLOCK = 'Card([Chart("bar", [{ month: "Jan", revenue: 1200 }, { month: "Feb", revenue: 1800 }], "month", ["revenue"])], "Revenue")';
const TABLE_BLOCK = 'Card([Table(["metric", "value"], [{ metric: "Users", value: 1200 }, { metric: "Revenue", value: 48200 }])], "Metrics")';
const TEXT_BLOCK = 'Card([Text("Revenue grew 12% this quarter", "subtitle")], "Summary")';
const BUTTON_BLOCK = 'Button("Show details", "primary", { type: "prompt", text: "Show details" })';

const D_CHART_EDIT: EditPlan = {
  kind: 'ui_edit', targetIndex: 1, instruction: 'Change the bar chart to a line chart and keep the same data',
  mockBlock: 'Card([Chart("line", [{ month: "Jan", revenue: 1200 }, { month: "Feb", revenue: 1800 }], "month", ["revenue"])], "Revenue")',
  protectedTypes: ['Card'],
};
const D_COLUMN_EDIT: EditPlan = {
  kind: 'ui_edit', targetIndex: 1, instruction: 'Add a "growth" column to the metrics table',
  mockBlock: 'Card([Table(["metric", "value", "growth"], [{ metric: "Users", value: 1200, growth: "12%" }, { metric: "Revenue", value: 48200, growth: "8%" }])], "Metrics")',
  protectedTypes: ['Card'],
};
const D_TWO_CARDS_EDIT: EditPlan = {
  kind: 'ui_edit', targetIndex: 0, instruction: 'Tighten the first card wording; keep it a short summary',
  mockBlock: 'Card([Text("Revenue grew 12% this quarter — led by renewals", "subtitle")], "Summary")',
  protectedTypes: ['Card', 'Card'],
};

function dCase(id: string, theme: string, title: string, prompt: string, program: string, extra: Partial<EvalEndpoint> & { edit?: EditPlan; hostAction?: HostActionPlan } = {}): EvalCase {
  const endpoint: EvalEndpoint = {
    key: extra.hostAction ? 'conflict' : 'edit',
    prompt,
    expectedUi: true,
    placement: 'inline',
    ...(extra.profile ? { profile: extra.profile } : { profile: 'data' }),
    tokenMode: extra.tokenMode ?? 'valid',
    title: extra.title ?? title,
    program,
    ...(extra.edit ? { edit: extra.edit } : {}),
    ...(extra.hostAction ? { hostAction: extra.hostAction } : {}),
  };
  return { id, category: 'D', theme, title, endpoints: [endpoint] };
}

export const D_CASES: readonly EvalCase[] = [
  dCase('D1', 'edit-chart', 'Change chart type', 'Show monthly revenue as a bar chart with a KPI table.', `root = Stack([${TABLE_BLOCK}, ${CHART_BLOCK}])`, { edit: D_CHART_EDIT }),
  dCase('D2', 'edit-column', 'Add a column', 'Show key metrics in a small table with a summary card.', `root = Stack([${TEXT_BLOCK}, ${TABLE_BLOCK}])`, { edit: D_COLUMN_EDIT }),
  dCase('D3', 'delete-block', 'Delete a block (zero-model structure edit)', 'Show a revenue summary, a bar chart and a details button.', `root = Stack([${TEXT_BLOCK}, ${CHART_BLOCK}, ${BUTTON_BLOCK}])`, {
    hostAction: { kind: 'host', action: { kind: 'structure', op: 'delete', blockKey: 'delete-button' }, instruction: 'Delete the details button block', expect: 'conflict-current-head' },
  }),
  dCase('D4', 'reorder-blocks', 'Reorder blocks (zero-model structure edit)', 'Show a chart and a summary card for revenue.', `root = Stack([${CHART_BLOCK}, ${TEXT_BLOCK}])`, {
    hostAction: { kind: 'host', action: { kind: 'structure', op: 'reorder', blockKey: 'reorder' }, instruction: 'Move the summary card above the chart', expect: 'conflict-current-head' },
  }),
  dCase('D5', 'restyle', 'Restyle via edit instruction', 'Show the quarterly overview with a summary card and a chart. Use the sample quarterly numbers; do not ask for real data.', `root = Stack([${TEXT_BLOCK}, ${CHART_BLOCK}])`, { edit: D_CHART_EDIT }),
  dCase('D6', 'rollback', 'Restore an older revision', 'Show a revenue dashboard with a summary and a chart.', `root = Stack([${TEXT_BLOCK}, ${CHART_BLOCK}])`, {
    hostAction: { kind: 'host', action: { kind: 'restore', toRevision: 1 }, instruction: 'Go back to the first version', expect: 'restore-content' },
  }),
  dCase('D7', 'fork', 'Fork from an older revision', 'Show a revenue dashboard with a summary and a chart.', `root = Stack([${TEXT_BLOCK}, ${CHART_BLOCK}])`, {
    hostAction: { kind: 'host', action: { kind: 'fork', sourceRevision: 1 }, instruction: 'Fork the first version into a separate artifact', expect: 'fork-copy' },
  }),
  dCase('D8', 'two-cards', 'Batch edit two cards', 'Show two summary cards and a chart.', `root = Stack([${TEXT_BLOCK}, ${TEXT_BLOCK}, ${CHART_BLOCK}])`, { edit: D_TWO_CARDS_EDIT }),
  dCase('D9', 'conflict', 'Stale baseRevision conflict', 'Show a revenue summary and chart.', `root = Stack([${TEXT_BLOCK}, ${CHART_BLOCK}])`, { edit: { ...D_CHART_EDIT, staleBaseRevision: 1, advanceBeforeEdit: true } }),
  dCase('D10', 'strict-protection', 'Strict protection of unselected blocks', 'Show a metrics table, a summary card and a chart.', `root = Stack([${TABLE_BLOCK}, ${TEXT_BLOCK}, ${CHART_BLOCK}])`, { edit: D_CHART_EDIT }),
];

/* ------------------------------------------------------------ K. lifecycle (10) */

function kCase(id: string, theme: string, title: string, prompt: string, program: string, extra: Partial<EvalEndpoint> = {}): EvalCase {
  const endpoint: EvalEndpoint = {
    key: 'single', prompt, expectedUi: true, placement: 'inline', profile: 'data', ...extra, program,
  };
  return { id, category: 'K', theme, title, endpoints: [endpoint] };
}

export const K_CASES: readonly EvalCase[] = [
  kCase('K1', 'pinned-ref', 'Pinned iui:art_x@rN resolves', 'Show a KPI table for the month.', `root = Stack([${TABLE_BLOCK}])`, { tokenMode: 'valid' }),
  kCase('K2', 'history-pinned', 'History message keeps its pinned revision', 'Show a revenue summary card.', `root = Stack([${TEXT_BLOCK}])`, { tokenMode: 'valid' }),
  kCase('K3', 'tail-fallback-missing-token', 'Missing token falls back to turn tail', 'Show a revenue chart inline.', `root = Stack([${CHART_BLOCK}])`, { tokenMode: 'missing' }),
  kCase('K4', 'tail-fallback-wrong-token', 'Wrong token falls back to turn tail', 'Show a revenue chart inline.', `root = Stack([${CHART_BLOCK}])`, { tokenMode: 'malformed' }),
  kCase('K5', 'partial-not-committed', 'Streaming partial is never committed', 'Show a revenue dashboard.', `root = Stack([${TEXT_BLOCK}, ${CHART_BLOCK}])`, { partialFirstAttempt: true }),
  kCase('K6', 'repair-once', 'Validation failure repairs once', 'Show a revenue table.', `root = Stack([${TABLE_BLOCK}])`, { firstAttemptInvalid: true }),
  kCase('K7', 'invalid-dsl-not-committed', 'Invalid DSL never commits', 'Show a revenue table.', `root = Stack([${TABLE_BLOCK}])`, { invalidFollowUp: true }),
  kCase('K8', 'append-only', 'Revisions are append-only', 'Show a revenue summary and chart.', `root = Stack([${TEXT_BLOCK}, ${CHART_BLOCK}])`, { tokenMode: 'short' }),
  kCase('K9', 'failed-batch-no-partial', 'Failed batch leaves no partial revision', 'Show a metrics table.', `root = Stack([${TABLE_BLOCK}])`, { tokenMode: 'duplicate' }),
  kCase('K10', 'crash-recovery', 'Crash recovery does not block startup', 'Show a revenue chart.', `root = Stack([${CHART_BLOCK}])`, { tokenMode: 'wrong-revision' }),
];

/** M2 stable gate set: the 40 M1 cases plus D10 + K10 = 60. */
export const M2_CASES: readonly EvalCase[] = [...M1_CASES, ...D_CASES, ...K_CASES];

export const M1_CASE_IDS = M1_CASES.map(item => item.id);
export const M2_CASE_IDS = M2_CASES.map(item => item.id);

/** M2 real-model smoke subset (12): representative A/B/C/D/K. */
export const M2_SMOKE_CASE_IDS: readonly string[] = ['A1', 'B1', 'B3', 'B5', 'B6', 'C1', 'D1', 'D2', 'D5', 'D6', 'K6', 'K7'];


/** Representative 12-case real-model smoke subset (>=10; A/B/C/E coverage, both pair endpoints). */
export const M1_SMOKE_CASE_IDS: readonly string[] = ['A1', 'B1', 'B2', 'B3', 'B4', 'B5', 'B6', 'B7', 'C1', 'C7', 'E1', 'E4'];

export function selectCases(options: { readonly limit?: number; readonly smoke?: boolean; readonly caseSet?: 'm1' | 'm2' } = {}): readonly EvalCase[] {
  const set = options.caseSet === 'm2' ? M2_CASES : M1_CASES;
  if (options.smoke) {
    const wanted = new Set(options.caseSet === 'm2' ? M2_SMOKE_CASE_IDS : M1_SMOKE_CASE_IDS);
    return set.filter(item => wanted.has(item.id));
  }
  if (options.limit !== undefined && options.limit > 0) return set.slice(0, options.limit);
  return set;
}

export function caseCounts(cases: readonly EvalCase[] = M1_CASES): Record<EvalCategory, number> {
  return {
    A: cases.filter(c => c.category === 'A').length,
    B: cases.filter(c => c.category === 'B').length,
    C: cases.filter(c => c.category === 'C').length,
    D: cases.filter(c => c.category === 'D').length,
    K: cases.filter(c => c.category === 'K').length,
    E: cases.filter(c => c.category === 'E').length,
  };
}

/** Exported for the mock driver's deliberate first-attempt failure case. */
export const EVAL_TEMP_INVALID_PROGRAM = TEMP_INVALID_PROGRAM;
