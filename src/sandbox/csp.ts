/**
 * Sandbox policy constants for the opt-in Widget channel (v0.1 default off).
 *
 * The iframe gets `sandbox="allow-scripts"` only: opaque origin, no forms, no
 * same-origin access, no top navigation, no popups, no downloads. CSP asset
 * origins come only from Host manifest/config, never from model output.
 */

export const WIDGET_SANDBOX = 'allow-scripts' as const;
export const FORBIDDEN_SANDBOX_TOKENS = [
  'allow-same-origin', 'allow-forms', 'allow-top-navigation', 'allow-top-navigation-by-user-activation',
  'allow-popups', 'allow-popups-to-escape-sandbox', 'allow-downloads', 'allow-modals', 'allow-pointer-lock',
] as const;

export interface WidgetCspOptions {
  /** Extra https origins allowed for script/style/img/font (from Host config). */
  readonly assetOrigins?: readonly string[];
  /** Extra https origins allowed for connect-src (empty means no network). */
  readonly connectOrigins?: readonly string[];
  /** Default true: inline scripts are required for the handshake and widget code. */
  readonly allowInlineScript?: boolean;
  /** Default true: widget CSS is inline. */
  readonly allowInlineStyle?: boolean;
}

/** Validate and normalize one origin to scheme://host[:port]; only https is allowed. */
export function normalizeAssetOrigin(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  if (value.length === 0 || value.length > 256 || /[\u0000-\u001f\u007f\s]/.test(value)) return null;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:') return null;
  if (parsed.username !== '' || parsed.password !== '') return null;
  if (parsed.pathname !== '/' && parsed.pathname !== '') return null;
  if (parsed.search !== '' || parsed.hash !== '') return null;
  return parsed.origin;
}

function normalizeOrigins(input: readonly string[] | undefined): string[] {
  const out: string[] = [];
  for (const item of input ?? []) {
    const origin = normalizeAssetOrigin(item);
    if (origin && !out.includes(origin)) out.push(origin);
  }
  return out;
}

/** Build the iframe CSP. `default-src 'none'` and `frame-ancestors 'none'` are fixed. */
export function buildWidgetCsp(options: WidgetCspOptions = {}): string {
  const assets = normalizeOrigins(options.assetOrigins);
  const assetSuffix = assets.length > 0 ? ` ${assets.join(' ')}` : '';
  const allowInlineScript = options.allowInlineScript !== false ? "'unsafe-inline'" : "'none'";
  const allowInlineStyle = options.allowInlineStyle !== false ? "'unsafe-inline'" : "'none'";
  const connect = normalizeOrigins(options.connectOrigins);
  const connectValue = connect.length > 0 ? connect.join(' ') : "'none'";
  const script = assets.length > 0 ? `${allowInlineScript}${assetSuffix}` : allowInlineScript;
  const style = assets.length > 0 ? `${allowInlineStyle}${assetSuffix}` : allowInlineStyle;
  const img = `data: blob:${assetSuffix}`;
  const font = assets.length > 0 ? assets.join(' ') : "'none'";
  return [
    "default-src 'none'",
    `script-src ${script}`,
    `style-src ${style}`,
    `img-src ${img}`,
    `font-src ${font}`,
    `connect-src ${connectValue}`,
    "form-action 'none'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
  ].join('; ');
}

/** Check that a candidate sandbox attribute string has exactly the allowed token. */
export function isAllowedSandbox(sandbox: string): boolean {
  return sandbox === WIDGET_SANDBOX;
}
