/**
 * Minimal React stand-in for Node unit tests only. The real client bundle
 * keeps `react` external and receives DSH Web's platform React; this stub
 * provides per-component hook persistence sufficient to render and update the
 * native component tree in tests without adding a dependency.
 */
export const Fragment = Symbol('Fragment');

type AnyProps = Record<string, any>;
type Hook =
  | { kind: 'state'; value: any; setter: (value: any) => void }
  | { kind: 'effect'; deps?: readonly unknown[]; cleanup?: () => void; pending?: () => void }
  | { kind: 'memo'; deps?: readonly unknown[]; value: any }
  | { kind: 'ref'; value: { current: any } }
  | { kind: 'callback'; deps?: readonly unknown[]; value: any };

/** Effects are executed at the end of a render pass, in component order. */
let pendingEffects: Extract<Hook, { kind: 'effect' }>[] = [];

function cleanupPreviousInstances(): void {
  for (const hooks of instanceStore.values()) {
    for (const hook of hooks) {
      if (hook.kind === 'effect' && hook.cleanup) {
        try { hook.cleanup(); } catch { /* ignore */ }
      }
    }
  }
}

function cleanupUnmounted(startPath: string, keepPaths: Set<string>): void {
  for (const [path, hooks] of [...instanceStore.entries()]) {
    if (path === startPath || path.startsWith(`${startPath}/`)) continue;
    if (keepPaths.has(path)) continue;
    for (const hook of hooks) {
      if (hook.kind === 'effect' && hook.cleanup) {
        try { hook.cleanup(); } catch { /* ignore */ }
        hook.cleanup = undefined;
      }
    }
  }
}

let instanceStore = new Map<string, Hook[]>();
let currentHooks: Hook[] | null = null;
let currentCursor = 0;
let activePaths = new Set<string>();
let rendering = false;
let dirty = false;
let rerender: (() => void) | null = null;

function sameDeps(a?: readonly unknown[], b?: readonly unknown[]): boolean {
  if (!a || !b || a.length !== b.length) return false;
  return a.every((value, index) => Object.is(value, b[index]));
}

export function createElement(type: any, props?: AnyProps | null, ...children: any[]): any {
  const nextProps: AnyProps = { ...(props ?? {}) };
  if (children.length === 1) nextProps.children = children[0];
  else if (children.length > 1) nextProps.children = children;
  return { $$typeof: 'el', type, props: nextProps };
}

export class Component<P = AnyProps, S = AnyProps> {
  props: P;
  state: S = {} as S;
  constructor(props: P) { this.props = props; }
  setState(next: Partial<S> | ((prev: S, props: P) => Partial<S> | null)): void {
    const update = typeof next === 'function'
      ? (next as (prev: S, props: P) => Partial<S> | null)(this.state, this.props)
      : next;
    if (update) this.state = { ...this.state, ...update };
    requestRender();
  }
  render(): unknown { return null; }
}

function requestRender(): void {
  if (!rerender) return;
  if (rendering) {
    dirty = true;
    return;
  }
  rerender();
}

function useHooks(): Hook[] {
  if (!currentHooks) throw new Error('hook called outside a React render (test stub)');
  return currentHooks;
}

export function useState<S>(initial: S | (() => S)): [S, (value: S | ((prev: S) => S)) => void] {
  const hooks = useHooks();
  const index = currentCursor++;
  let hook = hooks[index] as Extract<Hook, { kind: 'state' }> | undefined;
  if (!hook) {
    const value = typeof initial === 'function' ? (initial as () => S)() : initial;
    const created: Extract<Hook, { kind: 'state' }> = {
      kind: 'state',
      value,
      setter: (next: any) => {
        const resolved = typeof next === 'function' ? next(created.value) : next;
        if (Object.is(resolved, created.value)) return;
        created.value = resolved;
        requestRender();
      },
    };
    hooks[index] = created;
    hook = created;
  }
  return [hook.value, hook.setter];
}

export function useEffect(effect: () => void | (() => void), deps?: readonly unknown[]): void {
  const hooks = useHooks();
  const index = currentCursor++;
  let hook = hooks[index] as Extract<Hook, { kind: 'effect' }> | undefined;
  if (!hook) {
    hook = { kind: 'effect' };
    hooks[index] = hook;
  }
  if (!sameDeps(hook.deps, deps)) {
    hook.deps = deps;
    hook.pending = effect;
    if (!pendingEffects.includes(hook)) pendingEffects.push(hook);
  }
}

export function useMemo<T>(factory: () => T, deps: readonly unknown[]): T {
  const hooks = useHooks();
  const index = currentCursor++;
  const hook = hooks[index] as Extract<Hook, { kind: 'memo' }> | undefined;
  if (hook && sameDeps(hook.deps, deps)) return hook.value as T;
  const value = factory();
  hooks[index] = { kind: 'memo', deps, value };
  return value;
}

export function useRef<T>(initial: T): { current: T } {
  const hooks = useHooks();
  const index = currentCursor++;
  let hook = hooks[index] as Extract<Hook, { kind: 'ref' }> | undefined;
  if (!hook) {
    hook = { kind: 'ref', value: { current: initial } };
    hooks[index] = hook;
  }
  return hook.value;
}

export function useCallback<T extends (...args: any[]) => any>(callback: T, deps: readonly unknown[]): T {
  const hooks = useHooks();
  const index = currentCursor++;
  const hook = hooks[index] as Extract<Hook, { kind: 'callback' }> | undefined;
  if (hook && sameDeps(hook.deps, deps)) return hook.value as T;
  hooks[index] = { kind: 'callback', deps, value: callback };
  return callback;
}

export function useId(): string {
  const hooks = useHooks();
  const index = currentCursor++;
  const hook = hooks[index] as Extract<Hook, { kind: 'memo' }> | undefined;
  if (hook) return hook.value as string;
  hooks[index] = { kind: 'memo', deps: [], value: `id-${index}` };
  return `id-${index}`;
}

/* --------------------------------------------------------- test renderer */

export interface HostNode {
  $$host: true;
  type: string;
  props: AnyProps;
  children: RenderedNode[];
}
export type RenderedNode = HostNode | string;

function isClassComponent(type: any): boolean {
  return typeof type === 'function' && type.prototype && typeof type.prototype.render === 'function';
}

function renderChildren(children: any, basePath: string): any {
  if (Array.isArray(children)) {
    const out: any[] = [];
    children.forEach((child, index) => {
      const key = child && child.$$typeof === 'el' && child.props?.key !== undefined ? `k${String(child.props.key)}` : `i${index}`;
      const rendered = renderNode(child, `${basePath}/${key}`);
      if (Array.isArray(rendered)) out.push(...rendered);
      else if (rendered !== null && rendered !== undefined) out.push(rendered);
    });
    return out;
  }
  if (children === null || children === undefined || children === false || children === true) return null;
  return renderNode(children, `${basePath}/i0`);
}

function renderNode(node: any, path: string): any {
  if (node === null || node === undefined || typeof node === 'boolean') return null;
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) {
    return node.map((item, index) => renderNode(item, `${path}/${index}`)).filter(item => item !== null && item !== undefined);
  }
  if (node.$$typeof !== 'el') return null;
  const { type, props } = node;
  if (typeof type === 'string') {
    activePaths.add(path);
    const rendered = renderChildren(props.children, path);
    const children = rendered === null ? [] : Array.isArray(rendered) ? rendered.flat(Infinity) : [rendered];
    return { $$host: true, type, props: { ...props, children: undefined }, children };
  }
  if (isClassComponent(type) || typeof type === 'function') {
    activePaths.add(path);
    let hooks = instanceStore.get(path);
    if (!hooks) {
      hooks = [];
      instanceStore.set(path, hooks);
    }
    const previousHooks = currentHooks;
    const previousCursor = currentCursor;
    currentHooks = hooks;
    currentCursor = 0;
    let result: any;
    try {
      if (isClassComponent(type)) {
        try {
          const instance = new type(props);
          instance.props = props;
          instance.state = { ...(instance.state ?? {}) };
          result = instance.render();
        } catch (error) {
          if (typeof type.getDerivedStateFromError === 'function') {
            const instance = new type(props);
            instance.props = props;
            instance.state = { ...(instance.state ?? {}), ...type.getDerivedStateFromError(error) };
            result = instance.render();
          } else {
            result = { $$host: true, type: 'error-boundary-failed', props: {}, children: [String(error)] };
          }
        }
      } else {
        try {
          result = type(props);
        } catch (error) {
          result = { $$host: true, type: 'error-boundary-failed', props: {}, children: [String(error)] };
        }
      }
    } finally {
      currentHooks = previousHooks;
      currentCursor = previousCursor;
    }
    return renderNode(result, `${path}/r`);
  }
  return renderChildren(props.children, path);
}

function flushEffects(): void {
  const effects = pendingEffects;
  pendingEffects = [];
  for (const hook of effects) {
    if (!hook.pending) continue;
    const effect = hook.pending;
    hook.pending = undefined;
    if (hook.cleanup) {
      try { hook.cleanup(); } catch { /* ignore */ }
    }
    const cleanup = effect();
    hook.cleanup = typeof cleanup === 'function' ? cleanup : undefined;
  }
}

export interface TestRenderer {
  readonly tree: HostNode | null;
  rerender(): void;
}

/** Render a tree with synchronous state/effect updates (test helper). */
export function createTestRenderer(element: any): TestRenderer {
  cleanupPreviousInstances();
  instanceStore = new Map();
  pendingEffects = [];
  activePaths = new Set();
  rendering = false;
  dirty = false;
  let tree: HostNode | null = null;
  let lastElement = element;
  const doRender = (): void => {
    if (rendering) {
      dirty = true;
      return;
    }
    rendering = true;
    try {
      let passes = 0;
      do {
        dirty = false;
        activePaths = new Set();
        pendingEffects = [];
        const next = renderNode(lastElement, 'root');
        tree = next && typeof next === 'object' ? next as HostNode : null;
        // Clean up effects of components that no longer rendered in this pass.
        const keep = activePaths;
        cleanupUnmounted('', keep);
        flushEffects();
        passes += 1;
      } while (dirty && passes < 12);
    } finally {
      rendering = false;
    }
  };
  rerender = doRender;
  doRender();
  return {
    get tree() { return tree; },
    rerender: () => { doRender(); },
  };
}

/* --------------------------------------------------------- tree helpers */

export function findAll(node: any, predicate: (node: HostNode) => boolean, out: HostNode[] = []): HostNode[] {
  if (!node || typeof node !== 'object') return out;
  if (node.$$host && predicate(node)) out.push(node);
  for (const child of node.children ?? []) findAll(child, predicate, out);
  return out;
}

export function textOf(node: any): string {
  if (node === null || node === undefined) return '';
  if (typeof node === 'string') return node;
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (typeof node === 'object' && Array.isArray(node.children)) {
    return node.children.map(textOf).join('');
  }
  return '';
}

const React = {
  createElement, Fragment, Component, useState, useEffect, useMemo, useRef, useCallback, useId,
};
export default React;
