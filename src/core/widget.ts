/**
 * Widget program (`WidgetFields`) validation and normalization (design §5.4,
 * §7.2, §6.5). The Widget channel itself stays opt-in and is not wired into
 * the native catalog; this module only turns one widget payload into a
 * validated `{ kind: 'widget', fields }` program with a deterministic digest.
 *
 * Security baseline enforced here (definition-time): `html` must not contain
 * `<script>`, `javascript:` URLs or inline event-handler attributes; code
 * belongs in `jsFunctions`/`jsExpressions`. The total payload is bounded by
 * `LIMITS.maxWidgetBytes`.
 *
 * Pure: no React, DOM, DSH slots, storage or singletons.
 */
import type { Diagnostic, ValidationResult } from '../shared/errors';
import type { WidgetFields, WidgetProgram } from '../shared/types';
import { canonicalJson, digestOf, isPlainObject, typeNameOf } from './canonical';
import { LIMITS } from './limits';

const ALLOWED_FIELDS = [
  'title', 'initialHeight', 'placeholderMessages', 'css', 'html', 'jsFunctions', 'jsExpressions',
] as const;

const SCRIPT_TAG = /<\s*script\b/i;
const JS_URL = /javascript\s*:/i;
const INLINE_HANDLER = /<[^>]*\son[a-z]+\s*=/i;

export interface CompileWidgetOptions {
  /** Longest accepted widget payload in UTF-8 bytes (default LIMITS.maxWidgetBytes). */
  readonly maxBytes?: number;
}

export interface CompileWidgetResult extends ValidationResult {
  readonly program?: WidgetProgram;
  /** UTF-8 bytes of the canonical widget program payload. */
  readonly bytes: number;
}

function mismatch(errors: Diagnostic[], path: string, message: string, expected: string, got: unknown, fix?: string): void {
  errors.push({
    code: 'TYPE_MISMATCH', path, message, expected, got: Array.isArray(got) ? 'array' : typeNameOf(got),
    ...(fix ? { fix } : {}),
  });
}

function readString(
  input: Record<string, unknown>,
  key: string,
  errors: Diagnostic[],
  options: { readonly required: boolean; readonly nonEmpty: boolean },
): string | undefined {
  const value = input[key];
  if (value === undefined) {
    if (options.required) {
      errors.push({
        code: 'MISSING_PROP', path: key, message: `widget field "${key}" is required`,
        expected: 'string', fix: `"${key}": "…"`,
      });
    }
    return undefined;
  }
  if (typeof value !== 'string' || (options.nonEmpty && value.length === 0)) {
    mismatch(errors, key, `widget field "${key}" must be ${options.nonEmpty ? 'a non-empty string' : 'a string'}`, options.nonEmpty ? 'non-empty string' : 'string', value);
    return undefined;
  }
  return value;
}

function readStringArray(
  input: Record<string, unknown>,
  key: string,
  errors: Diagnostic[],
  options: { readonly nonEmptyItems: boolean },
): string[] | undefined {
  const value = input[key];
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    mismatch(errors, key, `widget field "${key}" must be an array of strings`, 'string[]', value);
    return undefined;
  }
  const out: string[] = [];
  let valid = true;
  value.forEach((item, index) => {
    if (typeof item !== 'string' || (options.nonEmptyItems && item.length === 0)) {
      mismatch(errors, `${key}.${index}`, `widget field "${key}[${index}]" must be ${options.nonEmptyItems ? 'a non-empty string' : 'a string'}`, options.nonEmptyItems ? 'non-empty string' : 'string', item);
      valid = false;
    } else {
      out.push(item);
    }
  });
  return valid ? out : undefined;
}

/** Validate widget fields and return a `WidgetProgram` with a deterministic digest. */
export function compileWidgetProgram(input: unknown, options: CompileWidgetOptions = {}): CompileWidgetResult {
  const errors: Diagnostic[] = [];
  const warnings: Diagnostic[] = [];
  const fixes: string[] = [];
  const fail = (bytes = 0): CompileWidgetResult => ({
    ok: false, errors, warnings, fixes, normalized: false, bytes,
  });

  if (!isPlainObject(input)) {
    errors.push({
      code: 'INVALID_INPUT', path: 'fields', message: 'widget program must be a JSON object',
      expected: '{ title, css, html, … }', got: typeNameOf(input), fix: 'provide a widget fields object',
    });
    return fail();
  }
  for (const key of Object.keys(input)) {
    if (!(ALLOWED_FIELDS as readonly string[]).includes(key)) {
      errors.push({
        code: 'UNKNOWN_PROP', path: key, message: `unknown widget field "${key}"`,
        got: key, expected: ALLOWED_FIELDS.join(' | '),
        fix: 'remove it; placement/displayModes are request hints, not WidgetFields',
      });
    }
  }

  const title = readString(input, 'title', errors, { required: true, nonEmpty: true });
  let initialHeight: number | undefined;
  if (input.initialHeight !== undefined) {
    const value = input.initialHeight;
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
      mismatch(errors, 'initialHeight', 'widget field "initialHeight" must be a positive finite number', 'number > 0', value);
    } else {
      initialHeight = value;
    }
  }
  const placeholderMessages = readStringArray(input, 'placeholderMessages', errors, { nonEmptyItems: false });
  const css = readString(input, 'css', errors, { required: true, nonEmpty: false });
  const html = readString(input, 'html', errors, { required: true, nonEmpty: true });
  const jsFunctions = readString(input, 'jsFunctions', errors, { required: false, nonEmpty: false });
  const jsExpressions = readStringArray(input, 'jsExpressions', errors, { nonEmptyItems: true });

  if (html !== undefined) {
    if (SCRIPT_TAG.test(html)) {
      errors.push({
        code: 'EXPR_UNSAFE', path: 'html',
        message: 'widget html must not contain <script>; put code in jsFunctions/jsExpressions',
        got: '<script>', fix: 'remove the script tag and define an init() in jsFunctions',
      });
    }
    if (JS_URL.test(html)) {
      errors.push({
        code: 'EXPR_UNSAFE', path: 'html',
        message: 'widget html must not contain javascript: URLs',
        got: 'javascript:', fix: 'use a normal button and register a listener in jsFunctions',
      });
    }
    if (INLINE_HANDLER.test(html)) {
      errors.push({
        code: 'EXPR_UNSAFE', path: 'html',
        message: 'widget html must not contain inline event-handler attributes',
        fix: 'use addEventListener in jsFunctions instead of onclick/onload attributes',
      });
    }
  }

  if (errors.length > 0) return fail();

  const fields: WidgetFields = {
    title: title!,
    ...(initialHeight !== undefined ? { initialHeight } : {}),
    ...(placeholderMessages !== undefined ? { placeholderMessages } : {}),
    css: css!,
    html: html!,
    ...(jsFunctions !== undefined ? { jsFunctions } : {}),
    ...(jsExpressions !== undefined ? { jsExpressions } : {}),
  };
  const program: WidgetProgram = { kind: 'widget', fields };
  const bytes = new TextEncoder().encode(canonicalJson(program)).length;
  const maxBytes = options.maxBytes ?? LIMITS.maxWidgetBytes;
  if (bytes > maxBytes) {
    errors.push({
      code: 'LIMIT_EXCEEDED', path: 'program',
      message: `widget program is ${bytes} bytes (max ${maxBytes})`,
      expected: `≤ ${maxBytes} bytes`, got: `${bytes}`,
      fix: 'reduce css/html/js or simplify the scene',
    });
    return fail(bytes);
  }
  return {
    ok: true, program, errors, warnings, fixes, normalized: false,
    digest: digestOf(program), bytes,
  };
}
