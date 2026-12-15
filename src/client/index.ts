/**
 * Browser half of dsh-intelligent-ui-plus.
 *
 * M0 scaffold: the client plugin loads in DSH Web. Turn-tail cards, the
 * `iui` fence layer, the editor and the sandboxed widget bridge land in M1.
 */
import { PLUGIN_NAME } from '../shared/constants';

export const name = PLUGIN_NAME;

/** Client services required by the plugin. Empty until M1 slots are registered. */
export const inject: string[] = [];

export function apply(_ctx: unknown): void {
  // M0: no side effects yet. Register slots and styles here.
}
