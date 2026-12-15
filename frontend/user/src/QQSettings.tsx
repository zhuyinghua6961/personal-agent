import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Pause, Play, Radio, Save, Unlink, X } from 'lucide-react';
import type { Api } from './conversations';
import { bindDialogLightDismiss } from '../../dialog';

type Binding = { id: string; appId: string; modelId: string; enabled: boolean; revision: number; status: string };
type State = { available: boolean; binding: Binding | null };
type Model = { id: string; name: string; providerName: string };
const path = '/v1/profile/im/qq';
const statuses: Record<string, string> = { paused: '已暂停', connecting: '连接中', connected: '已连接' };

export function QQSettings({ api, onClose, trigger }: {
  api: Api; onClose: () => void; trigger: (open: () => void) => ReactNode;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [open, setOpen] = useState(false);
  const [state, setState] = useState<State>();
  const [models, setModels] = useState<Model[]>([]);
  const [appId, setAppId] = useState('');
  const [secret, setSecret] = useState('');
  const [modelId, setModelId] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [error, setError] = useState('');
  const binding = state?.binding;

  async function load() {
    setBusy(true);
    setError('');
    try {
      const latest = await api<State>(path);
      setState(latest);
      setAppId(latest.binding?.appId ?? '');
      setModelId(latest.binding?.modelId ?? '');
      if (latest.available) {
        const result = await api<{ models: Model[] }>('/v1/models');
        setModels(result.models);
        if (!latest.binding) setModelId(result.models[0]?.id ?? '');
      }
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '无法读取 QQ 设置，请重试。');
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    if (!open || busy || !binding?.enabled) return;
    const controller = new AbortController();
    const timer = window.setInterval(() => {
      void api<State>(path, { signal: controller.signal }).then((latest) => {
        if (!controller.signal.aborted && latest.binding?.id === binding.id && latest.binding.revision === binding.revision) {
          setState(latest);
        }
      }).catch(() => undefined);
    }, 4000);
    return () => {
      window.clearInterval(timer);
      controller.abort();
    };
  }, [api, open, busy, binding?.id, binding?.revision, binding?.enabled]);

  async function change(method: 'PUT' | 'DELETE', payload: object) {
    setBusy(true);
    setError('');
    try {
      const latest = await api<State>(path, { method, body: JSON.stringify(payload) });
      setState(latest);
      setAppId(latest.binding?.appId ?? '');
      setModelId(latest.binding?.modelId ?? models[0]?.id ?? '');
      setSecret('');
      setConfirmDelete(false);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '保存 QQ 设置失败，请重试。');
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    const el = dialog.current;
    if (!el || !open) return;
    return bindDialogLightDismiss(el, () => { if (!busy) el.close(); }, () => !busy);
  }, [open, busy]);

  function close() {
    setOpen(false);
    setSecret('');
    setConfirmDelete(false);
    setState(undefined);
    setModels([]);
    onClose();
  }

  return <>{trigger(() => {
    dialog.current?.showModal();
    setOpen(true);
    void load();
  })}<dialog ref={dialog} className="profile-dialog" aria-labelledby="qq-settings-title"
    onClose={close} onKeyDown={(event) => event.stopPropagation()}
    onCancel={(event) => { event.stopPropagation(); if (busy) event.preventDefault(); }}>
    <div className="profile-heading">
      <h2 id="qq-settings-title" className="dialog-title-with-icon"><Radio size={17} aria-hidden="true" /><span>IM 接入</span></h2>
      <button autoFocus type="button" className="icon-button" aria-label="关闭 IM 接入"
        disabled={busy} onClick={() => dialog.current?.close()}><X size={18} /></button>
    </div>
    {error && <p role="alert" className="error">{error}</p>}
    {!state && busy && <p role="status" className="muted">正在读取 QQ 设置…</p>}
    {!state && !busy && <button type="button" onClick={() => void load()}>重试</button>}
    {state && !state.available && <p className="muted">当前部署尚未启用 QQ 接入。</p>}
    {state?.available && <form className="account-form" onSubmit={(event) => {
      event.preventDefault();
      if (!busy && !confirmDelete) void change('PUT', {
        appId: appId.trim(), modelId, enabled: binding?.enabled ?? true,
        ...(secret.trim() ? { appSecret: secret.trim() } : {}),
        ...(binding ? { id: binding.id, revision: binding.revision } : {}),
      });
    }}>
      <div>
        <strong>QQ 机器人</strong>
        <p className="account-notice" role="status">{binding ? statuses[binding.status] : '未绑定'}</p>
        <small>在 QQ 开放平台找到机器人凭据，并将事件接收方式设为 WebSocket。</small>
      </div>
      <label>AppID
        <input name="qqAppId" inputMode="numeric" autoComplete="off" value={appId}
          maxLength={40} pattern="[0-9]+" required readOnly={!!binding} disabled={busy || confirmDelete}
          onChange={(event) => setAppId(event.target.value)} />
      </label>
      <label>AppSecret
        <input name="qqAppSecret" type="password" value={secret} autoComplete="new-password" maxLength={256}
          required={!binding} disabled={busy || confirmDelete} onChange={(event) => setSecret(event.target.value)} />
        {binding && <small>已配置。填写新值可更新凭据。</small>}
      </label>
      <label>回复模型
        <select name="qqModel" value={modelId} required disabled={busy || confirmDelete}
          onChange={(event) => setModelId(event.target.value)}>
          {!modelId && <option value="">选择模型</option>}
          {binding && !models.some((model) => model.id === binding.modelId) &&
            <option value={binding.modelId}>{binding.modelId}</option>}
          {models.map((model) => <option key={model.id} value={model.id}>{model.name} · {model.providerName}</option>)}
        </select>
        {binding && modelId !== binding.modelId && <small>更换模型会清除该机器人的本地记忆，并重新请求聊天成员授权。</small>}
      </label>
      {confirmDelete && binding ? <>
        <p>解除绑定会停止机器人并删除它在本服务的会话和记忆。</p>
        <div className="preferences-actions">
          <button type="button" disabled={busy} onClick={() => setConfirmDelete(false)}>取消</button>
          <button type="button" disabled={busy} onClick={() => void change('DELETE', {
            id: binding.id, revision: binding.revision,
          })}>确认解除绑定</button>
        </div>
      </> : <div className="preferences-actions">
        {binding && <>
          <button type="button" disabled={busy} onClick={() => void change('PUT', {
            id: binding.id, revision: binding.revision, appId: binding.appId, modelId: binding.modelId, enabled: !binding.enabled,
          })}>{binding.enabled ? <><Pause size={14} aria-hidden="true" /> 暂停</> : <><Play size={14} aria-hidden="true" /> 启用</>}</button>
          <button type="button" className="danger-button" disabled={busy} onClick={() => setConfirmDelete(true)}><Unlink size={14} aria-hidden="true" /> 解除绑定</button>
        </>}
        <button className="primary" disabled={busy || !modelId || !appId.trim() ||
          (binding ? !secret.trim() && modelId === binding.modelId : !secret.trim())}>
          <Save size={15} aria-hidden="true" /> {busy ? '处理中…' : binding ? '保存设置' : '绑定 QQ 机器人'}
        </button>
      </div>}
    </form>}
  </dialog></>;
}
