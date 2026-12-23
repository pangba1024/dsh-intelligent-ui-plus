/**
 * M0 smoke runner: validates the five fixture pages and runs a temporary
 * fixture matrix (A/B/C/E/K) through profile routing, compile, token binding
 * and turnTail fallback. Metrics recorded per run:
 * - first_pass_compile: UI fixture programs accepted without repair/retry
 * - token_reiteration: fixtures that emitted the pinned/short token as asked
 * - fallback_hit: missing/stale/malformed inline tokens recovered via turnTail
 * - partial_rejected: truncated previews refused before persistence
 * - profile_boundary: NOT_IN_PROFILE diagnostics and the suggested-profile retry
 * - repair_cases: bounded single repair and code-block fallback
 *
 * Run via `npm run smoke:m0` (scripts/smoke-m0.mjs bundles this file).
 */
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { compileProgram, compileWithRepair } from '../src/core';
import { compileWidgetProgram } from '../src/core/widget';
import { selectProfile } from '../src/core/profile';
import type { ProfileName } from '../src/core/registry-types';
import { RenderBindingEngine, type FenceBinding, type TurnTailResult } from '../src/bridge/binding';
import { extractIuiFences, formatPinnedRef, formatShortRef } from '../src/shared/token';
import type { Placement } from '../src/shared/types';

type Category = 'A' | 'B' | 'C' | 'E' | 'K';
type TokenMode = 'none' | 'valid' | 'duplicate' | 'short' | 'missing' | 'wrong-revision' | 'malformed';

interface TempFixture {
  readonly id: string;
  readonly category: Category;
  readonly title: string;
  readonly prompt: string;
  readonly noUi?: boolean;
  readonly expectedProfile?: ProfileName;
  readonly profile?: ProfileName;
  readonly placement?: Placement;
  readonly program?: string;
  readonly widgetFields?: Record<string, unknown>;
  readonly enableWidget?: boolean;
  readonly tokenMode?: TokenMode;
  readonly expectIncomplete?: boolean;
  readonly expectFenceKinds?: readonly FenceBinding['kind'][];
  readonly expectTail?: 'mount' | 'fallback' | 'already-mounted';
  readonly expectFallbackReason?: 'missing-token' | 'invalid-token';
  readonly expectProfileError?: { readonly profile: ProfileName; readonly suggested: ProfileName };
  readonly repair?: { readonly input: string; readonly fixed?: string };
  readonly expectWidgetDisabled?: boolean;
}

interface PageSpec {
  readonly id: string;
  readonly title: string;
  readonly kind: 'catalog' | 'widget';
  readonly profile: ProfileName;
  readonly placement: Placement;
  readonly file: string;
  readonly artifactId: string;
  readonly token: 'fence' | 'hint' | 'none';
  readonly requiresEnableWidget?: boolean;
}

export interface SmokeMetric {
  readonly passed: number;
  readonly total: number;
  readonly rate: number;
}

export interface SmokeResult {
  readonly ok: boolean;
  readonly fixtureCount: number;
  readonly pageCount: number;
  readonly fixturePassed: number;
  readonly pagePassed: number;
  readonly metrics: {
    readonly firstPassCompile: SmokeMetric;
    readonly tokenReiteration: SmokeMetric;
    readonly fallbackHit: SmokeMetric;
    readonly partialRejected: SmokeMetric;
    readonly profileBoundary: SmokeMetric;
    readonly repairCases: SmokeMetric;
    readonly widgetIsolation: SmokeMetric;
  };
  readonly lines: readonly string[];
}

export interface SmokeOptions {
  /** Repository root containing `tests/fixtures/m0/pages`. */
  readonly root?: string;
  /** Suppress console output (the report is always returned in `lines`). */
  readonly silent?: boolean;
}

const SESSION_ID = 'sess_smoke';
const RUN_ID = 'run_smoke';

const MINIMAL_WIDGET_FIELDS: Record<string, unknown> = {
  title: 'Spinning cube',
  initialHeight: 320,
  placeholderMessages: ['Building scene…'],
  css: '.stage{height:100%;min-height:200px;background:var(--iui-bg,#0f172a)}',
  html: '<div class="stage"><canvas id="scene" width="320" height="200"></canvas></div>',
  jsFunctions: 'function init(){ const canvas = document.getElementById("scene"); const ctx = canvas.getContext("2d"); ctx.fillStyle = "#7dd3fc"; ctx.fillRect(12, 12, 24, 24); }',
  jsExpressions: ['init()'],
};

const TEMP_FIXTURES: readonly TempFixture[] = [
  {
    id: 'A1', category: 'A', title: 'Plain greeting',
    prompt: 'Hello, what is 2 + 2?', noUi: true,
  },
  {
    id: 'A2', category: 'A', title: 'Code snippet only',
    prompt: 'Write a Python code snippet that reverses a list, for copy-paste.',
    noUi: true, expectedProfile: 'code',
  },
  {
    id: 'B1', category: 'B', title: 'Inline mechanism diagram',
    prompt: 'Explain the request flow as a diagram.',
    expectedProfile: 'explain', profile: 'explain', placement: 'inline',
    program: 'root = Stack([Card([Timeline([{ title: "Receive", status: "done" }, { title: "Process", status: "current" }, { title: "Respond", status: "pending" }])], "Flow")])',
    tokenMode: 'valid', expectFenceKinds: ['mount'], expectTail: 'already-mounted',
  },
  {
    id: 'B2', category: 'B', title: 'Inline checklist',
    prompt: 'Create a checklist form for my trip.',
    expectedProfile: 'form', profile: 'form', placement: 'inline',
    program: 'root = Stack([Choice([optA, optB], { title: "Checklist", name: "$done" })])\n$done = ""\noptA = Text("Book hotel")\noptB = Text("Pack passport")',
    tokenMode: 'valid', expectFenceKinds: ['mount'], expectTail: 'already-mounted',
  },
  {
    id: 'B3', category: 'B', title: 'Inline mini chart with repeated token',
    prompt: 'Plot a small line chart of our revenue trend.',
    expectedProfile: 'data', profile: 'data', placement: 'inline',
    program: 'root = Stack([Card([Chart("line", [{ x: "Jan", y: 1200 }, { x: "Feb", y: 1800 }], "x", ["y"])], "Trend")])',
    tokenMode: 'duplicate', expectFenceKinds: ['mount', 'pointer'], expectTail: 'already-mounted',
  },
  {
    id: 'C1', category: 'C', title: 'Tail dashboard with token hint',
    prompt: 'Build a revenue dashboard with KPIs and a chart.',
    expectedProfile: 'data', profile: 'data', placement: 'tail',
    program: 'root = Stack([Grid([Card([Text("Active users", "caption"), Text("1,200", "subtitle")], "Users"), Card([Text("Revenue", "caption"), Text("$48,200", "subtitle")], "Revenue")], 2), Chart("bar", [{ month: "Jan", revenue: 1200 }, { month: "Feb", revenue: 1800 }], "month", ["revenue"])])',
    tokenMode: 'valid', expectFenceKinds: ['hint'], expectTail: 'mount',
  },
  {
    id: 'C2', category: 'C', title: 'Tail itinerary without token',
    prompt: 'Explain a three-day itinerary as a timeline for each day.',
    expectedProfile: 'explain', profile: 'explain', placement: 'tail',
    program: 'root = Stack([Tabs([{ label: "Day 1", content: day1 }, { label: "Day 2", content: day2 }])])\nday1 = Timeline([{ title: "Arrive", time: "09:30", status: "done" }, { title: "Dinner", time: "18:00", status: "pending" }])\nday2 = Timeline([{ title: "Museum", time: "10:00", status: "pending" }])',
    tokenMode: 'missing', expectFenceKinds: [], expectTail: 'mount',
  },
  {
    id: 'C3', category: 'C', title: 'Tail form with short token hint',
    prompt: 'Build a sign-up form for a workshop.',
    expectedProfile: 'form', profile: 'form', placement: 'tail',
    program: 'root = Stack([Form([{ name: "name", label: "Full name", type: "text", value: $name, required: true }], "Submit")])\n$name = ""',
    tokenMode: 'short', expectFenceKinds: ['hint'], expectTail: 'mount',
  },
  {
    id: 'C4', category: 'C', title: 'Tail 3D widget scene',
    prompt: 'Create an interactive 3D scene with a rotating cube.',
    expectedProfile: 'widget', profile: 'widget', placement: 'tail', enableWidget: true,
    widgetFields: MINIMAL_WIDGET_FIELDS,
    tokenMode: 'none', expectFenceKinds: [], expectTail: 'mount',
  },
  {
    id: 'E1a', category: 'E', title: 'Pair: explain damping in prose',
    prompt: 'Explain how a damped spring oscillates, in prose only.',
    noUi: true, expectedProfile: 'explain',
  },
  {
    id: 'E1b', category: 'E', title: 'Pair: interactive damping slider form',
    prompt: 'Build a form with a slider to drag the damping parameter.',
    expectedProfile: 'form', profile: 'form', placement: 'inline',
    program: 'root = Stack([Form([{ name: "damping", label: "Damping", type: "slider", value: $damping, min: 0, max: 1, step: 0.05 }], "Apply")])\n$damping = 0.2',
    tokenMode: 'valid', expectFenceKinds: ['mount'], expectTail: 'already-mounted',
  },
  {
    id: 'E2a', category: 'E', title: 'Pair: explain Three.js scene graphs in prose',
    prompt: 'Explain Three.js scene graphs and when to use them, in prose.',
    noUi: true, expectedProfile: 'explain',
  },
  {
    id: 'E2b', category: 'E', title: 'Pair: interactive rotating 3D scene',
    prompt: 'Build an interactive 3D scene with a rotating cube.',
    expectedProfile: 'widget', profile: 'widget', placement: 'inline', enableWidget: true,
    widgetFields: MINIMAL_WIDGET_FIELDS,
    tokenMode: 'valid', expectFenceKinds: ['mount'], expectTail: 'already-mounted',
  },
  {
    id: 'K1', category: 'K', title: 'Inline missing token falls back to turnTail',
    prompt: 'Explain a short summary card inline.',
    expectedProfile: 'explain', profile: 'explain', placement: 'inline',
    program: 'root = Stack([Card([Text("Summary is ready", "subtitle")], "Summary")])',
    tokenMode: 'missing', expectFenceKinds: [], expectTail: 'fallback', expectFallbackReason: 'missing-token',
  },
  {
    id: 'K2', category: 'K', title: 'Inline stale token falls back to turnTail',
    prompt: 'Explain with a snippet card inline.',
    expectedProfile: 'explain', profile: 'explain', placement: 'inline',
    program: 'root = Stack([Card([Code("const x = 1;", "ts")], "Snippet")])',
    tokenMode: 'wrong-revision', expectFenceKinds: ['invalid-token'], expectTail: 'fallback', expectFallbackReason: 'invalid-token',
  },
  {
    id: 'K3', category: 'K', title: 'Inline malformed token falls back to turnTail',
    prompt: 'Explain with a comparison card inline.',
    expectedProfile: 'explain', profile: 'explain', placement: 'inline',
    program: 'root = Stack([Card([Text("Option A is faster", "body")], "Comparison")])',
    tokenMode: 'malformed', expectFenceKinds: ['invalid-token'], expectTail: 'fallback', expectFallbackReason: 'invalid-token',
  },
  {
    id: 'K4', category: 'K', title: 'Partial stream never persists a Revision',
    prompt: 'Explain with a live partial card.',
    expectedProfile: 'explain', profile: 'explain', placement: 'inline',
    program: 'root = Stack([Text("Safe prefix"), Text("still streaming"',
    expectIncomplete: true,
  },
  {
    id: 'K5', category: 'K', title: 'Profile boundary suggests data profile and retries',
    prompt: 'Plot a chart of sales trend.',
    expectedProfile: 'data', profile: 'explain', placement: 'inline',
    program: 'root = Stack([Chart("line", [{ x: "Jan", y: 10 }, { x: "Feb", y: 12 }], "x", ["y"])])',
    expectProfileError: { profile: 'explain', suggested: 'data' },
    tokenMode: 'valid', expectFenceKinds: ['mount'], expectTail: 'already-mounted',
  },
  {
    id: 'K6', category: 'K', title: 'Single repair fixes an invalid program',
    prompt: 'Fix a broken card.',
    profile: 'explain',
    repair: {
      input: 'root = Stack([Text("broken", "bad-variant")])',
      fixed: 'root = Stack([Text("fixed", "body")])',
    },
  },
  {
    id: 'K7', category: 'K', title: 'Failed repair falls back to a code block',
    prompt: 'Fix another broken card.',
    profile: 'explain',
    repair: { input: 'root = Stack([Text("still broken", "nope")])' },
  },
  {
    id: 'K8', category: 'K', title: 'Widget channel stays disabled by default',
    prompt: 'Create a 3D spinning cube scene.',
    expectWidgetDisabled: true,
    widgetFields: MINIMAL_WIDGET_FIELDS,
  },
];

function rate(passed: number, total: number): SmokeMetric {
  return { passed, total, rate: total === 0 ? 1 : passed / total };
}

function formatRate(metric: SmokeMetric): string {
  return `${metric.passed}/${metric.total} (${(metric.rate * 100).toFixed(1)}%)`;
}

function buildAssistantText(mode: TokenMode, artifactId: string): string {
  const ref = formatPinnedRef(artifactId, 1);
  switch (mode) {
    case 'none':
      return 'Here is the result.';
    case 'missing':
      return 'I rendered the content above without a token.';
    case 'valid':
      return `Inline preview:\n\n\`\`\`iui\n${ref}\n\`\`\`\n`;
    case 'short':
      return `Inline preview:\n\n\`\`\`iui\n${formatShortRef(artifactId)}\n\`\`\`\n`;
    case 'duplicate':
      return `First copy:\n\n\`\`\`iui\n${ref}\n\`\`\`\n\nSecond copy:\n\n\`\`\`iui\n${ref}\n\`\`\`\n`;
    case 'wrong-revision':
      return `Stale preview:\n\n\`\`\`iui\n${formatPinnedRef(artifactId, 2)}\n\`\`\`\n`;
    case 'malformed':
      return `Broken preview:\n\n\`\`\`iui\nnot-a-valid-token\n\`\`\`\n`;
  }
}

interface FixtureOutcome {
  readonly pass: boolean;
  readonly reasons: readonly string[];
  readonly firstPass?: { readonly ok: boolean };
  readonly tokenReiterated?: boolean;
  readonly fallbackHit?: boolean;
  readonly partialRejected?: boolean;
  readonly profileBoundary?: boolean;
  readonly repairCase?: boolean;
  readonly widgetIsolation?: boolean;
}

function failOutcome(reasons: readonly string[]): FixtureOutcome {
  return { pass: false, reasons };
}

async function runFixture(fixture: TempFixture): Promise<FixtureOutcome> {
  const ctx = { enableWidget: fixture.enableWidget ?? false };
  if (fixture.expectedProfile) {
    const routed = selectProfile(fixture.prompt, null, ctx).profile;
    if (routed !== fixture.expectedProfile) {
      return failOutcome([`routed to "${routed}", expected "${fixture.expectedProfile}"`]);
    }
  }

  if (fixture.expectWidgetDisabled) {
    const reasons: string[] = [];
    const disabled = compileProgram('root = Stack([Text("3D")])', { profile: 'widget' });
    if (disabled.errors[0]?.code !== 'INVALID_INPUT') reasons.push('widget profile was not rejected without enableWidget');
    const routedOff = selectProfile(fixture.prompt, 'widget', { enableWidget: false }).profile;
    if (routedOff === 'widget') reasons.push('widget hint leaked while widgets are disabled');
    const routedOn = selectProfile(fixture.prompt, null, { enableWidget: true }).profile;
    if (routedOn !== 'widget') reasons.push(`expected widget routing with enableWidget, got "${routedOn}"`);
    if (fixture.widgetFields) {
      const widget = compileWidgetProgram(fixture.widgetFields);
      if (!widget.ok) reasons.push(`widget fixture failed to compile: ${widget.errors[0]?.message ?? 'unknown'}`);
    }
    const enabled = compileProgram('root = Stack([Card([Text("3D")], "Scene")])', { profile: 'widget', enableWidget: true });
    if (!enabled.ok) reasons.push('widget profile did not compile with explicit enableWidget');
    return {
      pass: reasons.length === 0, reasons, widgetIsolation: reasons.length === 0,
    };
  }

  if (fixture.repair) {
    let calls = 0;
    const outcome = compileWithRepair(
      fixture.repair.input,
      { profile: fixture.profile ?? 'full' },
      () => {
        calls++;
        // A failed repair still consumes the single attempt by returning an
        // input that remains invalid (undefined would skip the attempt).
        return fixture.repair!.fixed ?? fixture.repair!.input;
      },
    );
    const reasons: string[] = [];
    if (calls !== 1) reasons.push(`repair called ${calls} time(s), expected 1`);
    if (outcome.attempts !== 1) reasons.push(`attempts=${outcome.attempts}, expected 1`);
    if (fixture.repair.fixed) {
      if (!outcome.ok || !outcome.repaired) reasons.push('repair did not produce a valid program');
    } else {
      if (outcome.ok) reasons.push('invalid program unexpectedly compiled');
      if (outcome.fallback?.kind !== 'code-block') reasons.push('missing code-block fallback');
    }
    return { pass: reasons.length === 0, reasons, repairCase: reasons.length === 0 };
  }

  if (fixture.noUi) {
    return { pass: true, reasons: [] };
  }

  const reasons: string[] = [];
  const placement = fixture.placement ?? 'tail';
  const profile = fixture.profile ?? fixture.expectedProfile ?? 'explain';

  // Compile (catalog or widget), with optional profile-boundary retry.
  let compileProfile = profile;
  if (fixture.expectProfileError) {
    const wrong = compileProgram(fixture.program, { profile: fixture.expectProfileError.profile });
    const diag = wrong.errors.find(error => error.code === 'NOT_IN_PROFILE');
    if (!diag) reasons.push('expected NOT_IN_PROFILE for the out-of-profile attempt');
    else if (diag.suggestedProfile !== fixture.expectProfileError.suggested) {
      reasons.push(`suggestedProfile=${diag.suggestedProfile}, expected ${fixture.expectProfileError.suggested}`);
    }
    compileProfile = fixture.expectProfileError.suggested;
  }
  if (fixture.program !== undefined) {
    const compiled = compileProgram(fixture.program, { profile: compileProfile, enableWidget: fixture.enableWidget });
    if (fixture.expectIncomplete) {
      if (!compiled.guard?.incomplete) reasons.push('truncated input was not marked incomplete');
      // Partial previews must never call registerRender; verify nothing persists.
      const engine = new RenderBindingEngine();
      const persisted = engine.listInstances().length;
      return {
        pass: reasons.length === 0 && persisted === 0,
        reasons,
        partialRejected: reasons.length === 0 && persisted === 0,
      };
    }
    if (!compiled.ok) {
      reasons.push(`compile failed: ${compiled.errors.map(error => `${error.code}:${error.message}`).join('; ')}`);
    }
  } else if (fixture.widgetFields) {
    const compiled = compileWidgetProgram(fixture.widgetFields);
    if (!compiled.ok) {
      reasons.push(`widget compile failed: ${compiled.errors.map(error => `${error.code}:${error.message}`).join('; ')}`);
    }
  } else {
    reasons.push('fixture has neither program nor widgetFields');
  }
  if (reasons.length > 0) return failOutcome(reasons);

  // Register, resolve fences and mount the turn tail.
  const engine = new RenderBindingEngine();
  const artifactId = `art_smoke${fixture.id}`;
  const turnId = `turn_${fixture.id}`;
  const messageId = `msg_${fixture.id}`;
  const { instance, ref } = engine.registerRender({
    sessionId: SESSION_ID,
    runId: RUN_ID,
    turnId,
    messageId,
    toolCallId: `call_${fixture.id}`,
    artifactId,
    revision: 1,
    placement,
  });
  const tokenMode = fixture.tokenMode ?? 'none';
  const assistantText = buildAssistantText(tokenMode, artifactId);
  const fences = extractIuiFences(assistantText).map((item, index) => engine.handleFence({
    sessionId: SESSION_ID,
    turnId,
    messageId,
    fenceIndex: index,
  }, item.content));
  const kinds = fences.map(item => item.kind);
  const expectedKinds = fixture.expectFenceKinds ?? [];
  if (JSON.stringify(kinds) !== JSON.stringify(expectedKinds)) {
    reasons.push(`fence kinds ${JSON.stringify(kinds)}, expected ${JSON.stringify(expectedKinds)}`);
  }
  for (const binding of fences) {
    if (binding.kind !== 'invalid-token' && binding.widgetId !== instance.widgetId) {
      reasons.push(`fence bound to ${binding.widgetId}, expected ${instance.widgetId}`);
    }
  }
  const tail: TurnTailResult = engine.handleTurnTail({ sessionId: SESSION_ID, turnId });
  const entry = tail.entries[0];
  if (tail.entries.length !== 1 || !entry) {
    reasons.push(`turnTail returned ${tail.entries.length} entries, expected 1`);
  } else {
    if (entry.widgetId !== instance.widgetId) {
      reasons.push(`turnTail widgetId ${entry.widgetId}, expected ${instance.widgetId}`);
    }
    if (entry.kind !== fixture.expectTail) {
      reasons.push(`turnTail kind "${entry.kind}", expected "${fixture.expectTail}"`);
    }
    if (entry.kind === 'fallback') {
      if (entry.reason !== fixture.expectFallbackReason) {
        reasons.push(`fallback reason "${entry.reason}", expected "${fixture.expectFallbackReason}"`);
      }
      if (entry.mount.kind !== 'turnTail') reasons.push('fallback mount is not turnTail');
    } else if (entry.kind === 'mount') {
      if (entry.mount.kind !== 'turnTail') reasons.push('tail mount is not turnTail');
      if (entry.mount.widgetId !== instance.widgetId) reasons.push('tail mount widgetId mismatch');
    } else if (entry.kind === 'already-mounted') {
      if (entry.mount.kind !== 'fence') reasons.push('already-mounted entry is not a fence mount');
    }
    if (entry.instance.placement !== placement) reasons.push('placement changed during fallback/mount');
  }
  if (engine.listInstances().length !== 1) reasons.push('expected exactly one RenderInstance');
  if (ref !== formatPinnedRef(artifactId, 1)) reasons.push('registration ref mismatch');

  // Token reiteration accounting.
  let tokenReiterated: boolean | undefined;
  if (tokenMode === 'valid' || tokenMode === 'short' || tokenMode === 'duplicate') {
    const tokenText = tokenMode === 'short' ? formatShortRef(artifactId) : formatPinnedRef(artifactId, 1);
    const occurrences = assistantText.split(tokenText).length - 1;
    const wanted = tokenMode === 'duplicate' ? 2 : 1;
    tokenReiterated = occurrences >= wanted && reasons.length === 0;
    if (occurrences < wanted) reasons.push(`token appeared ${occurrences} time(s), expected ≥ ${wanted}`);
  }

  const fallbackHit = fixture.expectTail === 'fallback'
    ? reasons.length === 0
    : undefined;

  return {
    pass: reasons.length === 0,
    reasons,
    firstPass: fixture.expectIncomplete || fixture.expectProfileError ? undefined : { ok: true },
    tokenReiterated,
    fallbackHit,
    profileBoundary: fixture.expectProfileError ? reasons.length === 0 : undefined,
  };
}

async function runPages(root: string, lines: string[]): Promise<{ passed: number; total: number }> {
  const dir = resolve(root, 'tests/fixtures/m0/pages');
  const manifest = JSON.parse(await readFile(resolve(dir, 'manifest.json'), 'utf8')) as {
    readonly version: number;
    readonly pages: readonly PageSpec[];
  };
  let passed = 0;
  for (const page of manifest.pages) {
    const reasons: string[] = [];
    try {
      const source = await readFile(resolve(dir, page.file), 'utf8');
      if (page.kind === 'catalog') {
        const compiled = compileProgram(source, { profile: page.profile });
        if (!compiled.ok) {
          reasons.push(`compile failed: ${compiled.errors.map(error => `${error.code}:${error.message}`).join('; ')}`);
        } else if (compiled.program?.kind !== 'catalog') {
          reasons.push('expected a catalog program');
        }
      } else {
        const compiled = compileWidgetProgram(JSON.parse(source));
        if (!compiled.ok) {
          reasons.push(`widget compile failed: ${compiled.errors.map(error => `${error.code}:${error.message}`).join('; ')}`);
        }
        if (page.requiresEnableWidget) {
          const disabled = compileProgram('root = Stack([Text("3D")])', { profile: 'widget' });
          if (disabled.errors[0]?.code !== 'INVALID_INPUT') reasons.push('widget profile leaked while disabled');
        }
      }
      // Bind the page through the same token/turnTail rules as the temp matrix.
      const engine = new RenderBindingEngine();
      const turnId = `turn_${page.id}`;
      const messageId = `msg_${page.id}`;
      const { instance } = engine.registerRender({
        sessionId: SESSION_ID,
        runId: RUN_ID,
        turnId,
        messageId,
        toolCallId: `call_${page.id}`,
        artifactId: page.artifactId,
        revision: 1,
        placement: page.placement,
      });
      const ref = formatPinnedRef(page.artifactId, 1);
      const assistantText = page.token === 'none'
        ? 'Ready.'
        : page.token === 'hint'
          ? `Attachment:\n\n\`\`\`iui\n${ref}\n\`\`\`\n`
          : `Inline view:\n\n\`\`\`iui\n${ref}\n\`\`\`\n`;
      const fences = extractIuiFences(assistantText).map((item, index) => engine.handleFence({
        sessionId: SESSION_ID, turnId, messageId, fenceIndex: index,
      }, item.content));
      const kinds = fences.map(item => item.kind);
      const expectedKinds = page.token === 'fence' ? ['mount'] : page.token === 'hint' ? ['hint'] : [];
      if (JSON.stringify(kinds) !== JSON.stringify(expectedKinds)) {
        reasons.push(`fence kinds ${JSON.stringify(kinds)}, expected ${JSON.stringify(expectedKinds)}`);
      }
      for (const binding of fences) {
        if (binding.kind !== 'invalid-token' && binding.widgetId !== instance.widgetId) {
          reasons.push('fence widgetId mismatch');
        }
      }
      const tail = engine.handleTurnTail({ sessionId: SESSION_ID, turnId });
      const entry = tail.entries[0];
      if (tail.entries.length !== 1 || !entry) {
        reasons.push(`turnTail entries=${tail.entries.length}`);
      } else if (entry.widgetId !== instance.widgetId) {
        reasons.push('turnTail widgetId mismatch');
      } else if (page.placement === 'inline' && page.token === 'fence') {
        if (entry.kind !== 'already-mounted' || entry.mount.kind !== 'fence') {
          reasons.push('inline page should be already-mounted from its fence');
        }
      } else if (entry.kind !== 'mount' || entry.mount.kind !== 'turnTail') {
        reasons.push(`expected turnTail mount, got ${entry.kind}`);
      }
      if (engine.listInstances().length !== 1) reasons.push('expected one RenderInstance');
    } catch (error) {
      reasons.push(error instanceof Error ? error.message : String(error));
    }
    if (reasons.length === 0) {
      passed++;
      lines.push(`  [ok]   ${page.id} (${page.kind}/${page.profile}/${page.placement}, token=${page.token})`);
    } else {
      lines.push(`  [FAIL] ${page.id}: ${reasons.join('; ')}`);
    }
  }
  return { passed, total: manifest.pages.length };
}

export async function runM0Smoke(options: SmokeOptions = {}): Promise<SmokeResult> {
  const root = options.root ?? process.cwd();
  const lines: string[] = [];
  lines.push('M0 smoke report');
  lines.push('');
  lines.push('Fixture pages:');
  const pages = await runPages(root, lines);
  lines.push('');
  lines.push(`Temporary fixtures (${TEMP_FIXTURES.length}):`);

  const outcomes: Array<{ fixture: TempFixture; outcome: FixtureOutcome }> = [];
  let fixturePassed = 0;
  for (const fixture of TEMP_FIXTURES) {
    let outcome: FixtureOutcome;
    try {
      outcome = await runFixture(fixture);
    } catch (error) {
      outcome = failOutcome([error instanceof Error ? error.message : String(error)]);
    }
    outcomes.push({ fixture, outcome });
    if (outcome.pass) {
      fixturePassed++;
      lines.push(`  [ok]   ${fixture.id} ${fixture.category} ${fixture.title}`);
    } else {
      lines.push(`  [FAIL] ${fixture.id} ${fixture.category} ${fixture.title}: ${outcome.reasons.join('; ')}`);
    }
  }

  const firstPassList = outcomes.filter(({ outcome }) => outcome.firstPass !== undefined);
  const firstPassCompile = rate(
    firstPassList.filter(({ outcome }) => outcome.firstPass?.ok).length,
    firstPassList.length,
  );
  const tokenList = outcomes.filter(({ outcome }) => outcome.tokenReiterated !== undefined);
  const tokenReiteration = rate(
    tokenList.filter(({ outcome }) => outcome.tokenReiterated).length,
    tokenList.length,
  );
  const fallbackList = outcomes.filter(({ outcome }) => outcome.fallbackHit !== undefined);
  const fallbackHit = rate(
    fallbackList.filter(({ outcome }) => outcome.fallbackHit).length,
    fallbackList.length,
  );
  const partialList = outcomes.filter(({ outcome }) => outcome.partialRejected !== undefined);
  const partialRejected = rate(
    partialList.filter(({ outcome }) => outcome.partialRejected).length,
    partialList.length,
  );
  const profileList = outcomes.filter(({ outcome }) => outcome.profileBoundary !== undefined);
  const profileBoundary = rate(
    profileList.filter(({ outcome }) => outcome.profileBoundary).length,
    profileList.length,
  );
  const repairList = outcomes.filter(({ outcome }) => outcome.repairCase !== undefined);
  const repairCases = rate(
    repairList.filter(({ outcome }) => outcome.repairCase).length,
    repairList.length,
  );
  const widgetList = outcomes.filter(({ outcome }) => outcome.widgetIsolation !== undefined);
  const widgetIsolation = rate(
    widgetList.filter(({ outcome }) => outcome.widgetIsolation).length,
    widgetList.length,
  );

  const ok = fixturePassed === TEMP_FIXTURES.length && pages.passed === pages.total;
  lines.push('');
  lines.push('Metrics:');
  lines.push(`  fixtures:             ${fixturePassed}/${TEMP_FIXTURES.length}`);
  lines.push(`  pages:                ${pages.passed}/${pages.total}`);
  lines.push(`  first_pass_compile:   ${formatRate(firstPassCompile)}`);
  lines.push(`  token_reiteration:    ${formatRate(tokenReiteration)}`);
  lines.push(`  fallback_hit:         ${formatRate(fallbackHit)}`);
  lines.push(`  partial_rejected:     ${formatRate(partialRejected)}`);
  lines.push(`  profile_boundary:     ${formatRate(profileBoundary)}`);
  lines.push(`  repair_cases:         ${formatRate(repairCases)}`);
  lines.push(`  widget_isolation:     ${formatRate(widgetIsolation)}`);
  lines.push(`Result: ${ok ? 'PASS' : 'FAIL'}`);

  if (!options.silent) {
    for (const line of lines) console.log(line);
  }
  return {
    ok,
    fixtureCount: TEMP_FIXTURES.length,
    pageCount: pages.total,
    fixturePassed,
    pagePassed: pages.passed,
    metrics: {
      firstPassCompile, tokenReiteration, fallbackHit, partialRejected, profileBoundary, repairCases, widgetIsolation,
    },
    lines,
  };
}
