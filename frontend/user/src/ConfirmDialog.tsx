import { useEffect, useId, useRef } from 'react';
import { AlertTriangle, Sparkles, X } from 'lucide-react';
import { bindDialogLightDismiss } from '../../dialog';

export function ConfirmDialog({ open, title, message, confirmLabel, cancelLabel = '取消', danger = false, busy = false, onConfirm, onCancel }: {
  open: boolean;
  title: string;
  message: string;
  confirmLabel: string;
  cancelLabel?: string;
  danger?: boolean;
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();

  useEffect(() => {
    const el = dialog.current;
    if (!el) return;
    if (open && !el.open) el.showModal();
    if (!open && el.open) el.close();
  }, [open]);

  useEffect(() => {
    const el = dialog.current;
    if (!el || !open) return;
    return bindDialogLightDismiss(el, () => { if (!busy) onCancel(); }, () => !busy);
  }, [open, busy, onCancel]);

  if (!open) return null;
  return <dialog ref={dialog} className="profile-dialog confirm-dialog" aria-labelledby={titleId}
    onCancel={(event) => { event.preventDefault(); if (!busy) onCancel(); }}
    onKeyDown={(event) => event.stopPropagation()}>
    <div className="profile-heading">
      <h2 id={titleId} className="dialog-title-with-icon">
        {danger ? <AlertTriangle size={18} className="danger-icon" aria-hidden="true" /> : <Sparkles size={18} aria-hidden="true" />}
        <span>{title}</span>
      </h2>
      <button type="button" className="icon-button" aria-label="关闭" disabled={busy} onClick={onCancel}><X size={18} /></button>
    </div>
    <p className="confirm-message">{message}</p>
    <div className="confirm-actions">
      <button type="button" disabled={busy} onClick={onCancel}>{cancelLabel}</button>
      <button type="button" className={danger ? 'danger-solid' : 'primary'} disabled={busy} onClick={onConfirm} autoFocus>{confirmLabel}</button>
    </div>
  </dialog>;
}
