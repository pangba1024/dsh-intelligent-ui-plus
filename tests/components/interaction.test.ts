import { describe, expect, it } from 'vitest';
import {
  accordionOpenList, filterTableRows, formatCellValue, formFieldValue, isChoiceSelected,
  isFieldEmpty, nextTabIndex, parseButtonAction, parseFormInput, sortTableRows, toggleAccordion,
  toggleChoice, truncateLabel, type FormField,
} from '../../src/components/interaction';

const textField: FormField = { name: 'name', label: 'Name', type: 'text', value: '', stateName: '$name', required: true };
const numberField: FormField = { name: 'guests', label: 'Guests', type: 'number', value: 2, stateName: '$guests', min: 1, max: 6, step: 1 };

describe('native interaction helpers', () => {
  it('prefers live state over defaults and falls back for select options', () => {
    expect(formFieldValue(textField, { $name: 'Ada' })).toBe('Ada');
    expect(formFieldValue(textField, {})).toBe('');
    const select: FormField = { name: 't', label: 'T', type: 'select', value: 'b', stateName: '$t', options: ['a', 'b'] };
    expect(formFieldValue(select, {})).toBe('b');
    expect(formFieldValue({ ...select, value: 'zzz' }, {})).toBe('a');
    expect(formFieldValue({ ...select, value: undefined }, {})).toBe('a');
  });

  it('parses form inputs with type constraints and bounds', () => {
    expect(parseFormInput(textField, '  Ada ')).toBe('  Ada ');
    expect(parseFormInput(numberField, '9')).toBe(6);
    expect(parseFormInput(numberField, '0')).toBe(1);
    expect(parseFormInput(numberField, '3')).toBe(3);
    expect(parseFormInput(numberField, '')).toBe(2);
    expect(parseFormInput(numberField, 'abc')).toBe(2);
    const check: FormField = { name: 'u', label: 'U', type: 'checkbox', value: false, stateName: '$u' };
    expect(parseFormInput(check, true)).toBe(true);
    expect(parseFormInput(check, 'false')).toBe(false);
  });

  it('validates required fields', () => {
    expect(isFieldEmpty(textField, '  ')).toBe(true);
    expect(isFieldEmpty(textField, 'Ada')).toBe(false);
    expect(isFieldEmpty({ ...textField, required: false }, '')).toBe(false);
    expect(isFieldEmpty({ ...textField, type: 'checkbox' }, false)).toBe(true);
    expect(isFieldEmpty({ ...textField, type: 'checkbox' }, true)).toBe(false);
  });

  it('toggles single and multiple choices', () => {
    expect(toggleChoice('a', 'b', false)).toBe('b');
    expect(toggleChoice(['a'], 'b', true)).toEqual(['a', 'b']);
    expect(toggleChoice(['a', 'b'], 'a', true)).toEqual(['b']);
    expect(toggleChoice('x', 'a', true)).toEqual(['a']);
    expect(isChoiceSelected('a', 'a', false)).toBe(true);
    expect(isChoiceSelected(['a'], 'a', true)).toBe(true);
    expect(isChoiceSelected('b', 'a', false)).toBe(false);
  });

  it('validates button actions and fails closed on unsafe values', () => {
    expect(parseButtonAction({ action: { type: 'set', name: '$range', value: 'Q2' } }))
      .toEqual({ kind: 'set', name: '$range', value: 'Q2' });
    expect(parseButtonAction({ action: { type: 'prompt', text: ' Submit ' } }))
      .toEqual({ kind: 'prompt', text: 'Submit' });
    expect(parseButtonAction({ action: { type: 'link', url: 'https://example.com/x' } }))
      .toEqual({ kind: 'link', url: 'https://example.com/x' });
    expect(parseButtonAction({ action: { type: 'link', url: 'javascript:alert(1)' } })).toEqual({ kind: 'none' });
    expect(parseButtonAction({ action: { type: 'prompt', text: '  ' } })).toEqual({ kind: 'none' });
    expect(parseButtonAction({ action: { type: 'set', name: '__proto__', value: 1 } })).toEqual({ kind: 'none' });
    expect(parseButtonAction({ action: { type: 'other' } })).toEqual({ kind: 'none' });
    expect(parseButtonAction({})).toEqual({ kind: 'none' });
    expect(parseButtonAction({ action: null })).toEqual({ kind: 'none' });
  });

  it('formats cell values safely', () => {
    expect(formatCellValue(null)).toBe('');
    expect(formatCellValue('x')).toBe('x');
    expect(formatCellValue(12)).toBe('12');
    expect(formatCellValue(true)).toBe('true');
    expect(formatCellValue({ a: 1 })).toBe('{"a":1}');
    expect(formatCellValue({ a: 'x'.repeat(300) }).length).toBe(120);
  });

  it('filters and stably sorts table rows', () => {
    const rows = [
      { metric: 'Users', value: 1200 },
      { metric: 'Revenue', value: 48200 },
      { metric: 'Churn', value: 10 },
    ];
    expect(filterTableRows(rows, ['metric', 'value'], 'rev')).toHaveLength(1);
    expect(filterTableRows(rows, ['metric', 'value'], '1200')).toHaveLength(1);
    expect(filterTableRows(rows, ['metric', 'value'], ' ')).toBe(rows);
    expect(sortTableRows(rows, 'value', 'asc').map(r => r.metric)).toEqual(['Churn', 'Users', 'Revenue']);
    expect(sortTableRows(rows, 'value', 'desc').map(r => r.metric)).toEqual(['Revenue', 'Users', 'Churn']);
    expect(sortTableRows(rows, null, 'asc')).toBe(rows);
    const withNull = [{ v: null }, { v: 2 }, { v: 1 }];
    expect(sortTableRows(withNull, 'v', 'asc').map(r => r.v)).toEqual([1, 2, null]);
  });

  it('handles tab keyboard navigation and accordion open rules', () => {
    expect(nextTabIndex(0, 'ArrowRight', 3)).toBe(1);
    expect(nextTabIndex(2, 'ArrowRight', 3)).toBe(0);
    expect(nextTabIndex(0, 'ArrowLeft', 3)).toBe(2);
    expect(nextTabIndex(1, 'Home', 3)).toBe(0);
    expect(nextTabIndex(1, 'End', 3)).toBe(2);
    expect(nextTabIndex(1, 'Enter', 3)).toBe(1);
    expect(nextTabIndex(0, 'ArrowRight', 0)).toBe(0);
    expect(accordionOpenList([true, false, true], false)).toEqual([false, false, true]);
    expect(accordionOpenList([true, false], true)).toEqual([true, false]);
    expect(toggleAccordion([false, false], 0, true)).toEqual([true, false]);
    expect(toggleAccordion([true, false], 1, false)).toEqual([false, true]);
    expect(toggleAccordion([true, false], 0, false)).toEqual([false, false]);
  });

  it('truncates long axis labels', () => {
    expect(truncateLabel('short')).toBe('short');
    expect(truncateLabel('a very long label', 8)).toBe('a very …');
  });
});
