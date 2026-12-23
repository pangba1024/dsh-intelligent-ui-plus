/** Model- and client-readable error codes (appendix-protocol §D). */
export const ERROR_CODES = [
  'INVALID_INPUT',
  'PROGRAM_INVALID',
  'STORAGE_ERROR',
  'METHOD_NOT_ALLOWED',
  'PARSE_ERROR',
  'UNKNOWN_COMPONENT',
  'UNKNOWN_FUNCTION',
  'UNKNOWN_PROP',
  'TYPE_MISMATCH',
  'MISSING_PROP',
  'DANGLING_REF',
  'DUPLICATE_ID',
  'CYCLE',
  'UNREACHABLE_STATEMENT',
  'EXPR_UNSAFE',
  'SHAPE_MISMATCH',
  'LIMIT_EXCEEDED',
  'URL_NOT_ALLOWED',
  'VERSION_MISMATCH',
  'BASE_STALE',
  'TARGET_MISMATCH',
  'REVISION_CONFLICT',
  'TARGET_STALE',
  'STATE_CONFLICT',
  'STATE_MIGRATION_INVALID',
  'NOT_IN_PROFILE',
  'ARTIFACT_NOT_FOUND',
  'REQUEST_CONFLICT',
  'ACTION_UNKNOWN',
  'DENIED',
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

export interface Diagnostic {
  readonly code: ErrorCode;
  readonly path?: string;
  readonly message: string;
  readonly expected?: string;
  readonly got?: string;
  readonly fix?: string;
  readonly statementId?: string;
  readonly component?: string;
  /** Extra data for NOT_IN_PROFILE etc. */
  readonly available?: readonly string[];
  readonly suggestedProfile?: string;
}

export interface ValidationResult {
  readonly ok: boolean;
  readonly errors: readonly Diagnostic[];
  readonly warnings: readonly Diagnostic[];
  readonly fixes: readonly string[];
  readonly normalized?: boolean;
  readonly digest?: string;
}
