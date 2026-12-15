import { useEffect, useRef, useState, type ReactNode } from 'react';
import { RotateCcw, Save, SlidersHorizontal, X } from 'lucide-react';
import type { Api } from './conversations';
import { bindDialogLightDismiss } from '../../dialog';

const styles = {
  default: '默认',
  concise: '简洁直接',
  professional: '专业严谨',
  detailed: '详细解释',
  casual: '轻松自然',
};
const languages = { follow: '跟随提问', 'zh-CN': '简体中文', en: 'English' };

type Preferences = {
  formOfAddress: string;
  responseStyle: keyof typeof styles;
  replyLanguage: keyof typeof languages;
};

const defaults: Preferences = { formOfAddress: '', responseStyle: 'default', replyLanguage: 'follow' };
const endpoint = '/v1/profile/preferences';

function changes(saved: Preferences, draft: Preferences): Partial<Preferences> {
  return {
    ...(saved.formOfAddress !== draft.formOfAddress && { formOfAddress: draft.formOfAddress }),
    ...(saved.responseStyle !== draft.responseStyle && { responseStyle: draft.responseStyle }),
    ...(saved.replyLanguage !== draft.replyLanguage && { replyLanguage: draft.replyLanguage }),
  };
}

export function PreferencesDialog({ api, onClose, trigger }: {
  api: Api; onClose: () => void; trigger: (open: () => void) => ReactNode;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [saved, setSaved] = useState<Preferences>();
  const [draft, setDraft] = useState<Preferences>(defaults);
  const [busy, setBusy] = useState<'loading' | 'saving' | 'resetting'>();
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  async function load() {
    setBusy('loading');
    setError('');
    try {
      const latest = await api<Preferences>(endpoint);
      setSaved(latest);
      setDraft(latest);
    } catch {
      setError('无法读取个人偏好，请重试。');
    } finally {
      setBusy(undefined);
    }
  }

  async function save(patch: Partial<Preferences>, reset = false) {
    setBusy(reset ? 'resetting' : 'saving');
    setError('');
    setNotice('');
    try {
      const latest = await api<Preferences>(endpoint, { method: 'PATCH', body: JSON.stringify(patch) });
      setSaved(latest);
      setDraft(latest);
      setNotice(reset ? '已恢复默认偏好。' : '个人偏好已保存。');
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '保存失败，请重试。');
    } finally {
      setBusy(undefined);
    }
  }

  const patch = saved ? changes(saved, draft) : {};
  const dirty = Object.keys(patch).length > 0;
  const canReset = saved && (dirty || Object.keys(changes(defaults, saved)).length > 0);
  const busySaving = busy === 'saving' || busy === 'resetting';
  useEffect(() => {
    const el = dialog.current;
    if (!el) return;
    return bindDialogLightDismiss(el, () => { if (!busy) el.close(); }, () => !busy);
  }, [busy]);
  return <>{trigger(() => {
    dialog.current?.showModal();
    void load();
  })}<dialog ref={dialog} className="profile-dialog" aria-labelledby="preferences-title"
    onClose={() => { setSaved(undefined); setNotice(''); onClose(); }}
    onCancel={(event) => { event.stopPropagation(); if (busy) event.preventDefault(); }}
    onKeyDown={(event) => event.stopPropagation()}>
    <div className="profile-heading">
      <h2 id="preferences-title" className="dialog-title-with-icon"><SlidersHorizontal size={17} aria-hidden="true" /><span>个人偏好</span></h2>
      <button autoFocus type="button" className="icon-button" aria-label="关闭个人偏好"
        aria-disabled={!!busy} onClick={() => { if (!busy) dialog.current?.close(); }}><X size={18} /></button>
    </div>
    {saved ? <form className="account-form" onSubmit={(event) => {
      event.preventDefault();
      if (!busy && dirty) void save(patch);
    }}>
      <label>怎么称呼你
        <input name="formOfAddress" value={draft.formOfAddress} aria-describedby="preferences-address-hint"
          onChange={(event) => setDraft({ ...draft, formOfAddress: event.target.value })} disabled={!!busy} />
        <small id="preferences-address-hint">选填，最多 40 个字符。留空时，助手会自然回复。</small>
      </label>
      <label>表达风格
        <select name="responseStyle" value={draft.responseStyle} disabled={!!busy}
          onChange={(event) => setDraft({ ...draft, responseStyle: event.target.value as Preferences['responseStyle'] })}>
          {Object.entries(styles).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
      </label>
      <label>回复语言
        <select name="replyLanguage" value={draft.replyLanguage} disabled={!!busy}
          onChange={(event) => setDraft({ ...draft, replyLanguage: event.target.value as Preferences['replyLanguage'] })}>
          {Object.entries(languages).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
      </label>
      {error && <p className="error" role="alert">{error}</p>}
      <p className="account-notice preferences-status" role="status">
        {busySaving ? (busy === 'resetting' ? '正在恢复默认偏好…' : '正在保存个人偏好…') : notice}
      </p>
      <div className="preferences-actions">
        <button type="button" disabled={!!busy || !canReset} onClick={() => void save(defaults, true)}><RotateCcw size={15} aria-hidden="true" /> 恢复默认</button>
        <button className="primary" disabled={!!busy || !dirty}><Save size={15} aria-hidden="true" /> 保存偏好</button>
      </div>
    </form> : busy ? <p className="muted" role="status">正在读取个人偏好…</p> : error && <>
      <p className="error" role="alert">{error}</p>
      <button type="button" onClick={() => void load()}>重试</button>
    </>}
  </dialog></>;
}
