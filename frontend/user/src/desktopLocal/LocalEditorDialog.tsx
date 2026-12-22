import { useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { X } from 'lucide-react';
import { bindDialogLightDismiss } from '../../../dialog';
import type { LocalAction } from './contract';
import type { LocalEditor } from './LocalProjectSidebar';

export function LocalEditorDialog({ editor, busy, error, save, askArchive, cancel }: {
  editor: LocalEditor;
  busy: boolean;
  error: string;
  save: (action: LocalAction) => void;
  askArchive: () => void;
  cancel: () => void;
}) {
  const [name, setName] = useState(editor.type === 'create-project' ? '' : editor.type === 'edit-project' ? editor.name : editor.title);
  const [instructions, setInstructions] = useState(editor.type === 'edit-project' ? editor.instructions : '');
  const dialog = useRef<HTMLDialogElement>(null);
  const nameInput = useRef<HTMLInputElement>(null);
  const title = useId();
  const session = editor.type === 'manage-session';
  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    nameInput.current?.focus();
    return () => element.close();
  }, []);
  useEffect(() => bindDialogLightDismiss(dialog.current!, cancel, () => !busy), [busy, cancel]);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!name.trim() || busy) return;
    if (session) save({ type: 'rename-session', id: editor.id, title: name });
    else save({ type: editor.type, id: editor.id, name, instructions });
  }

  return <dialog ref={dialog} className="profile-dialog local-editor" aria-labelledby={title}
    onCancel={(event) => { event.preventDefault(); if (!busy) cancel(); }} onKeyDown={(event) => event.stopPropagation()}>
    <form onSubmit={submit}>
      <div className="profile-heading">
        <h2 id={title}>{session ? '会话设置' : editor.type === 'create-project' ? '新建项目' : '项目设置'}</h2>
        <button className="icon-button" type="button" aria-label="关闭" onClick={cancel} disabled={busy}><X size={18} /></button>
      </div>
      <label>
        {session ? '会话名称' : '项目名称'}
        <input ref={nameInput} value={name} required maxLength={120} onChange={(event) => setName(event.target.value)} />
      </label>
      {!session && <label>项目指令
        <textarea value={instructions} maxLength={20000} rows={5} onChange={(event) => setInstructions(event.target.value)} />
      </label>}
      {error && <p className="error" role="alert">{error}</p>}
      <div className="confirm-actions">
        {editor.type !== 'create-project' && <button className="danger-button local-archive-button" type="button" disabled={busy} onClick={askArchive}>
          {session ? '归档会话' : '归档项目'}
        </button>}
        <button type="button" disabled={busy} onClick={cancel}>取消</button>
        <button type="submit" className="primary" disabled={busy || !name.trim()}>{busy ? '正在保存…' : '保存'}</button>
      </div>
    </form>
  </dialog>;
}
