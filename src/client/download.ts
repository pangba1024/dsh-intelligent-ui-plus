/**
 * Browser download helper for local exports (HTML/JSON/Markdown files generated
 * by the Host). Uses a blob URL + temporary anchor click; no network, no
 * server round trip. Injectable document for tests.
 */
export interface DownloadDocumentLike {
  createElement(tag: string): {
    href?: string;
    download?: string;
    style?: Record<string, string>;
    click?(): void;
    remove?(): void;
  };
  body?: { appendChild(node: unknown): void } | null;
}

export interface DownloadEnvironment {
  readonly doc?: DownloadDocumentLike;
  readonly createObjectURL?: (blob: Blob) => string;
  readonly revokeObjectURL?: (url: string) => void;
  readonly BlobImpl?: typeof Blob;
}

/** Trigger a local file download; returns false when the environment cannot download. */
export function downloadTextFile(filename: string, mime: string, content: string, env: DownloadEnvironment = {}): boolean {
  const doc = env.doc ?? (typeof document === 'undefined' ? undefined : document as unknown as DownloadDocumentLike);
  const BlobImpl = env.BlobImpl ?? (typeof Blob === 'undefined' ? undefined : Blob);
  const createUrl = env.createObjectURL ?? (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function' ? URL.createObjectURL.bind(URL) : undefined);
  const revokeUrl = env.revokeObjectURL ?? (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function' ? URL.revokeObjectURL.bind(URL) : undefined);
  if (!doc || !BlobImpl || !createUrl || !doc.body) return false;
  let url: string | null = null;
  try {
    const blob = new BlobImpl([content], { type: mime });
    url = createUrl(blob);
    const anchor = doc.createElement('a');
    anchor.href = url;
    anchor.download = filename;
    anchor.style = { display: 'none' };
    doc.body.appendChild(anchor);
    anchor.click?.();
    anchor.remove?.();
    return true;
  } catch {
    return false;
  } finally {
    if (url && revokeUrl) {
      try { revokeUrl(url); } catch { /* ignore */ }
    }
  }
}
