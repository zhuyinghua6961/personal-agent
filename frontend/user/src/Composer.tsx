import { useLayoutEffect, useRef, type FormEventHandler, type ReactNode, type RefObject } from 'react';
import { Mic, Paperclip, Plus, Send, Square, X } from 'lucide-react';
import type { Api } from './conversations';
import { useSpeechInput } from './useSpeechInput';
import type { useDraftAttachments } from './useDraftAttachments';

export function Composer({ composer, prompt, onPromptChange, sending, canSend, onSubmit, drafts, api, onTranscript, usage, children }: {
  composer: RefObject<HTMLTextAreaElement | null>;
  prompt: string;
  onPromptChange: (prompt: string) => void;
  sending: boolean;
  canSend: boolean;
  onSubmit: FormEventHandler<HTMLFormElement>;
  drafts: ReturnType<typeof useDraftAttachments>;
  api: Api;
  onTranscript: (text: string) => void;
  usage: ReactNode;
  children: ReactNode;
}) {
  const picker = useRef<HTMLInputElement>(null);
  const mic = useRef<HTMLButtonElement>(null);
  const stop = useRef<HTMLButtonElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const focusDraft = useRef(false);
  const inVoiceControls = () => [mic.current, stop.current, cancel.current].some((button) => button === document.activeElement);
  const voice = useSpeechInput(api, sending, (text) => {
    focusDraft.current = inVoiceControls();
    onTranscript(text);
  }, (destination) => {
    if (inVoiceControls()) (destination === 'cancel' ? cancel : mic).current?.focus({ preventScroll: true });
  });
  const { phase, message, error } = voice.state;
  const busy = phase !== 'idle';
  const status = {
    idle: message,
    permission: '等待麦克风授权…',
    recording: '正在录音',
    transcribing: '正在转写…',
  }[phase];
  const time = String(Math.floor(voice.seconds / 60)).padStart(2, '0') + ':' + String(voice.seconds % 60).padStart(2, '0');
  useLayoutEffect(() => {
    if (phase === 'recording' && inVoiceControls()) stop.current?.focus({ preventScroll: true });
    if (phase === 'idle' && focusDraft.current && composer.current) {
      focusDraft.current = false;
      const input = composer.current;
      input.focus({ preventScroll: true });
      input.setSelectionRange(input.value.length, input.value.length);
    }
  }, [composer, phase]);

  return (
    <div className="composer-area">
      <form className="composer" onSubmit={(event) => {
        if (busy) event.preventDefault();
        else onSubmit(event);
      }} onKeyDown={(event) => {
        if (busy && event.key === 'Escape' && !event.nativeEvent.isComposing) {
          event.preventDefault();
          voice.cancel();
        }
      }}>
        <div className="input-label">
          <label className="visually-hidden" htmlFor="conversation-message">消息</label>
          <textarea ref={composer} id="conversation-message" name="message" autoComplete="off" rows={2} placeholder="输入消息…" value={prompt} readOnly={sending}
            onChange={(event) => onPromptChange(event.target.value)}
            onPaste={(event) => {
              const images = [...event.clipboardData.files].filter(({ type }) => /^image\/(png|jpeg|webp|gif)$/.test(type));
              if (!sending && drafts.files.length < 8 && images.length) {
                if (!event.clipboardData.getData('text/plain')) event.preventDefault();
                drafts.add(images);
              }
            }}
            onKeyDown={(event) => {
              if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing || event.keyCode === 229) return;
              event.preventDefault();
              event.currentTarget.form?.requestSubmit();
            }} />
        </div>
        {drafts.files.length > 0 && <ul className="draft-attachments" aria-label="待发送附件">
          {drafts.files.map((draft) => <li key={draft.key}>
            <Paperclip size={15} aria-hidden="true" /><span title={draft.file.name}>{draft.file.name}</span>
            {draft.error ? <><small className="field-error">{draft.error}</small>
              <button type="button" disabled={sending} onClick={() => void drafts.upload(draft)}>重试上传</button></>
              : <small className="muted" role="status">{draft.remote ? '待发送' : '上传中…'}</small>}
            <button type="button" className="icon-button" disabled={sending} aria-label={`移除 ${draft.file.name}`}
              onClick={() => drafts.remove(draft)}><X size={15} aria-hidden="true" /></button>
          </li>)}
        </ul>}
        <div className="composer-voice" data-phase={phase} data-error={!!error} data-visible={!!status}>
          <span className="composer-voice-status" role="status">{!error && status}</span>
          <span className="composer-voice-error" role="alert">{error && status}</span>
          {phase === 'recording' && <span className="composer-voice-time" aria-hidden="true">{time}</span>}
          <div className="composer-voice-actions" hidden={!busy}>
            <button ref={stop} type="button" hidden={phase !== 'recording'} onClick={voice.finish}>
              <Square size={13} aria-hidden="true" /> 结束
            </button>
            <button ref={cancel} type="button" onClick={voice.cancel}>取消</button>
          </div>
        </div>
        <div className="composer-actions">
          <input ref={picker} type="file" multiple hidden aria-label="选择附件" onChange={(event) => {
            if (event.target.files?.length) drafts.add(event.target.files);
            event.target.value = '';
          }} />
          <button type="button" className="icon-button add-attachment" disabled={sending || drafts.files.length >= 8}
            aria-label="添加附件" title="添加附件" onClick={() => picker.current?.click()}><Plus size={18} aria-hidden="true" /></button>
          {children}
          <div className="composer-submit-actions">
            <button ref={mic} type="button" className="icon-button composer-mic" aria-label="语音输入"
              title="语音输入" aria-disabled={busy || sending} data-active={busy}
              onClick={() => { if (!busy && !sending) void voice.start(); }}><Mic size={18} aria-hidden="true" /></button>
            <button className="primary send" disabled={!canSend || busy} aria-label="发送"><Send size={16} aria-hidden="true" /><span>{sending ? '正在发送…' : '发送'}</span></button>
          </div>
        </div>
        <div className="composer-usage">{usage}</div>
      </form>
    </div>
  );
}
