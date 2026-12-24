/** Shared plugin configuration defaults (Host resolves, Client may receive public subset). */
import { LIMITS } from '../core/limits';

export interface IuiPluginConfig {
  readonly enabled: boolean;
  readonly inline: boolean;
  /**
   * Widget channel switch. v0.1 Preview defaults to `false` and never registers
   * or exposes `ui_widget` until the security gates pass; config keeps the
   * field so deployments can prepare for M2.
   */
  readonly enableWidget: boolean;
  /** Host allowlist of tool names whose results may become read-only DataRefs. */
  readonly dataRefTools: readonly string[];
  readonly dataRefTtlMs: number;
  /** Override SQLite path (tests / isolated deployments); default under DSH_HOME. */
  readonly storagePath?: string;
  readonly maxArtifactsPerTurn: number;
  readonly maxInlineArtifactsPerTurn: number;
  /** Native bridge limits. */
  readonly maxPromptChars: number;
  readonly maxActionsPerWindow: number;
  readonly rateLimitWindowMs: number;
}

export const DEFAULT_IUI_CONFIG: IuiPluginConfig = Object.freeze({
  enabled: true,
  inline: true,
  enableWidget: false,
  dataRefTools: Object.freeze([]),
  dataRefTtlMs: 30 * 60 * 1000,
  maxArtifactsPerTurn: LIMITS.maxArtifactsPerTurn,
  maxInlineArtifactsPerTurn: LIMITS.maxInlineArtifactsPerTurn,
  maxPromptChars: 4000,
  maxActionsPerWindow: 10,
  rateLimitWindowMs: 60 * 1000,
});

export function resolveIuiConfig(input: Partial<IuiPluginConfig> = {}): IuiPluginConfig {
  const dataRefTools = Array.isArray(input.dataRefTools)
    ? input.dataRefTools.filter((name): name is string => typeof name === 'string' && /^[A-Za-z0-9_.:-]{1,80}$/.test(name))
    : [];
  const positiveInt = (value: unknown, fallback: number, max: number): number =>
    typeof value === 'number' && Number.isInteger(value) && value > 0 ? Math.min(value, max) : fallback;
  return {
    enabled: input.enabled ?? DEFAULT_IUI_CONFIG.enabled,
    inline: input.inline ?? DEFAULT_IUI_CONFIG.inline,
    // Fail closed: only an explicit boolean true opts in.
    enableWidget: input.enableWidget === true,
    dataRefTools,
    dataRefTtlMs: positiveInt(input.dataRefTtlMs, DEFAULT_IUI_CONFIG.dataRefTtlMs, 24 * 60 * 60 * 1000),
    ...(typeof input.storagePath === 'string' && input.storagePath.length > 0 ? { storagePath: input.storagePath } : {}),
    maxArtifactsPerTurn: positiveInt(input.maxArtifactsPerTurn, DEFAULT_IUI_CONFIG.maxArtifactsPerTurn, LIMITS.maxArtifactsPerTurn),
    maxInlineArtifactsPerTurn: positiveInt(input.maxInlineArtifactsPerTurn, DEFAULT_IUI_CONFIG.maxInlineArtifactsPerTurn, LIMITS.maxInlineArtifactsPerTurn),
    maxPromptChars: positiveInt(input.maxPromptChars, DEFAULT_IUI_CONFIG.maxPromptChars, 8000),
    maxActionsPerWindow: positiveInt(input.maxActionsPerWindow, DEFAULT_IUI_CONFIG.maxActionsPerWindow, 100),
    rateLimitWindowMs: positiveInt(input.rateLimitWindowMs, DEFAULT_IUI_CONFIG.rateLimitWindowMs, 10 * 60 * 1000),
  };
}

/** Public subset sent to the browser client. `enableWidget` is always false in v0.1. */
export interface ClientUiConfig {
  readonly plugin: 'intelligent-ui-plus';
  readonly version: string;
  readonly enabled: boolean;
  readonly inline: boolean;
  readonly enableWidget: false;
}

export const PUBLIC_CLIENT_CONFIG: Omit<ClientUiConfig, 'enabled' | 'inline'> = Object.freeze({
  plugin: 'intelligent-ui-plus',
  version: '0.1.0',
  enableWidget: false as const,
});
