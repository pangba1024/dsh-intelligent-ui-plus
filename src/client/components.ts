/**
 * DSH Web client components: `iui` fence layer, turn-tail fallback, the
 * native widget host (state sync + confirmation bridge + M2 editor panel) and
 * the native confirmation dialog. No widget iframe is created here: v0.1
 * Preview keeps the Widget channel off (`enableWidget: false`).
 */
import * as React from 'react';
import type {
  FenceResponse, TurnTailResponse, WidgetPayload,
} from '../shared/wire';
import type { IuiApi } from './api';
import { buildViewModel } from '../components/view-model';
import { NativeRenderer, WidgetSkeleton } from '../components/react-renderer';
import { StateSync, type StateSyncSnapshot } from './state-sync';
import { NativeBridge, type ConfirmationRequest } from './bridge';
import { mountKey, mountRegistry, newMountOwner } from './mount-registry';
import { turnIdOf } from './turn';
import { EditorPanel } from './editor-ui';
import { dispatchPromptMessage } from './dispatch';
import { widgetUpdates } from './widget-updates';

const h = React.createElement;

export interface ApiProps {
  readonly api: IuiApi;
}

/* ------------------------------------------------------- confirmation UI */

export interface ConfirmDialogProps {
  readonly request: ConfirmationRequest;
  readonly onResolve: (confirmed: boolean) => void;
}

export function ConfirmDialog({ request, onResolve }: ConfirmDialogProps): any {
  const dialogRef = React.useRef<any>(null);
  const cancelRef = React.useRef<any>(null);
  const confirmRef = React.useRef<any>(null);
  React.useEffect(() => {
    const target = cancelRef.current ?? dialogRef.current;
    if (target && typeof target.focus === 'function') target.focus();
  }, []);
  const onKeyDown = (event: any) => {
    const key = String(event?.key ?? '');
    if (key === 'Escape') {
      if (typeof event.preventDefault === 'function') event.preventDefault();
      onResolve(false);
      return;
    }
    if (key === 'Tab') {
      const first = cancelRef.current;
      const last = confirmRef.current;
      if (!first || !last) return;
      const active = typeof document !== 'undefined' ? document.activeElement : null;
      if (event.shiftKey) {
        if (active === first || active === dialogRef.current) {
          if (typeof event.preventDefault === 'function') event.preventDefault();
          last.focus();
        }
      } else if (active === last) {
        if (typeof event.preventDefault === 'function') event.preventDefault();
        first.focus();
      }
    }
  };
  const titleId = 'iui-confirm-title';
  const detailId = 'iui-confirm-detail';
  return h('div', {
    className: 'iui-root iui-dialog-backdrop',
    onKeyDown,
  },
  h('div', {
    className: 'iui-dialog',
    role: 'alertdialog',
    'aria-modal': 'true',
    'aria-labelledby': titleId,
    'aria-describedby': detailId,
    tabIndex: -1,
    ref: dialogRef,
  },
  h('h2', { id: titleId }, request.title),
  h('p', null, request.message),
  h('pre', { id: detailId, className: 'iui-dialog-detail' }, request.detail),
  h('div', { className: 'iui-dialog-actions' },
    h('button', {
      type: 'button',
      className: 'iui-button iui-button--secondary',
      ref: cancelRef,
      onClick: () => onResolve(false),
    }, request.cancelLabel),
    h('button', {
      type: 'button',
      className: `iui-button iui-button--${request.kind === 'action.invoke' ? 'primary' : 'primary'}`,
      ref: confirmRef,
      onClick: () => onResolve(true),
    }, request.confirmLabel))));
}

/* ----------------------------------------------------------- widget host */

export interface WidgetContentProps {
  readonly sessionId: string;
  readonly widget: WidgetPayload;
  readonly api: IuiApi;
  /** Receives a refreshed payload after a Host mutation (edit/restore). */
  readonly onWidget?: (widget: WidgetPayload) => void;
  /** Test/host hook: open the editor panel immediately. */
  readonly initialEditing?: boolean;
  /** Optional message-level editor entry (rendered in the assistant-actions slot). */
  readonly onRequestEdit?: (widget: WidgetPayload) => void;
}

function StateBanner({ sync, snapshot }: { sync: StateSync; snapshot: StateSyncSnapshot }): any {
  if (snapshot.status === 'conflict') {
    return h('div', { className: 'iui-root iui-state-banner', role: 'alert' },
      h('span', null, 'Saved values changed elsewhere. Your edits were kept and not saved automatically.'),
      h('button', { type: 'button', className: 'iui-button iui-button--primary', onClick: () => sync.resolveConflict('retry') }, 'Retry'),
      h('button', { type: 'button', className: 'iui-button iui-button--secondary', onClick: () => sync.resolveConflict('discard') }, 'Discard changes'));
  }
  if (snapshot.status === 'error') {
    return h('div', { className: 'iui-root iui-state-banner', role: 'alert' },
      h('span', null, `Could not save changes${snapshot.error ? `: ${snapshot.error.message}` : '.'}`),
      h('button', { type: 'button', className: 'iui-button iui-button--secondary', onClick: () => sync.retry() }, 'Retry'));
  }
  return h('span', { className: 'iui-sr-only', role: 'status', 'aria-live': 'polite' },
    snapshot.status === 'syncing' ? 'Saving changes' : '');
}

export function WidgetContent({ sessionId, widget, api, onWidget, initialEditing, onRequestEdit }: WidgetContentProps): any {
  const [currentWidget, setCurrentWidget] = React.useState<WidgetPayload>(widget);
  const [editing, setEditing] = React.useState(initialEditing === true);
  React.useEffect(() => { setCurrentWidget(widget); }, [widget]);
  React.useEffect(() => widgetUpdates.subscribe(sessionId, widget.widgetId, (next) => {
    setCurrentWidget(prev => {
      if (next.widgetId !== prev.widgetId) return prev;
      // Never regress to an older revision from a late/stale response.
      if (next.revision.revision < prev.revision.revision) return prev;
      return next;
    });
  }), [sessionId, widget.widgetId]);
  const activeWidget = currentWidget.widgetId === widget.widgetId ? currentWidget : widget;
  const applyWidget = React.useCallback((next: WidgetPayload) => {
    setCurrentWidget(next);
    onWidget?.(next);
  }, [onWidget]);
  const sync = React.useMemo(() => new StateSync({
    sessionId,
    artifactId: activeWidget.artifact.id,
    widgetId: activeWidget.widgetId,
    initialState: undefined,
    initialBusiness: activeWidget.state,
    transport: { patch: (request) => api.statePatch(request) },
  }), [api, sessionId, activeWidget.artifact.id, activeWidget.widgetId]);
  const [snapshot, setSnapshot] = React.useState<StateSyncSnapshot>(() => sync.snapshot);
  const [pendingConfirm, setPendingConfirm] = React.useState<ConfirmationRequest | null>(null);
  const pendingResolve = React.useRef<((confirmed: boolean) => void) | null>(null);
  const [notice, setNotice] = React.useState<string | null>(null);

  React.useEffect(() => {
    setSnapshot(sync.snapshot);
    const unsubscribe = sync.subscribe(() => setSnapshot(sync.snapshot));
    return () => { unsubscribe(); };
  }, [sync]);
  React.useEffect(() => () => { sync.dispose(); }, [sync]);
  React.useEffect(() => {
    if (activeWidget.state) sync.applyServerBucket(activeWidget.state);
  }, [sync, activeWidget.state]);

  const confirm = React.useCallback((request: ConfirmationRequest) => new Promise<boolean>((resolve) => {
    pendingResolve.current = resolve;
    setPendingConfirm(request);
  }), []);
  const resolveConfirm = React.useCallback((confirmed: boolean) => {
    const resolve = pendingResolve.current;
    pendingResolve.current = null;
    setPendingConfirm(null);
    if (resolve) resolve(confirmed);
  }, []);

  const bridge = React.useMemo(() => new NativeBridge({
    sessionId,
    artifactId: activeWidget.artifact.id,
    widgetId: activeWidget.widgetId,
    sendIntent: (request) => api.intent(request),
    confirm,
  }), [api, sessionId, activeWidget.artifact.id, activeWidget.widgetId, confirm]);

  const view = React.useMemo(() => buildViewModel(activeWidget.program, {
    state: snapshot.values,
    dataRefs: activeWidget.dataRefs,
  }), [activeWidget.program, activeWidget.dataRefs, snapshot.values]);

  // Native confirmation for an outbound edit request (same dialog as prompts).
  const confirmSend = React.useCallback((text: string, label: string) => confirm({
    kind: 'prompt.send',
    title: 'Send edit request to the model?',
    message: 'This will send the following message as a new user message.',
    detail: text,
    confirmLabel: label,
    cancelLabel: 'Cancel',
  }), [confirm]);
  const sendMessage = React.useCallback((text: string) => dispatchPromptMessage(api, sessionId, activeWidget.widgetId, activeWidget.artifact.id, text), [api, sessionId, activeWidget.widgetId, activeWidget.artifact.id]);

  const onPrompt = React.useCallback((text: string, label?: string) => {
    setNotice(null);
    void bridge.promptSend(text, label).then((result) => {
      if (!result.ok) setNotice(result.error.message);
    });
  }, [bridge]);

  const onOpenLink = React.useCallback((url: string) => {
    setNotice(null);
    void bridge.openLink(url).then((result) => {
      if (!result.ok) setNotice(result.error.message);
    });
  }, [bridge]);

  const interactions = {
    state: snapshot.values,
    busy: pendingConfirm !== null,
    onChange: (name: string, value: unknown) => {
      sync.set(name, value);
    },
    onPrompt,
    onOpenLink,
  };

  const noticeNode = notice
    ? h('div', { className: 'iui-root iui-state-banner', role: 'alert' },
      h('span', null, notice),
      h('button', { type: 'button', className: 'iui-button iui-button--ghost', onClick: () => setNotice(null) }, 'Dismiss'))
    : null;
  const banner = h(StateBanner, { sync, snapshot });

  const editorToggle = h('button', {
    type: 'button',
    className: 'iui-button iui-button--ghost iui-edit-toggle',
    'aria-pressed': editing ? 'true' : 'false',
    onClick: () => setEditing(current => !current),
  }, editing ? 'Close editor' : 'Edit');
  const messageEditButton = onRequestEdit
    ? h('button', {
      type: 'button',
      className: 'iui-button iui-button--ghost iui-export-menu',
      'aria-label': `Edit artifact ${activeWidget.artifact.id} from message`,
      onClick: () => onRequestEdit(activeWidget),
    }, 'Edit')
    : null;

  return h('div', { className: 'iui-root', 'data-iui-widget-host': activeWidget.widgetId },
    banner,
    noticeNode,
    editing
      ? h(EditorPanel, {
        sessionId, widget: activeWidget, api, onWidget: applyWidget, confirmSend, sendMessage,
        onClose: () => setEditing(false),
      })
      : null,
    h('div', { className: 'iui-widget-toolbar' }, messageEditButton, editorToggle),
    view.root
      ? h(NativeRenderer, { node: view.root, widgetId: activeWidget.widgetId, interactions })
      : h('div', { className: 'iui-empty', role: 'status' }, 'This view has no content.'),
    pendingConfirm
      ? h(ConfirmDialog, { request: pendingConfirm, onResolve: resolveConfirm })
      : null);
}

export interface WidgetHostProps {
  readonly sessionId: string;
  readonly widget: WidgetPayload;
  readonly api: IuiApi;
  /** Optional message-level editor entry (assistant-actions slot): toggles the editor panel. */
  readonly onRequestEdit?: (widget: WidgetPayload) => void;
}

/**
 * Claims ownership of `(sessionId, widgetId)` for this mount. If another mount
 * already owns it, renders a pointer note; takes over when the owner unmounts.
 */
export function WidgetHost({ sessionId, widget, api, onRequestEdit }: WidgetHostProps): any {
  const [owner] = React.useState(newMountOwner);
  const [claimed, setClaimed] = React.useState<boolean | null>(null);
  const key = mountKey(sessionId, widget.widgetId);
  React.useEffect(() => {
    const attempt = () => {
      setClaimed(mountRegistry.tryClaim(key, owner));
    };
    attempt();
    const unsubscribe = mountRegistry.subscribe(attempt);
    return () => {
      unsubscribe();
      mountRegistry.release(key, owner);
    };
  }, [key, owner]);

  if (claimed === null) {
    return h('div', { className: 'iui-root' }, h(WidgetSkeleton));
  }
  if (!claimed) {
    return h('div', { className: 'iui-root iui-pointer', role: 'note', 'data-iui-pointer': widget.widgetId },
      'This UI is already displayed above.');
  }
  return h(WidgetContent, { sessionId, widget, api, ...(onRequestEdit ? { onRequestEdit } : {}) });
}

/* -------------------------------------------------------------- fence slot */

export interface FenceProps {
  readonly lang?: string;
  readonly code?: string;
  readonly streaming?: boolean;
  readonly children?: any;
  readonly sessionId?: string;
  readonly api: IuiApi;
}

function fallbackBlock(code: unknown, children?: any): any {
  if (children !== undefined && children !== null) return children;
  return h('pre', { className: 'iui-root iui-fallback-text' }, String(code ?? ''));
}

/** `conversation.chat.markdown.fence` layer for the `iui` language. */
export function IuiFence(props: FenceProps): any {
  const { lang, code, streaming, children, sessionId, api } = props;
  const content = typeof code === 'string' ? code : '';
  const [result, setResult] = React.useState<FenceResponse | null>(null);
  const [failed, setFailed] = React.useState(false);

  React.useEffect(() => {
    setResult(null);
    setFailed(false);
    if (streaming || !sessionId || (lang !== undefined && lang !== 'iui')) return;
    let cancelled = false;
    api.fence(sessionId, content).then((response) => {
      if (cancelled) return;
      if (response.widget) widgetUpdates.publish(sessionId, response.widget);
      setResult(response);
    }).catch(() => {
      if (!cancelled) setFailed(true);
    });
    return () => { cancelled = true; };
  }, [api, sessionId, content, streaming, lang]);

  if (lang !== undefined && lang !== 'iui') return fallbackBlock(code, children);
  // While the surrounding document streams, keep the plain code block; only a
  // final fence can mount a persisted UI.
  if (streaming) return fallbackBlock(code, children);
  if (!sessionId || failed) return fallbackBlock(code, children);
  if (!result) return fallbackBlock(code, children);
  if (result.kind === 'disabled' || result.kind === 'invalid-token' || result.kind === 'unavailable') {
    return fallbackBlock(code, children);
  }
  if (result.kind === 'hint') {
    return h('div', { className: 'iui-root iui-pointer', role: 'note' },
      'UI is displayed at the end of this turn.');
  }
  if (result.widget) {
    return h(WidgetHost, { sessionId, widget: result.widget, api });
  }
  return fallbackBlock(code, children);
}

/* ---------------------------------------------------------- turn-tail slot */

export interface TurnTailProps {
  readonly turn?: unknown;
  readonly sessionId?: string;
  readonly api: IuiApi;
}

/** `conversation.chat.turnTail` entry: mounts tail placements and fallbacks. */
export function IuiTurnTail(props: TurnTailProps): any {
  const { turn, sessionId, api } = props;
  const turnId = turnIdOf(turn);
  const [response, setResponse] = React.useState<TurnTailResponse | null>(null);

  React.useEffect(() => {
    setResponse(null);
    if (!sessionId || !turnId) return;
    let cancelled = false;
    api.turnTail(sessionId, turnId).then((result) => {
      if (cancelled) return;
      for (const entry of result.entries) {
        if (entry.widget) widgetUpdates.publish(sessionId, entry.widget);
      }
      setResponse(result);
    }).catch(() => {
      if (!cancelled) setResponse(null);
    });
    return () => { cancelled = true; };
  }, [api, sessionId, turnId]);

  if (!sessionId || !turnId || !response || response.entries.length === 0) return null;
  // An inline artifact already mounted by its `iui` fence stays in the message
  // body; the turn tail must not re-present it (only a short pointer is shown
  // by the fence itself on duplicates). `already-mounted` entries whose first
  // mount was the turn tail (tail/document placements and fallbacks) still
  // render so reopening/collapsing keeps them visible.
  const entries = response.entries.filter(entry =>
    !(entry.kind === 'already-mounted' && entry.mount === 'fence'));
  if (entries.length === 0) return null;
  const nodes: any[] = [];
  for (const entry of entries) {
    if (!entry.widget) continue;
    nodes.push(h(WidgetHost, {
      key: `${entry.widgetId}:${entry.kind}`,
      sessionId,
      widget: entry.widget,
      api,
    }));
  }
  return nodes.length > 0 ? h('div', { className: 'iui-turn-tail' }, ...nodes) : null;
}
