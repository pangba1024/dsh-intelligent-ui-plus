/**
 * Metric math for the M1 Preview evaluation harness: Wilson 95% intervals,
 * key gate thresholds (roadmap §4.2) and p50/p95 latency percentiles.
 */

export const M1_GATE_THRESHOLDS = Object.freeze({
  firstPassParamValidMin: 0.9,
  routingPairMin: 0.9,
  artifactVisibleMin: 0.95,
});

/** M2 stable-gate thresholds (roadmap §4.2/§M2): 60 cases, first-pass >= 95%, visibility >= 98%. */
export const M2_GATE_THRESHOLDS = Object.freeze({
  firstPassParamValidMin: 0.95,
  routingPairMin: 0.9,
  artifactVisibleMin: 0.98,
});

export const WILSON_Z_95 = 1.96;

export interface WilsonMetric {
  readonly successes: number;
  readonly total: number;
  readonly rate: number;
  readonly ci95: { readonly low: number; readonly high: number };
  readonly halfWidthPp: number;
}

export interface GateCheck {
  readonly threshold: number;
  readonly pass: boolean;
}

export interface M1Metrics {
  readonly firstPassParamValid: WilsonMetric & { readonly gate: GateCheck };
  readonly routingPair: WilsonMetric & { readonly gate: GateCheck };
  readonly artifactVisible: WilsonMetric & { readonly gate: GateCheck };
  readonly tokenCorrect: WilsonMetric;
  readonly routeAccuracy: WilsonMetric;
}

export interface M1Gates {
  readonly firstPassParamValid: boolean;
  readonly routingPair: boolean;
  readonly artifactVisible: boolean;
  readonly ok: boolean;
}

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

/** Wilson score interval for a binomial proportion (95%, z = 1.96). */
export function wilsonInterval(successes: number, total: number, z = WILSON_Z_95): WilsonMetric {
  const n = Math.max(0, Math.floor(total));
  const k = Math.min(n, Math.max(0, Math.floor(successes)));
  if (n === 0) {
    return { successes: k, total: n, rate: 0, ci95: { low: 0, high: 1 }, halfWidthPp: 50 };
  }
  const p = k / n;
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const center = (p + z2 / (2 * n)) / denom;
  const margin = (z / denom) * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n));
  const low = clamp01(center - margin);
  const high = clamp01(center + margin);
  return {
    successes: k,
    total: n,
    rate: p,
    ci95: { low, high },
    halfWidthPp: ((high - low) / 2) * 100,
  };
}

export function withGate(metric: WilsonMetric, threshold: number): WilsonMetric & { readonly gate: GateCheck } {
  return { ...metric, gate: { threshold, pass: metric.total > 0 && metric.rate >= threshold } };
}

export function computeGates(metrics: Pick<M1Metrics, 'firstPassParamValid' | 'routingPair' | 'artifactVisible'>): M1Gates {
  const firstPassParamValid = metrics.firstPassParamValid.gate.pass;
  const routingPair = metrics.routingPair.gate.pass;
  const artifactVisible = metrics.artifactVisible.gate.pass;
  return { firstPassParamValid, routingPair, artifactVisible, ok: firstPassParamValid && routingPair && artifactVisible };
}

/** Nearest-rank percentile over a non-empty list (0 for an empty list). */
export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].filter(v => Number.isFinite(v)).sort((a, b) => a - b);
  if (sorted.length === 0) return 0;
  const rank = Math.ceil(clamp01(p) * sorted.length);
  const index = Math.min(sorted.length - 1, Math.max(0, rank - 1));
  return Math.round(sorted[index]! * 100) / 100;
}

export function latencySummary(values: readonly number[]): { readonly p50: number; readonly p95: number; readonly max: number; readonly count: number } {
  const finite = values.filter(v => Number.isFinite(v));
  return {
    p50: percentile(finite, 0.5),
    p95: percentile(finite, 0.95),
    max: finite.length === 0 ? 0 : Math.round(Math.max(...finite) * 100) / 100,
    count: finite.length,
  };
}
