import { useLayoutEffect, useId, useRef } from 'react';
import { AlertTriangle, Sparkles, X } from 'lucide-react';
import { bindDialogLightDismiss } from '../../dialog';

export function ConfirmDialog({ open, title, message, confirmLabel, cancelLabel = '取消', danger = false, busy = false, error, onConfirm, onCancel }: {
  open: boolean;
  title: string;
  message: string;
  confirmLabel: string;
  cancelLabel?: string;
  danger?: boolean;
  busy?: boolean;
  error?: string;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const confirmButton = useRef<HTMLButtonElement>(null);

  useLayoutEffect(() => {
    const el = dialog.current;
    if (!el || !open) return;
    el.showModal();
    (danger ? cancelButton : confirmButton).current?.focus();
    return () => el.close();
  }, [open, danger]);

  useLayoutEffect(() => {
    const el = dialog.current;
    if (!el || !open) return;
    return bindDialogLightDismiss(el, () => { if (!busy) onCancel(); }, () => !busy);
  }, [open, busy, onCancel]);

  useLayoutEffect(() => {
    if (!open) return;
    if (busy) heading.current?.focus();
    else if (document.activeElement === heading.current) (danger ? cancelButton : confirmButton).current?.focus();
  }, [open, busy, danger]);

  return <dialog ref={dialog} className="profile-dialog confirm-dialog" aria-labelledby={titleId} aria-describedby={titleId + '-message'}
    onCancel={(event) => { event.preventDefault(); if (!busy) onCancel(); }}
    onKeyDown={(event) => event.stopPropagation()}>
    <div className="profile-heading">
      <h2 ref={heading} id={titleId} tabIndex={-1} className="dialog-title-with-icon">
        {danger ? <AlertTriangle size={18} className="danger-icon" aria-hidden="true" /> : <Sparkles size={18} aria-hidden="true" />}
        <span>{title}</span>
      </h2>
      <button type="button" className="icon-button" aria-label="关闭" disabled={busy} onClick={onCancel}><X size={18} /></button>
    </div>
    <p id={titleId + '-message'} className="confirm-message">{message}</p>
    {error && <p className="error" role="alert">{error}</p>}
    <div className="confirm-actions">
      <button ref={cancelButton} type="button" disabled={busy} onClick={onCancel}>{cancelLabel}</button>
      <button ref={confirmButton} type="button" className={danger ? 'danger-solid' : 'primary'} disabled={busy} onClick={onConfirm}>{confirmLabel}</button>
    </div>
  </dialog>;
}
