/**
 * Pure slot-registration logic for the DSH Web client. Kept free of React so
 * it can be unit tested in Node; `index.ts` binds the real components.
 */
import { FENCE_KEY, PACKAGE_NAME } from '../shared/constants';

export const FENCE_LAYER_ID = `${PACKAGE_NAME}/fence/${FENCE_KEY}`;
export const TURN_TAIL_ID = `${PACKAGE_NAME}/turn-tail`;

export interface ClientSlotContext {
  slots: {
    inject(name: string, callback: () => unknown): unknown;
    register(options: Record<string, unknown>, component: (props: any) => any): unknown;
  };
  effect?(callback: () => unknown, label?: string): unknown;
}

export interface ClientSlotBindings {
  readonly fence: (props: any) => any;
  readonly turnTail: (props: any) => any;
  /** Injects styles once; returns a cleanup function. */
  readonly injectStyles: () => () => void;
}

export function registerClientSlots(ctx: ClientSlotContext, bindings: ClientSlotBindings): void {
  const removeStyles = bindings.injectStyles();
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => removeStyles, 'iui-plus: client styles');
  }
  ctx.slots.inject('conversation.chat.markdown.fence', () => ctx.slots.register({
    name: 'conversation.chat.markdown.fence',
    key: FENCE_KEY,
    id: FENCE_LAYER_ID,
  }, bindings.fence));
  ctx.slots.inject('conversation.chat.turnTail', () => ctx.slots.register({
    name: 'conversation.chat.turnTail',
    id: TURN_TAIL_ID,
    order: 40,
    label: 'Intelligent UI+',
  }, bindings.turnTail));
}
