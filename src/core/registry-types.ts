/**
 * Component registry types (single source of truth for the 14 native components).
 *
 * Pure data: no React, DOM, storage or singletons. The registry generates
 * lang-core schemas, DSL signatures, validation, Skill docs and fixtures.
 */

/** JSON Schema subset accepted for component props (no $ref, no custom validators). */
export interface JsonSchema {
  type?: 'object' | 'array' | 'string' | 'number' | 'integer' | 'boolean' | 'null' | JsonSchemaType[];
  description?: string;
  /** Optional semantic hint, e.g. `date` for date-only fields (loose `YYYY/MM/DD` normalization). */
  format?: string;
  enum?: readonly unknown[];
  const?: unknown;
  default?: unknown;
  properties?: Record<string, JsonSchema>;
  required?: readonly string[];
  additionalProperties?: boolean | JsonSchema;
  items?: JsonSchema;
  minItems?: number;
  maxItems?: number;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  /** Any of the listed schemas (used sparsely, e.g. string | number). */
  anyOf?: readonly JsonSchema[];
  /** Custom annotations understood by the validator/DSL generator. */
  'x-dsl'?: 'action' | 'hidden';
}

export type JsonSchemaType = 'object' | 'array' | 'string' | 'number' | 'integer' | 'boolean' | 'null';

export type ProfileName = 'explain' | 'data' | 'form' | 'code' | 'widget' | 'full';

export interface ComponentA11y {
  readonly role?: string;
  readonly labelFrom?: string;
}

/** One native component manifest. */
export interface ComponentSpec {
  readonly name: string;
  readonly version: string;
  readonly description: string;
  /** Props schema; property order is the DSL positional order. */
  readonly propsSchema: JsonSchema & { type: 'object' };
  /** Whether the component renders children (other components / element refs). */
  readonly children: boolean;
  /** Component names allowed as children (when children is true). */
  readonly childrenOf?: readonly string[];
  readonly profiles: readonly ProfileName[];
  readonly tags: readonly string[];
  readonly a11y: ComponentA11y;
  readonly tokens: readonly string[];
  /**
   * Semantic rules checked after schema validation.
   * - `mutuallyExclusive`: exactly one of the listed prop groups is present.
   * - `atLeastOne`: at least one group is present.
   * - `requiresOneOf`: when `when` is present, one of groups must be present.
   */
  readonly rules?: readonly ComponentRule[];
}

export type ComponentRule =
  | { readonly kind: 'exactlyOne'; readonly props: readonly string[]; readonly message: string }
  | { readonly kind: 'atLeastOne'; readonly props: readonly string[]; readonly message: string }
  | { readonly kind: 'requires'; readonly when: string; readonly props: readonly string[]; readonly message: string };
