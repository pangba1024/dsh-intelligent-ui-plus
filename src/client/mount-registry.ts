/**
 * Tracks which browser mounts currently own a `(sessionId, widgetId)`.
 *
 * DSH's fence slot is session-scoped and a fence can mount before/after the
 * turn tail in any order. The first claimant renders the widget; duplicates
 * show a pointer (or take over after the first mount unmounts, e.g. collapse
 * reopen or remount). This is presentation bookkeeping only — identity and
 * state isolation stay Host-authoritative.
 */
export type MountListener = () => void;

let ownerCounter = 0;

export function newMountOwner(): string {
  ownerCounter += 1;
  return `m${ownerCounter}`;
}

export function mountKey(sessionId: string, widgetId: string): string {
  return `${sessionId}:${widgetId}`;
}

export class MountRegistry {
  private readonly owners = new Map<string, Set<string>>();
  private readonly listeners = new Set<MountListener>();

  /** Claim ownership; returns false when another active owner holds the key. */
  tryClaim(key: string, owner: string): boolean {
    const current = this.owners.get(key);
    if (!current || current.size === 0) {
      this.owners.set(key, new Set([owner]));
      this.notify();
      return true;
    }
    if (current.has(owner)) return true;
    return false;
  }

  /** Release one owner; when the last owner leaves, notify waiters. */
  release(key: string, owner: string): void {
    const current = this.owners.get(key);
    if (!current || !current.has(owner)) return;
    current.delete(owner);
    if (current.size === 0) {
      this.owners.delete(key);
      this.notify();
    }
  }

  isMounted(key: string): boolean {
    const current = this.owners.get(key);
    return Boolean(current && current.size > 0);
  }

  ownersOf(key: string): readonly string[] {
    return [...(this.owners.get(key) ?? [])];
  }

  subscribe(listener: MountListener): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  clear(): void {
    if (this.owners.size === 0) return;
    this.owners.clear();
    this.notify();
  }

  private notify(): void {
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch {
        // A listener failure must not break other mounts.
      }
    }
  }
}

export const mountRegistry = new MountRegistry();
