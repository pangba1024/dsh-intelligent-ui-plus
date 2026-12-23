/**
 * Pinned artifact reference tokens (`iui:art_<id>@r<N>`) and `iui` fence
 * extraction, shared by the Host bridge and the Web client.
 *
 * An inline token is only a hint: it never grants access, only selects a
 * RenderInstance within the current session/message (design §5.9).
 * Pure: no Node, DOM or storage.
 */

/** Host-generated artifact ids: `art_` + base36-ish characters. */
export const ARTIFACT_ID_PATTERN = /^art_[A-Za-z0-9]{1,64}$/;

export interface ParsedArtifactToken {
  readonly raw: string;
  readonly artifactId: string;
  /** `null` for the short form (`iui:art_x`), which resolves the primary revision. */
  readonly revision: number | null;
  readonly pinned: boolean;
  readonly canonical: string;
}

/** Format the canonical pinned reference, e.g. `iui:art_7f3a@r1`. */
export function formatPinnedRef(artifactId: string, revision: number): string {
  if (!ARTIFACT_ID_PATTERN.test(artifactId)) throw new Error(`invalid artifactId: ${artifactId}`);
  if (!Number.isInteger(revision) || revision < 1) throw new Error(`invalid revision: ${revision}`);
  return `iui:${artifactId}@r${revision}`;
}

/** Format the short hint form, e.g. `iui:art_7f3a`. */
export function formatShortRef(artifactId: string): string {
  if (!ARTIFACT_ID_PATTERN.test(artifactId)) throw new Error(`invalid artifactId: ${artifactId}`);
  return `iui:${artifactId}`;
}

const TOKEN_PATTERN = /^iui:(art_[A-Za-z0-9]{1,64})(?:@r([1-9]\d{0,5}))?$/;

/**
 * Parse one fence body as an artifact token. Returns null for malformed or
 * unknown references (`iui:art_x@r0`, prose, etc.) so callers fail closed.
 */
export function parseIuiToken(input: string): ParsedArtifactToken | null {
  const raw = input.trim();
  if (raw.length === 0) return null;
  const match = TOKEN_PATTERN.exec(raw);
  if (!match) return null;
  const artifactId = match[1]!;
  const revision = match[2] === undefined ? null : Number(match[2]);
  const pinned = revision !== null;
  return {
    raw,
    artifactId,
    revision,
    pinned,
    canonical: pinned ? formatPinnedRef(artifactId, revision) : formatShortRef(artifactId),
  };
}

export interface ExtractedIuiFence {
  /** 0-based order among iui fences in the markdown text. */
  readonly index: number;
  /** Fence body (trimmed). */
  readonly content: string;
  /** 0-based line numbers of the opening and closing fence. */
  readonly startLine: number;
  readonly endLine: number;
}

/**
 * Extract closed ```iui fences from assistant markdown. Unclosed fences
 * (still streaming) are ignored: partial previews never mount an instance.
 */
export function extractIuiFences(markdown: string): ExtractedIuiFence[] {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  const out: ExtractedIuiFence[] = [];
  let index = 0;
  for (let i = 0; i < lines.length; i++) {
    const open = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(lines[i]!);
    if (!open) continue;
    const marker = open[1]!;
    const info = open[2]!.trim();
    // Backtick info strings cannot contain backticks (CommonMark).
    if (marker[0] === '`' && info.includes('`')) continue;
    const closeRe = new RegExp(`^ {0,3}${marker[0] === '`' ? '`' : '~'}{${marker.length},}[ \\t]*$`);
    let end = -1;
    for (let j = i + 1; j < lines.length; j++) {
      if (closeRe.test(lines[j]!)) {
        end = j;
        break;
      }
    }
    if (end === -1) break; // streaming: ignore the unclosed tail
    const language = info.split(/\s+/)[0];
    if (language === 'iui') {
      out.push({
        index: index++,
        content: lines.slice(i + 1, end).join('\n').trim(),
        startLine: i,
        endLine: end,
      });
    }
    i = end;
  }
  return out;
}
