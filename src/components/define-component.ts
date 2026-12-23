/**
 * Component author-facing helper plus the JSON Schema subset description.
 *
 * `defineComponent` validates the manifest shape (non-empty props, must
 * declare a11y/tokens/profiles) and freezes it so the registry is immutable.
 */
import type { ComponentRule, ComponentSpec, JsonSchema, ProfileName } from '../core/registry-types';

export interface DslSpec {
  /** Props mapped to DSL positional arguments, in order. The rest are `{named}`. */
  readonly positional: readonly string[];
}

export type ComponentDefinition = Omit<ComponentSpec, 'profiles' | 'tags' | 'tokens' | 'a11y' | 'version' | 'description'> & {
  readonly version?: string;
  readonly description: string;
  readonly dsl: DslSpec;
  readonly profiles: readonly ProfileName[];
  readonly tags: readonly string[];
  readonly tokens: readonly string[];
  readonly a11y: ComponentSpec['a11y'];
  readonly rules?: readonly ComponentRule[];
};

const VALID_PROFILES: readonly ProfileName[] = ['explain', 'data', 'form', 'code', 'widget', 'full'];

/**
 * Declare a component manifest. Returned object is deeply frozen and is the
 * only catalog record for the component.
 */
export function defineComponent(def: ComponentDefinition): ComponentSpec & { readonly dsl: DslSpec } {
  if (!/^[A-Z][A-Za-z0-9]{0,63}$/.test(def.name)) {
    throw new Error(`defineComponent: invalid component name "${def.name}"`);
  }
  if (!def.description?.trim()) throw new Error(`defineComponent(${def.name}): description is required`);
  if (def.propsSchema.type !== 'object' || !def.propsSchema.properties) {
    throw new Error(`defineComponent(${def.name}): propsSchema must be an object with properties`);
  }
  if (!def.a11y || typeof def.a11y !== 'object') throw new Error(`defineComponent(${def.name}): a11y is required`);
  if (!Array.isArray(def.tokens) || def.tokens.length === 0) {
    throw new Error(`defineComponent(${def.name}): tokens is required`);
  }
  if (!Array.isArray(def.profiles) || def.profiles.length === 0) {
    throw new Error(`defineComponent(${def.name}): profiles is required`);
  }
  for (const profile of def.profiles) {
    if (!VALID_PROFILES.includes(profile)) {
      throw new Error(`defineComponent(${def.name}): unknown profile "${String(profile)}"`);
    }
  }
  for (const key of Object.keys(def.propsSchema.properties)) {
    if (key.startsWith('__') || key === 'prototype' || key === 'constructor') {
      throw new Error(`defineComponent(${def.name}): reserved prop name "${key}"`);
    }
  }
  const spec: ComponentSpec & { dsl: DslSpec } = {
    ...def,
    version: def.version ?? '1.0.0',
  };
  return deepFreeze(spec);
}

export function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    Object.freeze(value);
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
  }
  return value;
}

/** Resolve a property's schema from a component manifest. */
export function propSchema(spec: ComponentSpec, prop: string): JsonSchema | undefined {
  return spec.propsSchema.properties?.[prop];
}

/** Whether a prop is a child-reference prop (`x-dsl: hidden`). */
export function isHiddenProp(schema: JsonSchema | undefined): boolean {
  return schema?.['x-dsl'] === 'hidden';
}
