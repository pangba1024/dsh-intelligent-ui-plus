/**
 * Client editor UI (design §11.8): block selection, zero-model structure
 * operations, instruction-driven model edits (sent through the native
 * confirmation bridge as a user message carrying an `<iui-edit>` envelope),
 * revision history with diff/restore/fork, and local export downloads.
 *
 * All authority stays Host-side: every action is a Host route; this module
 * only builds requests and renders state. No iframe, no model HTML/JS.
 */
import * as React from 'react';
import type {
  DiffResponse, ExportResponseItem, RevisionListItem, RevisionMutationResult, WidgetPayload, WireError,
} from '../shared/wire';
import type { IuiApi } from './api';
import {
  EXPORT_FORMATS, composeEditUserMessage, listBlocks, newEditRequestId, planDelete, planDuplicate,
  planEditEnvelope, planMoveSibling, reconcileSelection, revisionSummary, toggleSelection,
} from './editor';
import { downloadTextFile } from './download';

const h = React.createElement;

export interface EditorProps {
  readonly sessionId: string;
  readonly widget: WidgetPayload;
  readonly api: IuiApi;
  /** Called after a Host mutation produced a refreshed widget payload. */
  readonly onWidget: (widget: WidgetPayload) => void;
  /** Native confirmation for outbound text (shares the widget's ConfirmDialog). */
  readonly confirmSend: (text: string, label: string) => Promise<boolean>;
  /** Send an already-confirmed user message to the session (Host dispatch). */
  readonly sendMessage: (text: string) => Promise<{ readonly ok: boolean; readonly error?: WireError }>;
}

export interface EditorPanelProps extends EditorProps {
  readonly onClose: () => void;
}

function errorText(result: { readonly error?: WireError }): string {
  return result.error ? `${result.error.code}: ${result.error.message}` : 'Action failed';
}

function formatExport(res: ExportResponseItem): string {
  return res.content;
}

export function EditorPanel(props: EditorProps & { readonly revision?: number; readonly onClose?: () => void }): any {
  const { sessionId, widget, api, onWidget, confirmSend, sendMessage } = props;
  const [selected, setSelected] = React.useState<string[]>([]);
  const [instruction, setInstruction] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const [notice, setNotice] = React.useState<string | null>(null);
  const [showHistory, setShowHistory] = React.useState(false);
  const [revisions, setRevisions] = React.useState<RevisionListItem[] | null>(null);
  const [diff, setDiff] = React.useState<DiffResponse | null>(null);
  const [pendingConflict, setPendingConflict] = React.useState<string | null>(null);

  const program = widget.program;
  const revision = widget.revision.revision;
  const blocks = React.useMemo(() => listBlocks(program), [program]);

  React.useEffect(() => {
    // A new revision (or program replacement) drops stale selections.
    setSelected(current => {
      const next = reconcileSelection(current, program);
      return next.length === current.length && next.every((id, index) => id === current[index]) ? current : next;
    });
  }, [program]);

  const applyResult = React.useCallback((result: RevisionMutationResult, okText: string) => {
    if (!result.ok) {
      setNotice(errorText(result));
      if (result.error.code === 'REVISION_CONFLICT') {
        setPendingConflict('This artifact has a newer version. Reload the latest revision before editing.');
      }
      return false;
    }
    setNotice(okText);
    setPendingConflict(null);
    if (result.widget) onWidget(result.widget);
    return true;
  }, [onWidget]);

  const runStructure = React.useCallback((operations: unknown[], okText: string) => {
    if (busy) return;
    setBusy(true);
    setNotice(null);
    void api.structure({
      sessionId, artifactId: widget.artifact.id, baseRevision: revision,
      requestId: newEditRequestId(),
      operations,
    }).then((result) => {
      setBusy(false);
      const after = applyResult(result, okText);
      if (after && result.ok) {
        const next = result.widget ?? widget;
        setSelected(current => reconcileSelection(current, next.program));
      }
      if (!after && result.ok === false && result.error.code === 'REVISION_CONFLICT' && result.currentHead !== undefined) {
        setPendingConflict(`This artifact has a newer version (revision ${result.currentHead}). Reload the latest revision before editing.`);
      }
    }).catch((error) => {
      setBusy(false);
      setNotice(error instanceof Error ? error.message : 'Edit failed');
    });
  }, [api, applyResult, busy, revision, sessionId, widget]);

  const moveBlock = React.useCallback((nodeId: string, currentIndex: number, delta: number) => {
    const target = currentIndex + delta;
    if (target < 0 || target >= blocks.length) return;
    const plan = planMoveSibling(program, nodeId, target);
    if (plan) runStructure([plan], delta < 0 ? 'Moved block up.' : 'Moved block down.');
  }, [blocks.length, program, runStructure]);

  const onBlockKeyDown = React.useCallback((event: any, block: { nodeId: string; index: number }) => {
    const key = String(event?.key ?? '');
    if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(key)) return;
    if (event && typeof event.preventDefault === 'function') event.preventDefault();
    const target = key === 'ArrowUp' ? block.index - 1
      : key === 'ArrowDown' ? block.index + 1
        : key === 'Home' ? 0 : blocks.length - 1;
    if (target < 0 || target >= blocks.length || target === block.index) return;
    const plan = planMoveSibling(program, block.nodeId, target);
    if (plan) runStructure([plan], 'Reordered block.');
  }, [blocks.length, program, runStructure]);

  const sendEdit = React.useCallback(() => {
    const text = instruction.trim();
    if (text.length === 0 && selected.length === 0) return;
    if (text.length > 2000) { setNotice('Instruction is too long (max 2000 characters).'); return; }
    if (selected.length === 0) { setNotice('Select at least one block to edit, or use the whole-page note.'); return; }
    const envelope = planEditEnvelope(program, widget.artifact.id, revision, selected, text, { requestId: newEditRequestId(), title: widget.artifact.title });
    const message = composeEditUserMessage(envelope, text, null);
    setBusy(true);
    setNotice(null);
    void confirmSend(message, 'Send edit request').then((confirmed) => {
      if (!confirmed) { setBusy(false); return; }
      return sendMessage(message).then((result) => {
        setBusy(false);
        if (result.ok) {
          setNotice('Edit request sent to the model.');
          setInstruction('');
          setSelected([]);
        } else {
          setNotice(result.error ? errorText(result) : 'Could not send the edit request.');
        }
      });
    }).catch((error) => {
      setBusy(false);
      setNotice(error instanceof Error ? error.message : 'Could not send the edit request.');
    });
  }, [confirmSend, instruction, program, revision, selected, sendMessage, widget.artifact.id, widget.artifact.title]);

  const loadHistory = React.useCallback(() => {
    setShowHistory(true);
    setDiff(null);
    void api.revisions(sessionId, widget.artifact.id).then((response) => {
      setRevisions(response.revisions ? [...response.revisions] : []);
    }).catch(() => setRevisions(null));
  }, [api, sessionId, widget.artifact.id]);

  const showDiff = React.useCallback((from: number, to: number) => {
    void api.diff(sessionId, widget.artifact.id, from, to).then((response) => setDiff(response)).catch(() => setDiff(null));
  }, [api, sessionId, widget.artifact.id]);

  const restoreTo = React.useCallback((from: number) => {
    if (busy) return;
    setBusy(true);
    setNotice(null);
    void api.restore({ sessionId, artifactId: widget.artifact.id, baseRevision: revision, restoreFrom: from, requestId: newEditRequestId() }).then((result) => {
      setBusy(false);
      if (applyResult(result, `Restored revision ${from} as the new current revision.`)) loadHistory();
    }).catch((error) => {
      setBusy(false);
      setNotice(error instanceof Error ? error.message : 'Restore failed');
    });
  }, [api, applyResult, busy, loadHistory, revision, sessionId, widget.artifact.id]);

  const forkFrom = React.useCallback((from: number) => {
    if (busy) return;
    setBusy(true);
    setNotice(null);
    void api.fork({ sessionId, artifactId: widget.artifact.id, sourceRevision: from, requestId: newEditRequestId() }).then((result) => {
      setBusy(false);
      if (result.ok) {
        setNotice(`Forked a new artifact from revision ${from}: ${result.artifactId} (revision 1). The original artifact is unchanged.`);
      } else {
        setNotice(errorText(result));
      }
    }).catch((error) => {
      setBusy(false);
      setNotice(error instanceof Error ? error.message : 'Fork failed');
    });
  }, [api, busy, sessionId, widget.artifact.id]);

  const exportAs = React.useCallback((format: 'html' | 'json' | 'markdown') => {
    if (busy) return;
    setBusy(true);
    setNotice(null);
    void api.exportArtifact({ sessionId, artifactId: widget.artifact.id, revision, format }).then((result) => {
      setBusy(false);
      if (!result.ok) { setNotice(errorText(result)); return; }
      const item = result.exports?.[0];
      if (!item) { setNotice('Export produced no file.'); return; }
      const downloaded = downloadTextFile(item.filename, item.mimeType, formatExport(item));
      setNotice(downloaded ? `Exported ${item.filename}.` : `Export ready (${item.filename}); download is unavailable in this browser.`);
    }).catch((error) => {
      setBusy(false);
      setNotice(error instanceof Error ? error.message : 'Export failed');
    });
  }, [api, busy, revision, sessionId, widget.artifact.id]);

  return h('div', { className: 'iui-root iui-editor', 'data-iui-editor': widget.widgetId },
    h('div', { className: 'iui-editor-toolbar', role: 'toolbar', 'aria-label': 'Edit artifact' },
      h('span', { className: 'iui-editor-status', role: 'status', 'aria-live': 'polite' },
        `Editing ${widget.artifact.title} · revision ${revision}`),
      h('button', { type: 'button', className: 'iui-button iui-button--ghost', disabled: busy, onClick: loadHistory }, 'History'),
      h('button', { type: 'button', className: 'iui-button iui-button--ghost', disabled: busy, onClick: () => exportAs('html') }, 'Export HTML'),
      h('button', { type: 'button', className: 'iui-button iui-button--ghost', disabled: busy, onClick: () => exportAs('json') }, 'Export JSON'),
      h('button', { type: 'button', className: 'iui-button iui-button--ghost', disabled: busy, onClick: () => exportAs('markdown') }, 'Export Markdown'),
      props.onClose ? h('button', { type: 'button', className: 'iui-button iui-button--secondary', onClick: props.onClose }, 'Done') : null),
    notice ? h('div', { className: 'iui-state-banner', role: 'alert' }, h('span', null, notice)) : null,
    pendingConflict ? h('div', { className: 'iui-state-banner', role: 'alert' }, h('span', null, pendingConflict)) : null,
    h('fieldset', { className: 'iui-editor-blocks' },
      h('legend', null, 'Blocks (select one or more, then reorder, duplicate, delete or request a change)'),
      blocks.length === 0 ? h('p', { className: 'iui-empty' }, 'This artifact has no editable blocks.') : null,
      blocks.map(block => h('div', {
        key: block.nodeId,
        className: `iui-editor-block${selected.includes(block.nodeId) ? ' iui-editor-block--selected' : ''}`,
        'data-iui-block': block.nodeId,
      },
      h('label', { className: 'iui-editor-block-label' },
        h('input', {
          type: 'checkbox',
          checked: selected.includes(block.nodeId),
          onChange: () => setSelected(current => toggleSelection(current, block.nodeId, { multiple: true })),
        }),
        h('span', { className: 'iui-editor-block-type' }, block.type),
        h('span', null, block.label)),
      h('button', {
        type: 'button', className: 'iui-button iui-button--ghost', disabled: busy || block.index === 0,
        'aria-label': `Move ${block.label} up`,
        onClick: () => moveBlock(block.nodeId, block.index, -1),
      }, '↑'),
      h('button', {
        type: 'button', className: 'iui-button iui-button--ghost', disabled: busy || block.index >= blocks.length - 1,
        'aria-label': `Move ${block.label} down`,
        onClick: () => moveBlock(block.nodeId, block.index, 1),
      }, '↓'),
      h('button', {
        type: 'button', className: 'iui-button iui-button--ghost', disabled: busy,
        'aria-label': `Reorder ${block.label} with keyboard arrows`,
        onKeyDown: (event: any) => onBlockKeyDown(event, block),
        onClick: () => undefined,
      }, '⋮⋮'),
      h('button', {
        type: 'button', className: 'iui-button iui-button--ghost', disabled: busy,
        'aria-label': `Duplicate ${block.label}`,
        onClick: () => { const plan = planDuplicate(program, block.nodeId); if (plan) runStructure([plan], 'Duplicated block.'); },
      }, 'Duplicate'),
      h('button', {
        type: 'button', className: 'iui-button iui-button--ghost', disabled: busy,
        'aria-label': `Delete ${block.label}`,
        onClick: () => { const plan = planDelete(program, block.nodeId); if (plan) runStructure([plan], 'Deleted block.'); },
      }, 'Delete')))),
    h('div', { className: 'iui-editor-instruction' },
      h('label', { htmlFor: `iui-edit-instruction-${widget.widgetId}` }, 'Describe the change (≤2000 characters)'),
      h('textarea', {
        id: `iui-edit-instruction-${widget.widgetId}`,
        className: 'iui-textarea',
        rows: 3,
        maxLength: 2000,
        value: instruction,
        placeholder: 'e.g. Change the chart to a line chart and keep the same data',
        onChange: (event: any) => setInstruction(String(event?.target?.value ?? '')),
      }),
      h('div', { className: 'iui-editor-instruction-actions' },
        h('span', { className: 'iui-editor-hint' },
          selected.length > 0 ? `${selected.length} block${selected.length === 1 ? '' : 's'} selected` : 'Select block(s) to edit'),
        h('button', {
          type: 'button', className: 'iui-button iui-button--primary', disabled: busy || selected.length === 0 || instruction.trim().length === 0,
          onClick: sendEdit,
        }, 'Send edit request'))),
    showHistory ? h('div', { className: 'iui-editor-history', role: 'region', 'aria-label': 'Revision history' },
      h('h4', null, 'Revisions'),
      h('div', { className: 'iui-editor-history-actions' },
        revision > 1 ? h('button', { type: 'button', className: 'iui-button iui-button--ghost', disabled: busy, onClick: () => showDiff(revision - 1, revision) }, `Diff r${revision - 1} → r${revision}`) : null),
      revisions === null
        ? h('p', { className: 'iui-empty' }, 'Loading history…')
        : h('ul', { className: 'iui-editor-revision-list' }, revisions.map(item => h('li', { key: item.revision, 'data-iui-revision': item.revision },
          h('span', null, revisionSummary(item)),
          item.isHead ? null : h('button', { type: 'button', className: 'iui-button iui-button--ghost', disabled: busy, onClick: () => restoreTo(item.revision) }, 'Restore'),
          item.isHead ? null : h('button', { type: 'button', className: 'iui-button iui-button--ghost', disabled: busy, onClick: () => forkFrom(item.revision) }, 'Fork')))),
      diff ? h('div', { className: 'iui-editor-diff', role: 'status' },
        h('p', null, `${diff.description}`),
        diff.added.length > 0 ? h('p', null, `Added: ${diff.added.map(entry => `${entry.type}(${entry.nodeId})`).join(', ')}`) : null,
        diff.removed.length > 0 ? h('p', null, `Removed: ${diff.removed.map(entry => `${entry.type}(${entry.nodeId})`).join(', ')}`) : null,
        diff.changed.length > 0 ? h('p', null, `Changed: ${diff.changed.map(entry => `${entry.type}(${entry.nodeId}: ${entry.fields.join('/')})`).join(', ')}`) : null,
        diff.orderChanged.length > 0 ? h('p', null, `Reordered: ${diff.orderChanged.map(entry => entry.parentId).join(', ')}`) : null) : null) : null);
}

/** One-line export menu used by the artifact action strip (HTML/JSON/Markdown). */
export function ExportMenuButtons(props: {
  readonly sessionId: string;
  readonly artifactId: string;
  readonly revision: number;
  readonly api: IuiApi;
  readonly onNotice?: (text: string) => void;
}): any {
  const [busy, setBusy] = React.useState(false);
  const run = React.useCallback((format: 'html' | 'json' | 'markdown') => {
    if (busy) return;
    setBusy(true);
    void props.api.exportArtifact({ sessionId: props.sessionId, artifactId: props.artifactId, revision: props.revision, format }).then((result) => {
      setBusy(false);
      if (!result.ok) { props.onNotice?.(errorText(result)); return; }
      const item = result.exports?.[0];
      if (!item) return;
      const downloaded = downloadTextFile(item.filename, item.mimeType, item.content);
      props.onNotice?.(downloaded ? `Exported ${item.filename}.` : `Export ready: ${item.filename}`);
    }).catch((error) => {
      setBusy(false);
      props.onNotice?.(error instanceof Error ? error.message : 'Export failed');
    });
  }, [busy, props]);
  return h('span', { className: 'iui-export-menu' },
    EXPORT_FORMATS.map(choice => h('button', {
      key: choice.format,
      type: 'button',
      className: 'iui-button iui-button--ghost',
      disabled: busy,
      onClick: () => run(choice.format),
    }, `Export ${choice.extension.toUpperCase()}`)));
}
