/**
 * The single component registry: generates the lang-core library schema,
 * DSL signatures, validation tables, prompt docs and fixtures from the
 * component manifests. Pure (no React, DOM, storage, singletons).
 */
import { defineFunction, type Library, type LibraryJSONSchema } from '@openuidev/lang-core';
import { NATIVE_COMPONENTS } from '../components/definitions';
import type { ComponentSpec, JsonSchema, ProfileName } from './registry-types';
import { componentsForProfile, MAX_INJECTED_COMPONENTS } from './profile';
import { compileFullParser, compileParser } from './parser';

export interface RegistryOptions {
  readonly enableWidget?: boolean;
}

/** Child-reference props: rendered as a component ref or inline component call. */
const CHILD_PROPS = new Set(['children']);

function isHiddenProp(key: string, schema: JsonSchema): boolean {
  return schema['x-dsl'] === 'hidden' || CHILD_PROPS.has(key);
}

/** lang-core library restricted to one profile. */
export function libraryFor(profile: ProfileName, opts: RegistryOptions = {}): Library {
  return compileParser({ profile, enableWidget: opts.enableWidget, components: NATIVE_COMPONENTS }).library;
}

/** JSON schema document for one profile. */
export function schemaFor(profile: ProfileName, opts: RegistryOptions = {}): LibraryJSONSchema {
  return compileParser({ profile, enableWidget: opts.enableWidget, components: NATIVE_COMPONENTS }).schema;
}

/** The full catalog library (all 14 native components). */
export function fullLibrary(): Library {
  return compileFullParser(NATIVE_COMPONENTS).library;
}

export function componentByName(name: string): (ComponentSpec & { readonly dsl: { readonly positional: readonly string[] } }) | undefined {
  return (NATIVE_COMPONENTS as readonly (ComponentSpec & { readonly dsl: { readonly positional: readonly string[] } })[])
    .find(spec => spec.name === name);
}

export function allComponents(): readonly ComponentSpec[] {
  return NATIVE_COMPONENTS;
}

/** Format one prop's JSON Schema subset as a compact DSL type. */
export function describeType(schema: JsonSchema): string {
  if (schema.anyOf) return schema.anyOf.map(branch => describeType(branch)).join(' | ');
  switch (schema.type) {
    case 'string':
      // Hidden node-reference slots hold component references (a statement id
      // like `optA`, or an inline component call), not literal strings.
      if (schema['x-dsl'] === 'hidden') return 'ComponentRef';
      return schema.enum ? schema.enum.map(value => JSON.stringify(value)).join(' | ') : 'string';
    case 'number':
    case 'integer':
      return 'number';
    case 'boolean':
      return 'boolean';
    case 'array':
      return `Array<${schema.items ? describeType(schema.items) : 'any'}>`;
    case 'object': {
      const inner = Object.entries(schema.properties ?? {})
        .map(([key, prop]) => `${key}: ${describeType(prop)}${schema.required?.includes(key) ? '' : '?'}`)
        .join(', ');
      return `{ ${inner} }`;
    }
    default:
      return 'any';
  }
}

/** DSL signature for one component, e.g. `Chart(kind, data?, x?, series?, {title?})`. */
export function signatureOf(spec: ComponentSpec & { readonly dsl: { readonly positional: readonly string[] } }): string {
  const props = spec.propsSchema.properties ?? {};
  const required = new Set(spec.propsSchema.required ?? []);
  const positional = spec.dsl.positional.filter(key => key in props);
  const named = Object.keys(props).filter(key => !positional.includes(key) && !isHiddenProp(key, props[key]!));
  const parts = positional.map((key) => {
    if (CHILD_PROPS.has(key)) return 'children*';
    const label = required.has(key) ? `${key}*` : `${key}?`;
    return `${label}: ${describeType(props[key]!)}`;
  });
  if (named.length > 0) {
    const namedPart = named.map(key => `${key}${required.has(key) ? '*' : '?'}: ${describeType(props[key]!)}`).join(', ');
    parts.push(`{ ${namedPart} }?`);
  }
  return `${spec.name}(${parts.join(', ')})`;
}

/** Component reference lines for prompt injection (only current profile's components). */
export function describeComponent(spec: ComponentSpec & { readonly dsl: { readonly positional: readonly string[] } }): string {
  const props = Object.entries(spec.propsSchema.properties ?? {})
    .filter(([key, schema]) => !isHiddenProp(key, schema))
    .map(([key, schema]) => {
      const extra = schema.description ? ` (${schema.description})` : '';
      return `${key}: ${describeType(schema)}${extra}`;
    });
  return `- ${signatureOf(spec)} — ${spec.description} Props: ${props.join('; ')}`;
}

export interface CatalogDoc {
  readonly profile: ProfileName;
  readonly catalogId: string;
  readonly components: readonly ComponentSpec[];
  readonly signatures: readonly string[];
  readonly text: string;
}

/**
 * Profile-specific component documentation (≤8 signatures per turn) and a
 * minimal static example that only uses the profile's components.
 */
export function catalogDoc(profile: ProfileName, opts: RegistryOptions = {}): CatalogDoc {
  const components = componentsForProfile(NATIVE_COMPONENTS, profile, { enableWidget: opts.enableWidget ?? false });
  if (components.length > MAX_INJECTED_COMPONENTS) {
    throw new Error(`profile ${profile} injects ${components.length} components (max ${MAX_INJECTED_COMPONENTS})`);
  }
  const typed = components as unknown as readonly (ComponentSpec & { readonly dsl: { readonly positional: readonly string[] } })[];
  const signatures = typed.map(signatureOf);
  const lines = typed.map(describeComponent);
  const text = [`Catalog: iui-plus/${profile}/v1 (${components.length} components)`, ...lines].join('\n');
  return {
    profile,
    catalogId: `iui-plus/${profile}/v1`,
    components,
    signatures,
    text: text + '\n' + exampleProgram(profile, new Set(components.map(component => component.name))),
  };
}

function exampleProgram(profile: ProfileName, names: ReadonlySet<string>): string {
  if (names.has('Chart')) {
    return 'Example:\nroot = Stack([head, chart])\nhead = Text("Monthly revenue", "title")\nchart = Chart("bar", [{month: "Jan", amount: 12}, {month: "Feb", amount: 18}], "month", ["amount"])';
  }
  if (names.has('Form')) {
    return 'Example:\nroot = Stack([head, form])\nhead = Text("Quick check", "title")\n$answer = ""\nform = Form([{name: "answer", label: "Your answer", type: "text", value: $answer}], "Submit")';
  }
  if (names.has('Table')) {
    return 'Example:\nroot = Stack([head, table])\nhead = Text("Quarterly summary", "title")\ntable = Table(["metric", "value"], [{metric: "Users", value: 1200}, {metric: "Revenue", value: 3400}])';
  }
  return 'Example:\nroot = Stack([head, card])\nhead = Text("Request lifecycle", "title")\ncard = Card([flow], "How it works")\nflow = Timeline([{title: "Route", description: "Match the session"}, {title: "Stream", description: "Emit text and fences"}, {title: "Settle", description: "Render the artifact"}])';
}

/**
 * Functions available to expressions: the lang-core subset this build relies
 * on. Only these names may be called, so the validator can fail closed on any
 * other `@name(...)`.
 */
export const ALLOWED_FUNCTIONS: readonly string[] = [
  'Count', 'First', 'Last', 'Sum', 'Avg', 'Min', 'Max', 'Sort', 'Filter', 'Round', 'Abs', 'Floor', 'Ceil', 'Data', 'Each',
];

export { defineFunction, MAX_INJECTED_COMPONENTS };
export type { ComponentSpec, JsonSchema, ProfileName, LibraryJSONSchema };
