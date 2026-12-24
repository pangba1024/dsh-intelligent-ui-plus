/**
 * Safe external URL policy shared by the validator, the client Native Bridge
 * and sandbox links. Only absolute `https:` URLs without embedded credentials
 * are allowed; everything else (`javascript:`, `data:`, `http:`, userinfo) is
 * rejected before any navigation.
 */
export interface AllowedUrl {
  readonly href: string;
  readonly host: string;
}

export function parseAllowedHttpsUrl(raw: unknown): AllowedUrl | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  if (value.length === 0 || value.length > 2048) return null;
  // Reject control characters and whitespace that browsers might strip.
  if (/[\u0000-\u001f\u007f\s]/.test(value)) return null;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:') return null;
  if (parsed.username !== '' || parsed.password !== '') return null;
  if (parsed.hostname.length === 0) return null;
  return { href: parsed.href, host: parsed.host };
}
