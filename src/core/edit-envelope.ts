/**
 * `<iui-edit>` envelope: types, validation and formatting for the user-message
 * request the client editor inserts before a model content edit (design
 * §11.4). Pure and browser-safe (no Node-only imports) so the client bundle
 * can share the exact rules the Host uses.
 */
import type { ErrorCode } from '../shared/errors';

const MAX_INSTRUCTION_CHARS = 2000;
const MAX_GLOBAL_INSTRUCTION_CHARS = 4000;
/** Envelope targets are capped at 3 blocks per request. */
const MAX_BLOCK_TARGETS = 3;
const ID_PATTERN = /^[A-Za-z0-9_.:-]{1,80}$/;

export interface EditEnvelopeTarget {
  readonly nodeId: string;
  readonly type?: string;
  readonly digest?: string;
}

/** `<iui-edit>` envelope inserted (as structured user context) before a model edit request. */
export interface EditEnvelope {
  readonly schemaVersion: 1;
  readonly requestId: string;
  readonly artifactId: string;
  readonly baseRevision: number;
  readonly title?: string;
  readonly targets: readonly EditEnvelopeTarget[];
  readonly instruction: string;
  readonly globalInstruction: string | null;
  readonly strict: boolean;
}

export interface EditEnvelopeError {
  readonly code: ErrorCode;
  readonly message: string;
  readonly path?: string;
}

export type EditEnvelopeResult = { readonly ok: true; readonly envelope: EditEnvelope } | { readonly ok: false; readonly error: EditEnvelopeError };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Validate a raw edit envelope (from the client editor or a model round trip). */
export function validateEditEnvelope(raw: unknown): EditEnvelopeResult {
  if (!isRecord(raw)) return { ok: false, error: { code: 'INVALID_INPUT', message: 'edit envelope must be an object' } };
  if (raw.schemaVersion !== undefined && raw.schemaVersion !== 1) return { ok: false, error: { code: 'INVALID_INPUT', message: 'schemaVersion must be 1', path: 'schemaVersion' } };
  if (typeof raw.requestId !== 'string' || !ID_PATTERN.test(raw.requestId)) {
    return { ok: false, error: { code: 'INVALID_INPUT', message: 'requestId is missing or invalid', path: 'requestId' } };
  }
  if (typeof raw.artifactId !== 'string' || !/^art_[0-9A-Za-z_-]{1,76}$/.test(raw.artifactId)) {
    return { ok: false, error: { code: 'INVALID_INPUT', message: 'artifactId is required', path: 'artifactId' } };
  }
  if (typeof raw.baseRevision !== 'number' || !Number.isInteger(raw.baseRevision) || raw.baseRevision < 1) {
    return { ok: false, error: { code: 'INVALID_INPUT', message: 'baseRevision must be a positive integer', path: 'baseRevision' } };
  }
  if (!Array.isArray(raw.targets) || raw.targets.length === 0) {
    return { ok: false, error: { code: 'INVALID_INPUT', message: 'targets must be a non-empty array', path: 'targets' } };
  }
  if (raw.targets.length > MAX_BLOCK_TARGETS) {
    return { ok: false, error: { code: 'LIMIT_EXCEEDED', message: `at most ${MAX_BLOCK_TARGETS} targets`, path: 'targets' } };
  }
  const targets: EditEnvelopeTarget[] = [];
  const seen = new Set<string>();
  for (const [index, item] of raw.targets.entries()) {
    if (!isRecord(item) || typeof item.nodeId !== 'string' || item.nodeId.length === 0) {
      return { ok: false, error: { code: 'INVALID_INPUT', message: 'target.nodeId is required', path: `targets[${index}]` } };
    }
    if (seen.has(item.nodeId)) {
      return { ok: false, error: { code: 'DUPLICATE_ID', message: `duplicate target ${item.nodeId}`, path: `targets[${index}]` } };
    }
    seen.add(item.nodeId);
    targets.push({
      nodeId: item.nodeId,
      ...(typeof item.type === 'string' ? { type: item.type } : {}),
      ...(typeof item.digest === 'string' ? { digest: item.digest } : {}),
    });
  }
  const instruction = typeof raw.instruction === 'string' ? raw.instruction.trim() : '';
  if (instruction.length === 0) return { ok: false, error: { code: 'INVALID_INPUT', message: 'instruction is required', path: 'instruction' } };
  if (instruction.length > MAX_INSTRUCTION_CHARS) {
    return { ok: false, error: { code: 'LIMIT_EXCEEDED', message: `instruction exceeds ${MAX_INSTRUCTION_CHARS} characters`, path: 'instruction' } };
  }
  let globalInstruction: string | null = null;
  if (raw.globalInstruction !== undefined && raw.globalInstruction !== null) {
    if (typeof raw.globalInstruction !== 'string') {
      return { ok: false, error: { code: 'INVALID_INPUT', message: 'globalInstruction must be a string or null', path: 'globalInstruction' } };
    }
    const trimmed = raw.globalInstruction.trim();
    if (trimmed.length > MAX_GLOBAL_INSTRUCTION_CHARS) {
      return { ok: false, error: { code: 'LIMIT_EXCEEDED', message: `globalInstruction exceeds ${MAX_GLOBAL_INSTRUCTION_CHARS} characters`, path: 'globalInstruction' } };
    }
    globalInstruction = trimmed.length > 0 ? trimmed : null;
  }
  const title = typeof raw.title === 'string' && raw.title.trim().length > 0 ? raw.title.trim().slice(0, 120) : undefined;
  return {
    ok: true,
    envelope: {
      schemaVersion: 1,
      requestId: raw.requestId,
      artifactId: raw.artifactId,
      baseRevision: raw.baseRevision,
      ...(title ? { title } : {}),
      targets,
      instruction,
      globalInstruction,
      strict: raw.strict !== false,
    },
  };
}

/**
 * Serialize an envelope into the user-visible prompt text. The envelope is
 * delimited like the design's `<iui-edit>` block so the model sees the edit
 * request; the Host never rewrites the user's own words.
 */
export function formatEditEnvelope(envelope: EditEnvelope): string {
  const body = JSON.stringify(envelope, null, 2);
  return `<iui-edit>\n${body}\n</iui-edit>`;
}
