/**
 * Client-side broadcast of refreshed widget payloads, keyed by
 * `(sessionId, widgetId)`.
 *
 * A model edit (`ui_edit`) or a Host-side restore changes the artifact head
 * while the mounted widget keeps the same `widgetId`. The refreshed payload
 * arrives on a later fence/turnTail resolution (e.g. the new assistant message
 * pins the new revision, or turnTail falls back to the repointed instance).
 * Publishing it lets the existing mount update in place instead of keeping a
 * stale revision rendered. Presentation only: the Host stays authoritative,
 * and older revisions are never allowed to replace a newer payload.
 */
import type { WidgetPayload } from '../shared/wire';
import { mountKey } from './mount-registry';

export type WidgetListener = (widget: WidgetPayload) => void;

export class WidgetUpdateRegistry {
  private readonly listeners = new Map<string, Set<WidgetListener>>();

  subscribe(sessionId: string, widgetId: string, listener: WidgetListener): () => void {
    const key = mountKey(sessionId, widgetId);
    let set = this.listeners.get(key);
    if (!set) {
      set = new Set();
      this.listeners.set(key, set);
    }
    set.add(listener);
    return () => {
      const current = this.listeners.get(key);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) this.listeners.delete(key);
    };
  }

  /** Deliver a Host-provided payload to every mount of `(sessionId, widgetId)`. */
  publish(sessionId: string, widget: WidgetPayload): void {
    const set = this.listeners.get(mountKey(sessionId, widget.widgetId));
    if (!set) return;
    for (const listener of [...set]) {
      try {
        listener(widget);
      } catch {
        // One failing mount must not block refreshes for the others.
      }
    }
  }

  clear(): void {
    this.listeners.clear();
  }
}

export const widgetUpdates = new WidgetUpdateRegistry();
