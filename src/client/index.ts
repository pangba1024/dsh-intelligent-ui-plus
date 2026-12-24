/**
 * Browser half of dsh-intelligent-ui-plus (M1).
 *
 * Registers two DSH Web slots and nothing else:
 * - `conversation.chat.markdown.fence` keyed by `iui` (inline UI mounts),
 * - `conversation.chat.turnTail` (tail placements and Host fallbacks).
 *
 * All identity, persistence and intent validation is Host-authoritative. The
 * Widget channel stays off in v0.1 and the client never creates a widget
 * iframe when `enableWidget` is false.
 */
import { PLUGIN_NAME } from '../shared/constants';
import { IuiApi } from './api';
import { injectClientStyles } from './styles';
import { IuiFence, IuiTurnTail } from './components';
import { registerClientSlots, FENCE_LAYER_ID, TURN_TAIL_ID, type ClientSlotContext } from './register';

export const name = PLUGIN_NAME;

/** Client services required by the plugin. */
export const inject: string[] = ['slots'];
export { FENCE_LAYER_ID, TURN_TAIL_ID };

export function apply(ctx: ClientSlotContext): void {
  const api = new IuiApi();
  registerClientSlots(ctx, {
    fence: (props: any) => IuiFence({ ...props, api }),
    turnTail: (props: any) => IuiTurnTail({ ...props, api }),
    injectStyles: () => injectClientStyles(),
  });
}
