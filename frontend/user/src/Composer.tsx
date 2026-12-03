import { useRef, type FormEventHandler, type ReactNode, type RefObject } from 'react';
import { Paperclip, Plus, Send, X } from 'lucide-react';
import type { useDraftAttachments } from './useDraftAttachments';

export function Composer({ composer, prompt, onPromptChange, sending, canSend, onSubmit, drafts, children }: {
  composer: RefObject<HTMLTextAreaElement | null>;
  prompt: string;
  onPromptChange: (prompt: string) => void;
  sending: boolean;
  canSend: boolean;
  onSubmit: FormEventHandler<HTMLFormElement>;
  drafts: ReturnType<typeof useDraftAttachments>;
  children: ReactNode;
}) {
  const picker = useRef<HTMLInputElement>(null);
  return (
    <div className="composer-area">
      <form onSubmit={onSubmit} className="composer">
        <div className="input-label">
          <label className="visually-hidden" htmlFor="conversation-message">消息</label>
          <textarea ref={composer} id="conversation-message" name="message" rows={2} placeholder="输入消息…" value={prompt} readOnly={sending}
            onChange={(event) => onPromptChange(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing || event.keyCode === 229) return;
              event.preventDefault();
              event.currentTarget.form?.requestSubmit();
            }} />
        </div>
        {drafts.files.length > 0 && <ul className="draft-attachments" aria-label="待发送附件">
          {drafts.files.map((draft) => <li key={draft.key}>
            <Paperclip size={15} /><span title={draft.file.name}>{draft.file.name}</span>
            {draft.error ? <><small className="field-error">{draft.error}</small>
              <button type="button" disabled={sending} onClick={() => void drafts.upload(draft)}>重试上传</button></>
              : <small className="muted" role="status">{draft.remote ? '待发送' : '上传中…'}</small>}
            <button type="button" className="icon-button" disabled={sending} aria-label={`移除 ${draft.file.name}`}
              onClick={() => drafts.remove(draft)}><X size={15} /></button>
          </li>)}
        </ul>}
        <div className="composer-actions">
          <input ref={picker} type="file" multiple hidden aria-label="选择附件" onChange={(event) => {
            if (event.target.files?.length) drafts.add(event.target.files);
            event.target.value = '';
          }} />
          <button type="button" className="icon-button add-attachment" disabled={sending || drafts.files.length >= 8}
            aria-label="添加附件" title="添加附件" onClick={() => picker.current?.click()}><Plus size={18} /></button>
          {children}
          <button className="primary send" disabled={!canSend} aria-label="发送"><Send size={16} aria-hidden="true" /><span>{sending ? '正在发送…' : '发送'}</span></button>
        </div>
      </form>
    </div>
  );
}
