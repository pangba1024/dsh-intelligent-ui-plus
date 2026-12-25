/**
 * The 14 native component manifests — the single source of truth.
 *
 * Everything else (lang-core schema, DSL signatures, validation, prompt docs,
 * fixtures) is generated from these entries. Props that reference children use
 * the annotation `x-child: true` (children may be given as component refs or
 * inline component calls).
 */
import type { ComponentSpec, JsonSchema } from '../core/registry-types';
import { defineComponent } from './define-component';

const str = (extra: JsonSchema = {}): JsonSchema => ({ type: 'string', ...extra });
const num = (extra: JsonSchema = {}): JsonSchema => ({ type: 'number', ...extra });
const bool = (extra: JsonSchema = {}): JsonSchema => ({ type: 'boolean', ...extra });
/** A reference to another component statement (or inline component). */
const nodeRef = (): JsonSchema => ({ type: 'string', description: 'Component reference id', 'x-dsl': 'hidden' });
const enumOf = (values: readonly string[], extra: JsonSchema = {}): JsonSchema => ({ type: 'string', enum: values, ...extra });

const STACK_ALIGN = ['stretch', 'start', 'center', 'end'] as const;

export const Stack = defineComponent({
  name: 'Stack',
  version: '1.0.0',
  description: 'Vertical layout container.',
  children: true,
  propsSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      children: { type: 'array', items: nodeRef(), maxItems: 300, description: 'Child components', 'x-dsl': 'hidden' },
      direction: enumOf(['vertical', 'horizontal'], { default: 'vertical' }),
      gap: enumOf(['none', 'sm', 'md', 'lg'], { default: 'md' }),
      align: enumOf(STACK_ALIGN, { default: 'stretch' }),
    },
    required: ['children'],
  },
  dsl: { positional: ['children', 'direction', 'align'] },
  profiles: ['explain', 'data', 'form', 'code', 'widget', 'full'],
  tags: ['layout'],
  a11y: { role: 'group' },
  tokens: ['surface', 'ink'],
});

export const Grid = defineComponent({
  name: 'Grid',
  version: '1.0.0',
  description: 'Responsive grid of equal-width cells.',
  children: true,
  propsSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      children: { type: 'array', items: nodeRef(), maxItems: 300, 'x-dsl': 'hidden' },
      columns: { type: 'integer', minimum: 1, maximum: 6, default: 2 },
      gap: enumOf(['none', 'sm', 'md', 'lg'], { default: 'md' }),
    },
    required: ['children'],
  },
  dsl: { positional: ['children', 'columns'] },
  profiles: ['data', 'full'],
  tags: ['layout'],
  a11y: { role: 'group' },
  tokens: ['surface', 'border'],
});

export const Card = defineComponent({
  name: 'Card',
  version: '1.0.0',
  description: 'Bounded surface that groups related content.',
  children: true,
  propsSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      children: { type: 'array', items: nodeRef(), maxItems: 300, 'x-dsl': 'hidden' },
      title: str({ maxLength: 200 }),
      tone: enumOf(['default', 'accent', 'success', 'warning', 'danger'], { default: 'default' }),
    },
    required: ['children'],
  },
  dsl: { positional: ['children', 'title'] },
  profiles: ['explain', 'data', 'form', 'code', 'widget', 'full'],
  tags: ['layout', 'surface'],
  a11y: { role: 'region', labelFrom: 'title' },
  tokens: ['surface', 'border', 'ink', 'muted'],
});

export const Text = defineComponent({
  name: 'Text',
  version: '1.0.0',
  description: 'Short plain text with a typographic variant.',
  children: false,
  propsSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      text: str({ maxLength: 20000 }),
      variant: enumOf(['body', 'title', 'subtitle', 'caption', 'label', 'code', 'muted'], { default: 'body' }),
      weight: enumOf(['normal', 'medium', 'semibold', 'bold'], { default: 'normal' }),
      tone: enumOf(['default', 'muted', 'accent', 'success', 'warning', 'danger'], { default: 'default' }),
    },
    required: ['text'],
  },
  dsl: { positional: ['text', 'variant'] },
  profiles: ['explain', 'data', 'form', 'code', 'widget', 'full'],
  tags: ['text'],
  a11y: { role: 'text' },
  tokens: ['ink', 'muted', 'accent'],
});

export const Markdown = defineComponent({
  name: 'Markdown',
  version: '1.0.0',
  description: 'Rich prose with headings, lists, links and code.',
  children: false,
  propsSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      content: str({ maxLength: 20000 }),
      tone: enumOf(['default', 'muted'], { default: 'default' }),
    },
    required: ['content'],
  },
  dsl: { positional: ['content'] },
  profiles: ['explain', 'code', 'full'],
  tags: ['text'],
  a11y: { role: 'article' },
  tokens: ['ink', 'muted', 'accent', 'border', 'code-bg'],
});

export const Code = defineComponent({
  name: 'Code',
  version: '1.0.0',
  description: 'Monospace code with optional language label and line numbers.',
  children: false,
  propsSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      code: str({ maxLength: 20000 }),
      language: str({ maxLength: 40 }),
      title: str({ maxLength: 200 }),
      lineNumbers: bool({ default: false }),
    },
    required: ['code'],
  },
  dsl: { positional: ['code', 'language'] },
  profiles: ['explain', 'code', 'full'],
  tags: ['code'],
  a11y: { role: 'code', labelFrom: 'title' },
  tokens: ['code-bg', 'ink', 'muted', 'border'],
});

const primitive = (extra: JsonSchema = {}): JsonSchema => ({
  anyOf: [{ type: 'string', maxLength: 2000 }, { type: 'number' }, { type: 'boolean' }],
  ...extra,
});

export const Table = defineComponent({
  name: 'Table',
  version: '1.0.0',
  description: 'Data table with sortable columns and local filtering.',
  children: false,
  propsSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      columns: { type: 'array', minItems: 1, maxItems: 24, items: str({ maxLength: 64, description: 'Column key' }) },
      rows: { type: 'array', maxItems: 500, items: { type: 'object' }, description: 'Row objects keyed by column' },
      dataRef: str({ maxLength: 128, description: 'Registered tool-output reference (instead of rows)' }),
      caption: str({ maxLength: 200 }),
      filterable: bool({ default: true }),
      sortable: bool({ default: true }),
    },
    required: ['columns'],
  },
  dsl: { positional: ['columns', 'rows'] },
  profiles: ['data', 'full'],
  tags: ['data'],
  a11y: { role: 'table', labelFrom: 'caption' },
  tokens: ['surface', 'border', 'ink', 'muted', 'accent', 'zebra'],
  rules: [
    {
      kind: 'exactlyOne',
      props: ['rows', 'dataRef'],
      message: 'Table needs either rows or dataRef (not both).',
    },
  ],
});

export const Chart = defineComponent({
  name: 'Chart',
  version: '1.0.0',
  description: 'Line, bar, area or pie chart of up to 500 points and 12 series.',
  children: false,
  propsSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      kind: enumOf(['line', 'bar', 'area', 'pie']),
      data: { type: 'array', maxItems: 500, items: { type: 'object' } },
      dataRef: str({ maxLength: 128, description: 'Registered tool-output reference (instead of data)' }),
      x: str({ maxLength: 64 }),
      series: { type: 'array', maxItems: 12, minItems: 1, items: str({ maxLength: 64 }) },
      title: str({ maxLength: 200 }),
    },
    required: ['kind'],
  },
  dsl: { positional: ['kind', 'data', 'x', 'series'] },
  profiles: ['data', 'full'],
  tags: ['data', 'chart'],
  a11y: { role: 'img', labelFrom: 'title' },
  tokens: ['chart-1', 'chart-2', 'chart-3', 'chart-4', 'chart-5', 'chart-6', 'ink', 'muted'],
  rules: [
    {
      kind: 'exactlyOne',
      props: ['data', 'dataRef'],
      message: 'Chart needs either data or dataRef (not both).',
    },
  ],
});

export const Form = defineComponent({
  name: 'Form',
  version: '1.0.0',
  description: 'Collection of labeled input fields bound to state variables.',
  children: false,
  propsSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      fields: {
        type: 'array',
        minItems: 1,
        maxItems: 50,
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['name', 'type'],
          properties: {
            name: str({ maxLength: 64 }),
            label: str({ maxLength: 200 }),
            type: enumOf(['text', 'textarea', 'number', 'checkbox', 'select', 'slider', 'date']),
            value: primitive(),
            placeholder: str({ maxLength: 200 }),
            options: { type: 'array', maxItems: 100, items: str({ maxLength: 200 }) },
            min: num(),
            max: num(),
            step: num(),
            required: bool(),
          },
        },
      },
      submitLabel: str({ maxLength: 60 }),
    },
    required: ['fields'],
  },
  dsl: { positional: ['fields', 'submitLabel'] },
  profiles: ['form', 'full'],
  tags: ['form', 'input'],
  a11y: { role: 'form' },
  tokens: ['surface', 'border', 'ink', 'muted', 'accent', 'danger'],
});

export const Button = defineComponent({
  name: 'Button',
  version: '1.0.0',
  description: 'Action button that sets state, sends a prompt or opens a link.',
  children: false,
  propsSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      label: str({ maxLength: 120 }),
      variant: enumOf(['primary', 'secondary', 'ghost', 'danger'], { default: 'secondary' }),
      action: {
        type: 'object',
        description: 'Action: { type: "set", name, value } or { type: "prompt", text } or { type: "link", url }',
        additionalProperties: false,
        required: ['type'],
        properties: {
          type: enumOf(['set', 'prompt', 'link']),
          name: str({ maxLength: 64 }),
          value: primitive(),
          text: str({ maxLength: 4000 }),
          url: str({ maxLength: 2048 }),
        },
      },
      disabled: bool({ default: false }),
    },
    required: ['label'],
  },
  dsl: { positional: ['label', 'variant', 'action'] },
  profiles: ['data', 'form', 'widget', 'full'],
  tags: ['action'],
  a11y: { role: 'button', labelFrom: 'label' },
  tokens: ['accent', 'accent-ink', 'border', 'ink'],
});

export const Choice = defineComponent({
  name: 'Choice',
  version: '1.0.0',
  description: 'Single or multiple choice options bound to a state variable.',
  children: false,
  propsSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      options: { type: 'array', minItems: 1, maxItems: 50, items: nodeRef(), description: 'Component references to Text/Markdown nodes (e.g. optA), not plain strings' },
      multiple: bool({ default: false }),
      title: str({ maxLength: 200 }),
      name: str({ maxLength: 64 }),
    },
    required: ['options'],
  },
  dsl: { positional: ['options'] },
  profiles: ['form', 'full'],
  tags: ['form', 'input'],
  a11y: { role: 'radiogroup', labelFrom: 'title' },
  tokens: ['surface', 'border', 'accent', 'ink'],
});

export const Timeline = defineComponent({
  name: 'Timeline',
  version: '1.0.0',
  description: 'Ordered list of events or steps.',
  children: false,
  propsSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      items: {
        type: 'array',
        minItems: 1,
        maxItems: 100,
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['title'],
          properties: {
            title: str({ maxLength: 200 }),
            description: str({ maxLength: 2000 }),
            status: enumOf(['done', 'current', 'pending', 'error']),
            time: str({ maxLength: 64 }),
          },
        },
      },
    },
    required: ['items'],
  },
  dsl: { positional: ['items'] },
  profiles: ['explain', 'full'],
  tags: ['structure'],
  a11y: { role: 'list' },
  tokens: ['border', 'accent', 'success', 'danger', 'ink', 'muted'],
});

export const Tabs = defineComponent({
  name: 'Tabs',
  version: '1.0.0',
  description: 'Tabbed container; one panel visible at a time.',
  children: true,
  propsSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      tabs: {
        type: 'array',
        minItems: 1,
        maxItems: 12,
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['label', 'content'],
          properties: {
            label: str({ maxLength: 80 }),
            content: nodeRef(),
          },
        },
      },
      defaultIndex: { type: 'integer', minimum: 0, maximum: 11, default: 0 },
    },
    required: ['tabs'],
  },
  dsl: { positional: ['tabs'] },
  profiles: ['explain', 'full'],
  tags: ['layout', 'structure'],
  a11y: { role: 'tablist' },
  tokens: ['border', 'accent', 'ink', 'muted', 'surface'],
});

export const Accordion = defineComponent({
  name: 'Accordion',
  version: '1.0.0',
  description: 'Collapsible sections.',
  children: true,
  propsSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      items: {
        type: 'array',
        minItems: 1,
        maxItems: 20,
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['title', 'content'],
          properties: {
            title: str({ maxLength: 200 }),
            content: nodeRef(),
            defaultOpen: bool({ default: false }),
          },
        },
      },
      multiple: bool({ default: true }),
    },
    required: ['items'],
  },
  dsl: { positional: ['items'] },
  profiles: ['explain', 'code', 'full'],
  tags: ['layout', 'structure'],
  a11y: { role: 'region' },
  tokens: ['border', 'ink', 'muted', 'surface'],
});

/** All 14 native components in catalog order. */
export const NATIVE_COMPONENTS: readonly ComponentSpec[] = Object.freeze([
  Stack, Grid, Card, Text, Markdown, Code, Table, Chart, Form, Button, Choice, Timeline, Tabs, Accordion,
]);
