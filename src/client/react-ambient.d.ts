/**
 * Ambient React 19 declarations for the client bundle.
 *
 * DSH Web seeds `react` / `react-dom` as platform modules; the repository does
 * not install React locally (no devDependency added). These declarations cover
 * only the APIs the renderer uses so typechecking stays strict without pulling
 * a package in.
 */
declare module 'react' {
  export type ReactNode = any;
  export type Key = string | number;
  export interface CSSProperties {
    [property: string]: string | number | undefined;
  }
  export type FC<P = Record<string, unknown>> = (props: P) => ReactNode;
  export interface FunctionComponent<P = Record<string, unknown>> {
    (props: P): ReactNode;
  }
  export interface ComponentClass<P = Record<string, unknown>, S = Record<string, unknown>> {
    new (props: P): Component<P, S>;
  }
  export class Component<P = Record<string, unknown>, S = Record<string, unknown>> {
    props: P;
    state: S;
    constructor(props: P);
    setState(state: Partial<S> | ((prev: S, props: P) => Partial<S> | null)): void;
    render(): ReactNode;
    componentDidCatch?(error: unknown, info: unknown): void;
  }
  export const Fragment: unique symbol;
  export function createElement(type: any, props?: any, ...children: any[]): any;
  export function useState<S>(initial: S | (() => S)): [S, (value: S | ((prev: S) => S)) => void];
  export function useEffect(effect: () => void | (() => void), deps?: readonly unknown[]): void;
  export function useMemo<T>(factory: () => T, deps: readonly unknown[]): T;
  export function useRef<T>(initial: T): { current: T };
  export function useCallback<T extends (...args: any[]) => any>(callback: T, deps: readonly unknown[]): T;
  export function useId(): string;
  const React: {
    createElement: typeof createElement;
    Fragment: typeof Fragment;
    Component: typeof Component;
    useState: typeof useState;
    useEffect: typeof useEffect;
    useMemo: typeof useMemo;
    useRef: typeof useRef;
    useCallback: typeof useCallback;
    useId: typeof useId;
  };
  export default React;
}
