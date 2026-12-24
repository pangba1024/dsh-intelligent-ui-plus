/**
 * Minimal parser for expression *source* strings kept in `CatalogProgram.computed`
 * (e.g. a DSL lazy statement `total = $price * $qty`). The full program parser is
 * lang-core; this parser only recovers the normalized `Expr` form for computed
 * values on the client, without pulling lang-core into the browser bundle.
 *
 * Pure: no React, DOM, storage or singletons. Never evaluates code.
 */
import { ALLOWED_FUNCTIONS, MAX_EXPR_LENGTH, UNSAFE_KEYS, type Expr } from './expr';

export class ExprSourceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ExprSourceError';
  }
}

interface Token {
  readonly kind: 'num' | 'str' | 'ident' | 'state' | 'op' | 'punct' | 'eof';
  readonly value: string;
  readonly pos: number;
}

const PUNCT = new Set(['(', ')', '[', ']', '{', '}', ',', '.', ':']);
const TWO_CHAR_OPS = new Set(['==', '!=', '<=', '>=', '&&', '||', '??']);
const ONE_CHAR_OPS = new Set(['+', '-', '*', '/', '%', '!', '<', '>', '?', '@']);

function tokenize(source: string): Token[] {
  const out: Token[] = [];
  let i = 0;
  const n = source.length;
  while (i < n) {
    const c = source[i]!;
    if (/\s/.test(c)) { i++; continue; }
    if (c === '"' || c === "'") {
      const quote = c;
      let value = '';
      i++;
      while (i < n && source[i] !== quote) {
        if (source[i] === '\\') {
          i++;
          const esc = source[i] ?? '';
          value += esc === 'n' ? '\n' : esc === 't' ? '\t' : esc;
          i++;
        } else {
          value += source[i];
          i++;
        }
      }
      if (source[i] !== quote) throw new ExprSourceError('unterminated string literal');
      i++;
      out.push({ kind: 'str', value, pos: i });
      continue;
    }
    if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(source[i + 1] ?? ''))) {
      const start = i;
      while (i < n && /[0-9]/.test(source[i]!)) i++;
      if (source[i] === '.' && /[0-9]/.test(source[i + 1] ?? '')) {
        i++;
        while (i < n && /[0-9]/.test(source[i]!)) i++;
      }
      out.push({ kind: 'num', value: source.slice(start, i), pos: start });
      continue;
    }
    if (c === '$') {
      const start = i;
      i++;
      if (!/[A-Za-z_]/.test(source[i] ?? '')) throw new ExprSourceError('invalid state name');
      while (i < n && /[A-Za-z0-9_]/.test(source[i]!)) i++;
      out.push({ kind: 'state', value: source.slice(start, i), pos: start });
      continue;
    }
    if (/[A-Za-z_]/.test(c)) {
      const start = i;
      while (i < n && /[A-Za-z0-9_]/.test(source[i]!)) i++;
      out.push({ kind: 'ident', value: source.slice(start, i), pos: start });
      continue;
    }
    const two = source.slice(i, i + 2);
    if (TWO_CHAR_OPS.has(two)) {
      out.push({ kind: 'op', value: two, pos: i });
      i += 2;
      continue;
    }
    if (ONE_CHAR_OPS.has(c)) {
      out.push({ kind: 'op', value: c, pos: i });
      i++;
      continue;
    }
    if (PUNCT.has(c)) {
      out.push({ kind: 'punct', value: c, pos: i });
      i++;
      continue;
    }
    throw new ExprSourceError(`unexpected character "${c}" at ${i}`);
  }
  out.push({ kind: 'eof', value: '', pos: n });
  return out;
}

class Parser {
  private index = 0;

  constructor(private readonly tokens: readonly Token[]) {}

  private peek(offset = 0): Token {
    return this.tokens[this.index + offset] ?? { kind: 'eof', value: '', pos: 0 };
  }

  private next(): Token {
    return this.tokens[this.index++] ?? { kind: 'eof', value: '', pos: 0 };
  }

  private accept(kind: Token['kind'], value?: string): Token | null {
    const token = this.peek();
    if (token.kind !== kind || (value !== undefined && token.value !== value)) return null;
    this.index++;
    return token;
  }

  private expect(kind: Token['kind'], value?: string): Token {
    const token = this.accept(kind, value);
    if (!token) {
      const got = this.peek();
      throw new ExprSourceError(`expected ${value ?? kind} but found "${got.value || got.kind}"`);
    }
    return token;
  }

  parse(): Expr {
    const expr = this.ternary();
    if (this.peek().kind !== 'eof') {
      throw new ExprSourceError(`unexpected token "${this.peek().value}"`);
    }
    return expr;
  }

  private ternary(): Expr {
    const cond = this.or();
    if (this.accept('op', '?')) {
      const then = this.ternary();
      this.expect('punct', ':');
      const otherwise = this.ternary();
      return { k: 'ternary', cond, then, otherwise };
    }
    return cond;
  }

  private binaryLevel(ops: readonly string[], next: () => Expr): Expr {
    let left = next();
    for (;;) {
      const token = this.peek();
      if (token.kind !== 'op' || !ops.includes(token.value)) return left;
      this.next();
      const right = next();
      left = { k: 'binary', op: token.value, left, right };
    }
  }

  private or(): Expr { return this.binaryLevel(['||', '??'], () => this.and()); }
  private and(): Expr { return this.binaryLevel(['&&'], () => this.equality()); }
  private equality(): Expr { return this.binaryLevel(['==', '!=', '===', '!=='], () => this.comparison()); }
  private comparison(): Expr { return this.binaryLevel(['<', '<=', '>', '>='], () => this.additive()); }
  private additive(): Expr { return this.binaryLevel(['+', '-'], () => this.multiplicative()); }
  private multiplicative(): Expr { return this.binaryLevel(['*', '/', '%'], () => this.unary()); }

  private unary(): Expr {
    const token = this.peek();
    if (token.kind === 'op' && (token.value === '!' || token.value === '-' || token.value === '+')) {
      this.next();
      return { k: 'unary', op: token.value, operand: this.unary() };
    }
    return this.postfix();
  }

  private postfix(): Expr {
    let expr = this.primary();
    for (;;) {
      if (this.accept('punct', '.')) {
        const field = this.accept('ident') ?? this.accept('state');
        if (!field) throw new ExprSourceError('expected member name after "."');
        if (UNSAFE_KEYS.has(field.value)) throw new ExprSourceError(`unsafe member access ".${field.value}"`);
        expr = { k: 'member', obj: expr, field: field.value };
        continue;
      }
      if (this.accept('punct', '[')) {
        const index = this.ternary();
        this.expect('punct', ']');
        expr = { k: 'index', obj: expr, index };
        continue;
      }
      if (this.accept('punct', '(')) {
        throw new ExprSourceError('calling a value is not allowed');
      }
      return expr;
    }
  }

  private primary(): Expr {
    const token = this.peek();
    if (token.kind === 'num') {
      this.next();
      const value = Number(token.value);
      if (!Number.isFinite(value)) throw new ExprSourceError(`invalid number "${token.value}"`);
      return { k: 'lit', v: value };
    }
    if (token.kind === 'str') {
      this.next();
      return { k: 'lit', v: token.value };
    }
    if (token.kind === 'state') {
      this.next();
      return { k: 'state', name: token.value };
    }
    if (token.kind === 'ident') {
      this.next();
      if (token.value === 'true') return { k: 'lit', v: true };
      if (token.value === 'false') return { k: 'lit', v: false };
      if (token.value === 'null') return { k: 'lit', v: null };
      return { k: 'ref', name: token.value };
    }
    if (this.accept('op', '@')) {
      const name = this.accept('ident');
      if (!name) throw new ExprSourceError('expected function name after "@"');
      this.expect('punct', '(');
      const args: Expr[] = [];
      if (!this.accept('punct', ')')) {
        for (;;) {
          // The @Each template third argument is a component call; it is not
          // evaluated as a plain builtin and is represented as a call expr.
          args.push(this.ternary());
          if (this.accept('punct', ')')) break;
          this.expect('punct', ',');
        }
      }
      if (name.value === 'Data') {
        if (args.length !== 1 || args[0]?.k !== 'lit' || typeof args[0].v !== 'string') {
          throw new ExprSourceError('@Data takes exactly one string literal');
        }
      }
      if (!ALLOWED_FUNCTIONS.includes(name.value)) {
        throw new ExprSourceError(`function @${name.value} is not allowed`);
      }
      return { k: 'call', name: name.value, args };
    }
    if (this.accept('punct', '(')) {
      const inner = this.ternary();
      this.expect('punct', ')');
      return inner;
    }
    if (this.accept('punct', '[')) {
      const items: Expr[] = [];
      if (!this.accept('punct', ']')) {
        for (;;) {
          items.push(this.ternary());
          if (this.accept('punct', ']')) break;
          this.expect('punct', ',');
        }
      }
      return { k: 'arr', items };
    }
    if (this.accept('punct', '{')) {
      const entries: (readonly [string, Expr])[] = [];
      if (!this.accept('punct', '}')) {
        for (;;) {
          const key = this.accept('ident') ?? this.accept('str') ?? this.accept('state');
          if (!key) throw new ExprSourceError('expected object key');
          if (UNSAFE_KEYS.has(key.value)) throw new ExprSourceError(`unsafe object key "${key.value}"`);
          this.expect('punct', ':');
          entries.push([key.value, this.ternary()]);
          if (this.accept('punct', '}')) break;
          this.expect('punct', ',');
        }
      }
      return { k: 'obj', entries };
    }
    throw new ExprSourceError(`unexpected token "${token.value || token.kind}"`);
  }
}

/** Parse a computed expression source string into the normalized `Expr` form. */
export function parseExprSource(source: string): Expr {
  if (typeof source !== 'string') throw new ExprSourceError('expression source must be a string');
  if (source.length > MAX_EXPR_LENGTH) {
    throw new ExprSourceError(`expression exceeds ${MAX_EXPR_LENGTH} characters`);
  }
  return new Parser(tokenize(source)).parse();
}
