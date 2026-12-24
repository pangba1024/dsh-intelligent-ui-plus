/**
 * Pure interaction rules for the 14 native components: form value
 * normalization, choice toggling, button action validation, table
 * filter/sort, tab/accordion keyboard navigation and cell formatting.
 * Kept out of the React layer so behaviour is testable in Node.
 */
import { parseAllowedHttpsUrl } from '../shared/url';

export type FormField = {
  readonly name: string;
  readonly label: string;
  readonly type: 'text' | 'textarea' | 'number' | 'checkbox' | 'select' | 'slider' | 'date';
  readonly value: unknown;
  readonly placeholder?: string;
  readonly options?: readonly string[];
  readonly min?: number;
  readonly max?: number;
  readonly step?: number;
  readonly required?: boolean;
  readonly stateName: string;
};

export type ButtonAction =
  | { readonly kind: 'set'; readonly name: string; readonly value: unknown }
  | { readonly kind: 'prompt'; readonly text: string }
  | { readonly kind: 'link'; readonly url: string }
  | { readonly kind: 'none' };

function normalizeStateKey(name: string): string {
  const trimmed = name.trim();
  if (trimmed.length === 0) return '$';
  return trimmed.startsWith('$') ? trimmed : `$${trimmed}`;
}

export function stateValueOf(state: Readonly<Record<string, unknown>>, name: string): unknown {
  const key = normalizeStateKey(name);
  if (Object.prototype.hasOwnProperty.call(state, key)) return state[key];
  if (Object.prototype.hasOwnProperty.call(state, name)) return state[name];
  return undefined;
}

/** Effective value of a form field, preferring live state over its literal default. */
export function formFieldValue(field: FormField, state: Readonly<Record<string, unknown>>): unknown {
  const current = stateValueOf(state, field.stateName);
  if (current !== undefined) return current;
  if (field.type === 'select' && field.options && field.options.length > 0) {
    const fallback = field.value;
    if (typeof fallback === 'string' && field.options.includes(fallback)) return fallback;
    return field.options[0];
  }
  return field.value;
}

/** Normalize a raw input string into a JSON-safe state value for a field type. */
export function parseFormInput(field: FormField, raw: string | boolean): unknown {
  if (field.type === 'checkbox') return typeof raw === 'boolean' ? raw : raw === 'true' || raw === 'on';
  const text = typeof raw === 'string' ? raw : String(raw);
  if (field.type === 'number' || field.type === 'slider') {
    if (text.trim() === '') return field.value ?? 0;
    const parsed = Number(text);
    if (!Number.isFinite(parsed)) return field.value ?? 0;
    let value = parsed;
    if (typeof field.min === 'number') value = Math.max(field.min, value);
    if (typeof field.max === 'number') value = Math.min(field.max, value);
    return value;
  }
  return text;
}

export function isFieldEmpty(field: FormField, value: unknown): boolean {
  if (!field.required) return false;
  if (field.type === 'checkbox') return value !== true;
  if (value === null || value === undefined) return true;
  if (typeof value === 'string') return value.trim().length === 0;
  return false;
}

/** Toggle/select a Choice option, returning the next state value. */
export function toggleChoice(current: unknown, optionValue: string, multiple: boolean): unknown {
  if (!multiple) return optionValue;
  const list = Array.isArray(current) ? current.map(String) : [];
  return list.includes(optionValue) ? list.filter(item => item !== optionValue) : [...list, optionValue];
}

export function isChoiceSelected(current: unknown, optionValue: string, multiple: boolean): boolean {
  if (multiple) return Array.isArray(current) && current.map(String).includes(optionValue);
  return typeof current === 'string' && current === optionValue;
}

/** Validate a Button's action prop; invalid actions fail closed to `none`. */
export function parseButtonAction(props: Readonly<Record<string, unknown>>): ButtonAction {
  const raw = props.action;
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return { kind: 'none' };
  const action = raw as Record<string, unknown>;
  if (action.type === 'set') {
    if (typeof action.name !== 'string' || action.name.trim().length === 0) return { kind: 'none' };
    const key = normalizeStateKey(action.name);
    if (!/^\$[A-Za-z_][A-Za-z0-9_]*$/.test(key)) return { kind: 'none' };
    if (['__proto__', 'prototype', 'constructor'].includes(key.slice(1))) return { kind: 'none' };
    return { kind: 'set', name: key, value: action.value ?? '' };
  }
  if (action.type === 'prompt') {
    const text = typeof action.text === 'string' ? action.text.trim() : '';
    if (text.length === 0) return { kind: 'none' };
    return { kind: 'prompt', text };
  }
  if (action.type === 'link') {
    const parsed = parseAllowedHttpsUrl(action.url);
    if (!parsed) return { kind: 'none' };
    return { kind: 'link', url: parsed.href };
  }
  return { kind: 'none' };
}

/** Cell display text for tables and chart labels. */
export function formatCellValue(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try {
    const text = JSON.stringify(value);
    if (typeof text === 'string') return text.length > 120 ? `${text.slice(0, 117)}...` : text;
  } catch {
    // fall through
  }
  return '';
}

export function filterTableRows(
  rows: readonly Record<string, unknown>[],
  columns: readonly string[],
  query: string,
): readonly Record<string, unknown>[] {
  const needle = query.trim().toLowerCase();
  if (needle.length === 0) return rows;
  return rows.filter(row => columns.some(column => formatCellValue(row[column]).toLowerCase().includes(needle)));
}

function compareCells(a: unknown, b: unknown): number {
  if (a === null || a === undefined) return b === null || b === undefined ? 0 : 1;
  if (b === null || b === undefined) return -1;
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  return formatCellValue(a).localeCompare(formatCellValue(b), undefined, { numeric: true, sensitivity: 'base' });
}

export type SortDirection = 'asc' | 'desc';

export function sortTableRows(
  rows: readonly Record<string, unknown>[],
  column: string | null,
  direction: SortDirection,
): readonly Record<string, unknown>[] {
  if (column === null) return rows;
  const indexed = rows.map((row, index) => ({ row, index }));
  indexed.sort((left, right) => {
    const result = compareCells(left.row[column], right.row[column]);
    if (result === 0) return left.index - right.index;
    return direction === 'asc' ? result : -result;
  });
  return indexed.map(item => item.row);
}

export function nextTabIndex(current: number, key: string, count: number): number {
  if (count <= 0) return 0;
  if (key === 'Home') return 0;
  if (key === 'End') return count - 1;
  if (key === 'ArrowRight' || key === 'ArrowDown') return (current + 1 + count) % count;
  if (key === 'ArrowLeft' || key === 'ArrowUp') return (current - 1 + count) % count;
  return current;
}

export function accordionOpenList(initial: readonly boolean[], multiple: boolean): boolean[] {
  if (multiple) return [...initial];
  let found = -1;
  initial.forEach((open, index) => { if (open) found = index; });
  return initial.map((_open, index) => index === found);
}

export function toggleAccordion(open: readonly boolean[], index: number, multiple: boolean): boolean[] {
  const next = [...open];
  const value = !next[index];
  if (!multiple && value) return next.map((_item, i) => i === index);
  next[index] = value;
  return next;
}

/** Truncate a label for dense SVG axes. */
export function truncateLabel(label: string, max = 12): string {
  if (label.length <= max) return label;
  return `${label.slice(0, Math.max(1, max - 1))}…`;
}
