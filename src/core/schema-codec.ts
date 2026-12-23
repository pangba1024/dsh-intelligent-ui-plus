/**
 * Runtime loader for the zod-4 schema codec that lang-core consumes.
 *
 * lang-core is built on zod 4 (its peer dependency). IUI+ declares component
 * props as a JSON Schema subset and translates them into zod-shaped schemas
 * for lang-core's library/parser, so zod is resolved dynamically without a
 * static bundler import and without appearing in this package's manifest.
 * The schemas are only read for structure by lang-core (`.type`, `.shape`,
 * `.optional()`); they are never used for runtime `.parse()` validation — the
 * Validator in `validator.ts` owns that.
 */

export interface SchemaVerb {
  optional(): SchemaVerb;
  nullable(): SchemaVerb;
  default(value: unknown): SchemaVerb;
  readonly [key: string]: unknown;
}

export interface ZodCodec {
  object(shape: Record<string, unknown>): SchemaVerb;
  string(): SchemaVerb;
  number(): SchemaVerb;
  int(): SchemaVerb;
  boolean(): SchemaVerb;
  literal(value: unknown): SchemaVerb;
  enum(values: readonly [string, ...string[]]): SchemaVerb;
  array(item: unknown): SchemaVerb;
  union(options: readonly unknown[]): SchemaVerb;
  unknown(): SchemaVerb;
}

let cached: ZodCodec | undefined;

export function zodCodec(): ZodCodec {
  if (cached) return cached;
  // Assembled at runtime so bundlers do not resolve it statically; IUI+ ships
  // with the DSH composition where zod-4 is already loaded or resolvable.
  const specifier = ['z', 'od'].join('');
  const mod = load(`${specifier}`) as { z?: ZodCodec } & Partial<ZodCodec> | undefined;
  const codec = mod?.z ?? (mod as ZodCodec | undefined);
  if (!codec || typeof codec.object !== 'function') {
    throw new Error('IUI+: zod 4 codec is unavailable (required by @openuidev/lang-core)');
  }
  cached = codec;
  return codec;
}

/** Node-only resolution of a transitive module by name (no static bundler import). */
function load(specifier: string): unknown {
  const proc = (globalThis as {
    process?: { getBuiltinModule?: (id: string) => { createRequire?: (url: string) => (id: string) => unknown } | undefined };
  }).process;
  const requireFn = proc?.getBuiltinModule?.('module')?.createRequire?.(import.meta.url);
  if (requireFn) return requireFn(specifier);
  throw new Error('IUI+: dynamic module loading is unavailable in this runtime');
}
