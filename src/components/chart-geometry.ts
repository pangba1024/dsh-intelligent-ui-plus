/**
 * Pure SVG geometry for the native `Chart` component (line/bar/area/pie).
 *
 * Rendered by the client as real SVG elements (never model HTML). Kept free of
 * React/DOM so geometry, scales, ticks and empty/degenerate handling are
 * testable in Node.
 */

export type ChartKind = 'line' | 'bar' | 'area' | 'pie';
export interface ChartGeometryInput {
  readonly kind: ChartKind;
  readonly rows: readonly Record<string, unknown>[];
  readonly x?: string;
  readonly series: readonly string[];
}

export const SERIES_COLORS_LIGHT = [
  '#257de0', '#f47230', '#00b894', '#f2a600',
  '#ee7fac', '#008a17', '#6a4ce2', '#ec4647',
] as const;
/** Dark-surface steps of the same hues (selected, not auto-inverted). */
export const SERIES_COLORS_DARK = [
  '#338ced', '#e76624', '#00a888', '#d28e05',
  '#e24d8b', '#0aac23', '#9887ef', '#eb6263',
] as const;
export const MAX_SERIES = SERIES_COLORS_LIGHT.length;

export interface Point {
  readonly x: number;
  readonly y: number;
  readonly value: number;
  readonly seriesIndex: number;
  readonly pointIndex: number;
  readonly label: string;
  readonly series: string;
}

export interface BarMark {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly value: number;
  readonly seriesIndex: number;
  readonly pointIndex: number;
  readonly label: string;
  readonly series: string;
}

export interface PieSlice {
  readonly index: number;
  readonly label: string;
  readonly value: number;
  readonly fraction: number;
  /** SVG path `d` for the wedge; empty when the wedge is zero. */
  readonly path: string;
  readonly colorIndex: number;
}

export interface ChartGeometry {
  readonly kind: ChartKind;
  readonly width: number;
  readonly height: number;
  readonly padding: { readonly top: number; readonly right: number; readonly bottom: number; readonly left: number };
  /** `null` when there is no numeric data to plot. */
  readonly plot: {
    readonly left: number;
    readonly top: number;
    readonly right: number;
    readonly bottom: number;
    readonly width: number;
    readonly height: number;
  } | null;
  readonly labels: readonly string[];
  readonly series: readonly string[];
  readonly hasData: boolean;
  readonly min: number;
  readonly max: number;
  readonly ticks: readonly { readonly value: number; readonly y: number; readonly label: string }[];
  readonly points: readonly Point[];
  /** Polyline `d` attributes, one per series, in series order. */
  readonly lines: readonly string[];
  /** Area `d` attributes, one per series (line/area charts). */
  readonly areas: readonly string[];
  readonly bars: readonly BarMark[];
  readonly slices: readonly PieSlice[];
  readonly legend: readonly { readonly series: string; readonly colorIndex: number }[];
}

const DEFAULT_WIDTH = 480;
const DEFAULT_HEIGHT = 240;
const PADDING = { top: 16, right: 20, bottom: 32, left: 44 } as const;
const PIE_RADIUS = 96;
const PIE_CENTRE = 120;
const BAR_MAX_WIDTH = 24;

function toNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function niceMax(value: number): number {
  if (value <= 0) return 1;
  const exponent = Math.floor(Math.log10(value));
  const fraction = value / 10 ** exponent;
  let nice: number;
  if (fraction <= 1) nice = 1;
  else if (fraction <= 2) nice = 2;
  else if (fraction <= 5) nice = 5;
  else nice = 10;
  // Add one extra tick of headroom for readability.
  return nice * 10 ** exponent;
}

function formatTick(value: number): string {
  const abs = Math.abs(value);
  if (abs >= 1_000_000) return `${trimNumber(value / 1_000_000)}M`;
  if (abs >= 10_000) return `${trimNumber(value / 1_000)}K`;
  return trimNumber(value);
}

function trimNumber(value: number): string {
  if (Number.isInteger(value)) return String(value);
  return String(Number(value.toFixed(2)));
}

function labelFor(row: Record<string, unknown>, xKey: string | undefined, index: number): string {
  if (xKey) {
    const raw = row[xKey];
    if (raw !== undefined && raw !== null && String(raw).length > 0) return String(raw);
  }
  const first = Object.values(row)[0];
  if (first !== undefined && first !== null && String(first).length > 0) return String(first);
  return String(index + 1);
}

function arcPath(cx: number, cy: number, r: number, innerR: number, start: number, end: number): string {
  const delta = end - start;
  if (delta <= 0) return '';
  if (delta >= Math.PI * 2 - 1e-6) {
    // Full circle as two arcs; inner ring 0 gives a full disc.
    if (innerR <= 0) {
      return `M ${cx - r} ${cy} A ${r} ${r} 0 1 1 ${cx + r} ${cy} A ${r} ${r} 0 1 1 ${cx - r} ${cy} Z`;
    }
    const outerStart = { x: cx + r, y: cy };
    const outerMid = { x: cx - r, y: cy };
    const innerStart = { x: cx - innerR, y: cy };
    const innerMid = { x: cx + innerR, y: cy };
    return `M ${outerStart.x} ${outerStart.y} A ${r} ${r} 0 1 1 ${outerMid.x} ${outerMid.y} A ${r} ${r} 0 1 1 ${outerStart.x} ${outerStart.y} Z `
      + `M ${innerStart.x} ${innerStart.y} A ${innerR} ${innerR} 0 1 0 ${innerMid.x} ${innerMid.y} A ${innerR} ${innerR} 0 1 0 ${innerStart.x} ${innerStart.y} Z`;
  }
  const large = delta > Math.PI ? 1 : 0;
  const sx = cx + r * Math.cos(start);
  const sy = cy + r * Math.sin(start);
  const ex = cx + r * Math.cos(end);
  const ey = cy + r * Math.sin(end);
  if (innerR <= 0) {
    return `M ${cx} ${cy} L ${sx} ${sy} A ${r} ${r} 0 ${large} 1 ${ex} ${ey} Z`;
  }
  const isx = cx + innerR * Math.cos(end);
  const isy = cy + innerR * Math.sin(end);
  const iex = cx + innerR * Math.cos(start);
  const iey = cy + innerR * Math.sin(start);
  return `M ${sx} ${sy} A ${r} ${r} 0 ${large} 1 ${ex} ${ey} L ${isx} ${isy} A ${innerR} ${innerR} 0 ${large} 0 ${iex} ${iey} Z`;
}

/** Compute geometry for a Chart ViewNode's resolved props. */
export function computeChartGeometry(input: ChartGeometryInput): ChartGeometry {
  const rows = input.rows.filter(row => row !== null && typeof row === 'object');
  const series = input.series.slice(0, MAX_SERIES);
  const labels = rows.map((row, index) => labelFor(row, input.x, index));
  const base = {
    kind: input.kind,
    width: DEFAULT_WIDTH,
    height: DEFAULT_HEIGHT,
    padding: PADDING,
    labels,
    series,
    legend: series.map((name, index) => ({ series: name, colorIndex: index % SERIES_COLORS_LIGHT.length })),
  };

  if (input.kind === 'pie') {
    const sliceSeries = series[0] ?? Object.keys(rows[0] ?? {}).find(key => key !== input.x)
      ?? Object.keys(rows[0] ?? {})[0];
    const values = rows.map(row => (sliceSeries ? toNumber(row[sliceSeries]) ?? 0 : 0));
    const total = values.reduce((sum, n) => sum + Math.max(0, n), 0);
    let angle = -Math.PI / 2;
    const slices: PieSlice[] = [];
    if (total > 0) {
      rows.forEach((_row, index) => {
        const value = Math.max(0, values[index] ?? 0);
        const fraction = value / total;
        const delta = fraction * Math.PI * 2;
        const cur = slices.length;
        if (value > 0) {
          slices.push({
            index,
            label: labels[index] ?? String(index + 1),
            value,
            fraction,
            path: arcPath(PIE_CENTRE, PIE_CENTRE, PIE_RADIUS, 0, angle, angle + Math.max(delta - 0.004, 1e-4)),
            colorIndex: cur % SERIES_COLORS_LIGHT.length,
          });
        }
        angle += delta;
      });
    }
    return {
      ...base,
      plot: total > 0 ? { left: 0, top: 0, right: DEFAULT_WIDTH, bottom: DEFAULT_HEIGHT, width: DEFAULT_WIDTH, height: DEFAULT_HEIGHT } : null,
      hasData: total > 0,
      min: 0,
      max: total,
      ticks: [],
      points: [],
      lines: [],
      areas: [],
      bars: [],
      slices,
    };
  }

  const numeric: { value: number | null; raw: unknown }[][] = series.map(name =>
    rows.map(row => ({ value: toNumber(row[name]), raw: row[name] })));
  let min = 0;
  let max = 0;
  for (const values of numeric) {
    for (const { value } of values) {
      if (value === null) continue;
      if (value < min) min = value;
      if (value > max) max = value;
    }
  }
  const hasAny = numeric.some(values => values.some(v => v.value !== null));
  if (!hasAny || rows.length === 0 || series.length === 0) {
    return {
      ...base, plot: null, hasData: false, min: 0, max: 0,
      ticks: [], points: [], lines: [], areas: [], bars: [], slices: [],
    };
  }
  // Use a zero baseline for non-negative data; nice top bound.
  const start = min < 0 ? min : 0;
  const top = max > 0 ? niceMax(max) : 0;
  const range = top - start || 1;
  const plot = {
    left: PADDING.left,
    top: PADDING.top,
    right: DEFAULT_WIDTH - PADDING.right,
    bottom: DEFAULT_HEIGHT - PADDING.bottom,
    width: DEFAULT_WIDTH - PADDING.left - PADDING.right,
    height: DEFAULT_HEIGHT - PADDING.top - PADDING.bottom,
  };
  const yOf = (value: number) => plot.bottom - ((value - start) / range) * plot.height;

  const tickCount = 4;
  const ticks: { value: number; y: number; label: string }[] = [];
  for (let index = 0; index <= tickCount; index += 1) {
    const value = start + (range * index) / tickCount;
    ticks.push({ value, y: yOf(value), label: formatTick(value) });
  }

  const points: Point[] = [];
  const lines: string[] = [];
  const areas: string[] = [];
  const bars: BarMark[] = [];
  const band = plot.width / Math.max(rows.length, 1);
  const xOf = (index: number) => plot.left + band * (index + 0.5);

  if (input.kind === 'bar') {
    const groupWidth = Math.min(band * 0.72, BAR_MAX_WIDTH * series.length + 2 * (series.length - 1));
    const barWidth = Math.max(2, Math.min(BAR_MAX_WIDTH, (groupWidth - 2 * (series.length - 1)) / series.length));
    const totalWidth = barWidth * series.length + 2 * (series.length - 1);
    series.forEach((name, seriesIndex) => {
      rows.forEach((_row, pointIndex) => {
        const value = numeric[seriesIndex]![pointIndex]!.value;
        if (value === null) return;
        const x = xOf(pointIndex) - totalWidth / 2 + seriesIndex * (barWidth + 2);
        const y = yOf(Math.max(value, 0));
        const baseY = yOf(0);
        const height = Math.abs(baseY - yOf(value));
        bars.push({
          x,
          y: Math.min(y, baseY),
          width: barWidth,
          height,
          value,
          seriesIndex,
          pointIndex,
          label: labels[pointIndex] ?? String(pointIndex + 1),
          series: name,
        });
        points.push({
          x: x + barWidth / 2,
          y: yOf(value),
          value,
          seriesIndex,
          pointIndex,
          label: labels[pointIndex] ?? String(pointIndex + 1),
          series: name,
        });
      });
    });
  } else {
    series.forEach((name, seriesIndex) => {
      const seriesPoints: Point[] = [];
      rows.forEach((_row, pointIndex) => {
        const value = numeric[seriesIndex]![pointIndex]!.value;
        if (value === null) return;
        const point: Point = {
          x: xOf(pointIndex),
          y: yOf(value),
          value,
          seriesIndex,
          pointIndex,
          label: labels[pointIndex] ?? String(pointIndex + 1),
          series: name,
        };
        seriesPoints.push(point);
        points.push(point);
      });
      if (seriesPoints.length === 0) return;
      lines.push(seriesPoints.map((p, index) => `${index === 0 ? 'M' : 'L'} ${round(p.x)} ${round(p.y)}`).join(' '));
      if (input.kind === 'area') {
        const baseline = yOf(Math.max(start, 0));
        const first = seriesPoints[0]!;
        const last = seriesPoints[seriesPoints.length - 1]!;
        areas.push(`M ${round(first.x)} ${round(baseline)} `
          + seriesPoints.map(p => `L ${round(p.x)} ${round(p.y)}`).join(' ')
          + ` L ${round(last.x)} ${round(baseline)} Z`);
      }
    });
  }

  return {
    ...base,
    plot,
    hasData: true,
    min: start,
    max: top,
    ticks,
    points,
    lines,
    areas,
    bars,
    slices: [],
  };
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

/** Type guard/helper for tests: validate chart geometry input shape error message. */
export function chartGeometryOrError(input: ChartGeometryInput): { ok: true; geometry: ChartGeometry } | { ok: false; error: string } {
  if (!['line', 'bar', 'area', 'pie'].includes(input.kind)) return { ok: false, error: `unsupported chart kind: ${String(input.kind)}` };
  if (!Array.isArray(input.rows)) return { ok: false, error: 'chart data must be an array of rows' };
  if (!Array.isArray(input.series) || input.series.length === 0) return { ok: false, error: 'chart needs at least one series' };
  return { ok: true, geometry: computeChartGeometry(input) };
}
