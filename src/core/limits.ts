/** Program and data limits from the design record (04 §limits / appendix O.3). */
export const LIMITS = Object.freeze({
  /** Executable catalog nodes per program (the root counts). */
  maxNodes: 300,
  /** Node nesting depth; the root is depth 0. */
  maxDepth: 24,
  /** Longest text-like value (Text.text, Markdown.content, Code.code, ...). */
  maxText: 20000,
  /** Table / Chart rows or points. */
  maxRows: 500,
  /** Table columns. */
  maxColumns: 24,
  /** Chart series. */
  maxSeries: 12,
  /** Normalized program size in bytes (canonical JSON). */
  maxProgramBytes: 3072 * 1024,
  /** Catalog program source size in bytes (DSL or JSON). */
  maxProgramSourceBytes: 200 * 1024,
  /** Widget HTML/CSS/JS budget. */
  maxWidgetBytes: 400 * 1024,
  /** StateBucket JSON size. */
  maxStateBytes: 64 * 1024,
  /** StateBucket value nesting depth. */
  maxStateDepth: 8,
  /** StateBucket array length. */
  maxStateArray: 1000,
  /** Repair attempts the Host may make for one render request. */
  maxRepairAttempts: 1,
  /** Artifacts placed per turn (primary + inline). */
  maxArtifactsPerTurn: 4,
  maxInlineArtifactsPerTurn: 3,
  /** Composed expression length in characters. */
  maxExprLength: 2000,
  /** dataRef rows / bytes. */
  maxDataRefRows: 500,
  maxDataRefBytes: 256 * 1024,
} as const);
