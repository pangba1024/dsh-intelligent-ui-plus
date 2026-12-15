/**
 * Host half of dsh-intelligent-ui-plus.
 *
 * M0 scaffold: the plugin row and configuration schema are in place. Tool
 * registration, OpenUI Lang parsing, artifact storage and system-prompt
 * guidance land in M1.
 */
import Schema from '@deepseek-ai/schemastery';
import { PLUGIN_NAME } from './shared/constants';

export const name = PLUGIN_NAME;

/** Host services required by the plugin. Empty until M1 tools are registered. */
export const inject: string[] = [];

export const Config = Schema.object({
  enabled: Schema.boolean()
    .default(true)
    .description('Enable Intelligent UI+ for new sessions.'),
  inline: Schema.boolean()
    .default(true)
    .description('Allow inline artifacts (`iui` fences) in ordinary answers.'),
});

/**
 * @param _ctx DSH plugin context (tools, systemPrompt, webServer in later milestones).
 * @param _config Resolved plugin configuration.
 */
export function apply(_ctx: unknown, _config: { enabled?: boolean; inline?: boolean } = {}): void {
  // M0: no side effects yet. Register tools, parser and artifact routes here.
}
