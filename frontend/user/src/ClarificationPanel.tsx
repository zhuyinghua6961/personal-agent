import { useEffect, useRef, useState, type FormEvent } from 'react';
import { MessageCircleQuestion, MessageSquare, Send, X } from 'lucide-react';
import { bindDialogLightDismiss } from '../../dialog';
import type { Clarification, ClarificationAnswer } from './conversations';
import './clarifications.css';

export function ClarificationPanel({ turnId, request, autoOpen, available, typing, onType, stopTyping, onAnswer }: {
  turnId: string;
  request: Clarification;
  autoOpen: boolean;
  available: boolean;
  typing: boolean;
  onType: () => void;
  stopTyping: () => void;
  onAnswer: (answers: ClarificationAnswer[]) => Promise<string | undefined>;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const opened = useRef(false);
  const restoreFocus = useRef(true);
  const [drafts, setDrafts] = useState<Record<string, ClarificationAnswer>>({});
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const answers = request.questions.flatMap(({ id }) => {
    const draft = drafts[id];
    if (!draft) return [];
    const text = draft.text?.trim();
    return draft.optionId || draft.skipped || text ? [{ ...draft, text: text || undefined }] : [];
  });

  function open() {
    if (!dialog.current?.open) {
      restoreFocus.current = true;
      dialog.current?.showModal();
      title.current?.focus();
    }
  }

  useEffect(() => {
    const el = dialog.current;
    if (!el) return;
    return bindDialogLightDismiss(el, () => el.close(), () => !saving);
  }, [saving]);

  useEffect(() => {
    if (autoOpen && available && !request.deferred && !opened.current) {
      opened.current = true;
      open();
    }
  }, [autoOpen, available, request.deferred]);

  function update(id: string, values: Partial<ClarificationAnswer>) {
    setDrafts((current) => ({ ...current, [id]: { ...current[id], questionId: id, ...values } }));
    setError('');
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!available || saving || answers.length === 0) return;
    setSaving(true);
    setError('');
    try {
      const failure = await onAnswer(answers);
      if (failure) setError(failure);
      else dialog.current?.close();
    } finally {
      setSaving(false);
    }
  }

  return <section className="clarification-bar" aria-label="澄清问题">
    <MessageCircleQuestion size={18} aria-hidden="true" />
    <span>{typing ? '输入框将回复这组澄清' : request.deferred ? '可以稍后补充所需信息' : `请补充 ${request.questions.length} 项信息`}</span>
    {typing && <button type="button" onClick={stopTyping}>退出补答</button>}
    <button ref={trigger} type="button" onClick={() => { opened.current = true; open(); }}>
      {request.deferred ? '继续补充' : '查看问题'}
    </button>
    <dialog ref={dialog} className="clarification-dialog" aria-labelledby={`clarification-${turnId}`}
      onCancel={(event) => { if (saving) event.preventDefault(); }}
      onClose={() => { if (restoreFocus.current) trigger.current?.focus(); }}>
      <form onSubmit={(event) => void submit(event)}>
        <header>
          <h2 id={`clarification-${turnId}`} ref={title} tabIndex={-1}>补充信息</h2>
          <button type="button" className="icon-button" aria-label="关闭" disabled={saving}
            onClick={() => dialog.current?.close()}><X size={18} aria-hidden="true" /></button>
        </header>
        <div className="clarification-questions">
          {request.questions.map((question) => {
            const draft = drafts[question.id];
            return <fieldset key={question.id} className="clarification-question" disabled={saving}>
              <legend>{question.prompt}</legend>
              {!!question.options?.length && <div className="clarification-options">
                {question.options.map((option) => <label key={option.id} className="clarification-option">
                  <input type="radio" name={question.id} checked={!draft?.skipped && draft?.optionId === option.id}
                    onChange={() => update(question.id, { optionId: option.id, skipped: false })} />
                  <span>{option.label}{option.id === question.recommended && <>
                    <strong className="clarification-recommendation">推荐</strong>
                    <small>{question.recommendationReason}</small>
                  </>}</span>
                </label>)}
                {draft?.optionId && !draft.skipped && <button type="button" className="clarification-link"
                  onClick={() => update(question.id, { optionId: undefined })}>清除选择</button>}
              </div>}
              <label className="clarification-text">
                {question.options?.length ? '补充说明或直接填写答案' : '填写答案'}
                <textarea rows={2} maxLength={600} value={draft?.skipped ? '' : draft?.text ?? ''}
                  onChange={(event) => update(question.id, { text: event.target.value, skipped: false })} />
              </label>
              <div className="clarification-skip">
                <button type="button" className="clarification-link" aria-pressed={draft?.skipped ?? false}
                  onClick={() => update(question.id, { skipped: !draft?.skipped, optionId: undefined, text: undefined })}>
                  {draft?.skipped ? '已跳过 · 撤销' : '跳过此题'}
                </button>
                {question.required && draft?.skipped && <small>跳过后，依赖这项信息的步骤需要等你补充。</small>}
              </div>
            </fieldset>;
          })}
        </div>
        <footer>
          {error && <p className="error" role="alert">{error}</p>}
          <div className="clarification-actions">
            <button type="button" disabled={saving} onClick={() => {
              restoreFocus.current = false;
              dialog.current?.close();
              onType();
            }}><MessageSquare size={15} aria-hidden="true" />在聊天中回答</button>
            <button type="submit" className="primary" disabled={!available || saving || !answers.length}>
              <Send size={15} aria-hidden="true" />
              {saving ? '正在提交…' : '提交回答'}
            </button>
          </div>
        </footer>
      </form>
    </dialog>
  </section>;
}
