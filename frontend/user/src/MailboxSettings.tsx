import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { CheckCircle2, Mail, Pause, Pencil, Play, Plus, RefreshCw, Save, Star, Trash2, Wifi, X } from 'lucide-react';
import { ApiError, type Api } from './conversations';
import { bindDialogLightDismiss } from '../../dialog';
import { showToast } from '../../toast';
import './email.css';

export type MailboxPreset = {
  id: string;
  name: string;
  imapHost: string;
  imapPort: number;
  imapEncryption: 'tls' | 'starttls';
  smtpHost: string;
  smtpPort: number;
  smtpEncryption: 'tls' | 'starttls';
  authHint: string;
  custom?: boolean;
};

export type AccountMailbox = {
  id: string;
  label: string;
  email: string;
  provider: string;
  imapHost: string;
  imapPort: number;
  imapEncryption: 'tls' | 'starttls';
  smtpHost: string;
  smtpPort: number;
  smtpEncryption: 'tls' | 'starttls';
  username: string;
  hasSecret: boolean;
  isDefault: boolean;
  enabled: boolean;
  lastVerifiedAt?: string;
  lastVerifyStatus: 'unverified' | 'verified' | 'failed';
  lastVerifyErrorCode?: string;
  revision: number;
};

type VerifyResult = {
  ok: boolean;
  imapOk: boolean;
  smtpOk: boolean;
  errorCode?: string;
  errorMessage?: string;
};

const endpoint = '/v1/profile/mailboxes';

function errorText(err: unknown, fallback: string) {
  return err instanceof ApiError || err instanceof Error ? err.message : fallback;
}

export function MailboxSettings({ api, onClose, trigger }: {
  api: Api;
  onClose: () => void;
  trigger: (open: () => void) => ReactNode;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [open, setOpen] = useState(false);
  const [mailboxes, setMailboxes] = useState<AccountMailbox[]>([]);
  const [presets, setPresets] = useState<MailboxPreset[]>([]);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const [mode, setMode] = useState<'list' | 'form'>('list');
  const [editing, setEditing] = useState<AccountMailbox | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<AccountMailbox | null>(null);

  const [provider, setProvider] = useState('qq');
  const [label, setLabel] = useState('');
  const [email, setEmail] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [imapHost, setImapHost] = useState('');
  const [imapPort, setImapPort] = useState(993);
  const [imapEncryption, setImapEncryption] = useState<'tls' | 'starttls'>('tls');
  const [smtpHost, setSmtpHost] = useState('');
  const [smtpPort, setSmtpPort] = useState(465);
  const [smtpEncryption, setSmtpEncryption] = useState<'tls' | 'starttls'>('tls');
  const [isDefault, setIsDefault] = useState(false);
  const [testResult, setTestResult] = useState<VerifyResult | null>(null);

  const activePreset = presets.find((item) => item.id === provider);

  async function load() {
    setLoading(true);
    setError('');
    try {
      const data = await api<{ mailboxes: AccountMailbox[]; presets: MailboxPreset[] }>(endpoint);
      setMailboxes(data.mailboxes);
      setPresets(data.presets);
    } catch (failure) {
      setError(errorText(failure, '无法加载邮箱列表，请重试。'));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    const el = dialog.current;
    if (!el || !open) return;
    return bindDialogLightDismiss(el, () => { if (!busy) el.close(); }, () => !busy);
  }, [open, busy]);

  function applyPreset(presetId: string, list = presets) {
    setProvider(presetId);
    const preset = list.find((item) => item.id === presetId);
    if (!preset) return;
    if (!preset.custom) {
      setImapHost(preset.imapHost);
      setImapPort(preset.imapPort);
      setImapEncryption(preset.imapEncryption);
      setSmtpHost(preset.smtpHost);
      setSmtpPort(preset.smtpPort);
      setSmtpEncryption(preset.smtpEncryption);
    } else {
      setImapHost('');
      setImapPort(993);
      setImapEncryption('tls');
      setSmtpHost('');
      setSmtpPort(465);
      setSmtpEncryption('tls');
    }
    setTestResult(null);
  }

  function startCreate() {
    setEditing(null);
    setConfirmDelete(null);
    setError('');
    setNotice('');
    setTestResult(null);
    const defaultProvider = presets[0]?.id ?? 'qq';
    setLabel('');
    setEmail('');
    setUsername('');
    setPassword('');
    setIsDefault(mailboxes.length === 0);
    applyPreset(defaultProvider);
    setMode('form');
  }

  function startEdit(item: AccountMailbox) {
    setEditing(item);
    setConfirmDelete(null);
    setError('');
    setNotice('');
    setTestResult(null);
    setProvider(item.provider);
    setLabel(item.label);
    setEmail(item.email);
    setUsername(item.username);
    setPassword('');
    setImapHost(item.imapHost);
    setImapPort(item.imapPort);
    setImapEncryption(item.imapEncryption);
    setSmtpHost(item.smtpHost);
    setSmtpPort(item.smtpPort);
    setSmtpEncryption(item.smtpEncryption);
    setIsDefault(item.isDefault);
    setMode('form');
  }

  function buildPayload(includeMeta: boolean) {
    return {
      label: label.trim() || email.trim(),
      email: email.trim(),
      provider,
      imapHost: imapHost.trim(),
      imapPort: Number(imapPort),
      imapEncryption,
      smtpHost: smtpHost.trim(),
      smtpPort: Number(smtpPort),
      smtpEncryption,
      username: username.trim() || email.trim(),
      ...(password.trim() ? { password: password.trim() } : {}),
      ...(includeMeta ? { isDefault } : {}),
      ...(includeMeta && editing ? { revision: editing.revision, enabled: editing.enabled } : {}),
    };
  }

  async function runDraftTest() {
    if (busy) return;
    const payload = buildPayload(false);
    if (!password.trim()) {
      const endpointKeys = ['email', 'username', 'imapHost', 'imapPort', 'imapEncryption', 'smtpHost', 'smtpPort', 'smtpEncryption'] as const;
      if (!editing || endpointKeys.some((key) => payload[key] !== editing[key])) {
        setTestResult(null);
        setNotice('');
        setError('请填写邮箱授权码或应用专用密码，以测试当前连接配置。');
        return;
      }
    }
    setBusy('testing');
    setError('');
    setNotice('');
    setTestResult(null);
    try {
      if (editing && !password.trim()) {
        const res = await api<{ mailbox: AccountMailbox; verify: VerifyResult }>(`${endpoint}/${editing.id}/test`, { method: 'POST' });
        setTestResult(res.verify);
        setMailboxes((current) => current.map((item) => item.id === res.mailbox.id ? res.mailbox : item));
        if (res.verify.ok) setNotice('IMAP 与 SMTP 连通性验证通过。');
        else setError(res.verify.errorMessage ?? '连接测试失败，请检查配置。');
      } else {
        const res = await api<VerifyResult>(`${endpoint}/test`, {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        setTestResult(res);
        if (res.ok) setNotice('IMAP 与 SMTP 连通性验证通过，可以保存授权。');
        else setError(res.errorMessage ?? '连接测试失败，请检查服务器或授权码。');
      }
    } catch (failure) {
      setError(errorText(failure, '连接测试失败，请重试。'));
    } finally {
      setBusy('');
    }
  }

  async function submitForm(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy('saving');
    setError('');
    setNotice('');
    try {
      if (editing) {
        await api<{ mailbox: AccountMailbox }>(`${endpoint}/${editing.id}`, {
          method: 'PATCH',
          body: JSON.stringify(buildPayload(true)),
        });
        showToast('邮箱配置已更新');
      } else {
        await api<{ mailbox: AccountMailbox }>(endpoint, {
          method: 'POST',
          body: JSON.stringify(buildPayload(true)),
        });
        showToast('邮箱已授权并添加');
      }
      setPassword('');
      setMode('list');
      await load();
    } catch (failure) {
      setError(errorText(failure, '保存邮箱失败，请检查配置与授权码。'));
    } finally {
      setBusy('');
    }
  }

  async function quickUpdate(item: AccountMailbox, patch: Partial<{ isDefault: boolean; enabled: boolean }>) {
    if (busy) return;
    setBusy(item.id);
    setError('');
    setNotice('');
    try {
      await api(`${endpoint}/${item.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ ...patch, revision: item.revision }),
      });
      await load();
      showToast(patch.isDefault ? `已将「${item.label}」设为默认邮箱` : patch.enabled ? `已启用「${item.label}」` : `已停用「${item.label}」`);
    } catch (failure) {
      setError(errorText(failure, '更新邮箱状态失败，请重试。'));
    } finally {
      setBusy('');
    }
  }

  async function testItem(item: AccountMailbox) {
    if (busy) return;
    setBusy(`test:${item.id}`);
    setError('');
    setNotice('');
    try {
      const res = await api<{ mailbox: AccountMailbox; verify: VerifyResult }>(`${endpoint}/${item.id}/test`, { method: 'POST' });
      setMailboxes((current) => current.map((m) => m.id === res.mailbox.id ? res.mailbox : m));
      if (res.verify.ok) showToast(`「${item.label}」连接正常`);
      else setError(`「${item.label}」测试失败：${res.verify.errorMessage ?? res.verify.errorCode}`);
    } catch (failure) {
      setError(errorText(failure, '测试连接失败，请重试。'));
    } finally {
      setBusy('');
    }
  }

  async function deleteItem(item: AccountMailbox) {
    if (busy) return;
    setBusy(`del:${item.id}`);
    setError('');
    setNotice('');
    try {
      await api(`${endpoint}/${item.id}`, { method: 'DELETE' });
      setConfirmDelete(null);
      await load();
      showToast(`已移除邮箱「${item.label}」`);
    } catch (failure) {
      setError(errorText(failure, '删除邮箱失败，请重试。'));
    } finally {
      setBusy('');
    }
  }

  function closeDialog() {
    setOpen(false);
    setMode('list');
    setEditing(null);
    setConfirmDelete(null);
    setPassword('');
    setError('');
    setNotice('');
    setTestResult(null);
    onClose();
  }

  return <>{trigger(() => {
    dialog.current?.showModal();
    setOpen(true);
    setMode('list');
    void load();
  })}<dialog ref={dialog} className="profile-dialog mailbox-dialog" aria-labelledby="mailbox-settings-title"
    onClose={closeDialog} onKeyDown={(event) => event.stopPropagation()}
    onCancel={(event) => { event.stopPropagation(); if (busy) event.preventDefault(); }}>
    <div className="profile-heading">
      <h2 id="mailbox-settings-title" className="dialog-title-with-icon">
        <Mail size={18} aria-hidden="true" />
        <span>{mode === 'form' ? (editing ? '编辑授权邮箱' : '添加授权邮箱') : '邮箱管理'}</span>
      </h2>
      <button autoFocus type="button" className="icon-button" aria-label="关闭邮箱管理"
        disabled={!!busy} onClick={() => dialog.current?.close()}><X size={18} /></button>
    </div>

    {error && <p role="alert" className="error">{error}</p>}
    {notice && <p role="status" className="account-notice">{notice}</p>}

    {mode === 'list' ? (
      <div className="mailbox-list-view">
        <div className="mailbox-toolbar">
          <p className="muted mailbox-intro">授权个人邮箱后，对话和定时任务可通过内置「邮箱管理」技能拉取与总结邮件、读写附件、起草发送及整理收件箱（所有写操作均需确认）。</p>
          <div className="mailbox-toolbar-actions">
            <button type="button" disabled={loading || !!busy} onClick={() => void load()} aria-label="刷新邮箱列表">
              <RefreshCw size={14} aria-hidden="true" /> 刷新
            </button>
            <button type="button" className="primary" disabled={loading || !!busy} onClick={startCreate}>
              <Plus size={15} aria-hidden="true" /> 添加邮箱
            </button>
          </div>
        </div>

        {loading && !mailboxes.length && <p role="status" className="muted">正在读取已授权邮箱…</p>}
        {!loading && mailboxes.length === 0 && (
          <div className="mailbox-empty">
            <Mail size={28} aria-hidden="true" />
            <p>尚未添加任何个人授权邮箱。</p>
            <button type="button" className="primary" onClick={startCreate}><Plus size={15} aria-hidden="true" /> 立即添加邮箱</button>
          </div>
        )}

        {mailboxes.length > 0 && (
          <ul className="mailbox-list" aria-label="已授权邮箱列表">
            {mailboxes.map((item) => {
              const presetName = presets.find((p) => p.id === item.provider)?.name ?? item.provider;
              const isConfirming = confirmDelete?.id === item.id;
              return (
                <li key={item.id} className="mailbox-card" data-disabled={!item.enabled || undefined}>
                  <div className="mailbox-card-head">
                    <div className="mailbox-card-title">
                      <strong>{item.label}</strong>
                      <span className="muted">{item.email}</span>
                    </div>
                    <div className="mailbox-badges">
                      {item.isDefault && <span className="status-pill" data-tone="success">默认</span>}
                      <span className="status-pill" data-tone={item.enabled ? (item.lastVerifyStatus === 'failed' ? 'danger' : 'success') : 'neutral'}>
                        {!item.enabled ? '已停用' : item.lastVerifyStatus === 'verified' ? '已授权' : item.lastVerifyStatus === 'failed' ? '连接异常' : '未验证'}
                      </span>
                    </div>
                  </div>
                  <div className="mailbox-card-meta muted">
                    <span>{presetName}</span>
                    <span>IMAP: {item.imapHost}:{item.imapPort}</span>
                    <span>SMTP: {item.smtpHost}:{item.smtpPort}</span>
                  </div>
                  {isConfirming ? (
                    <div className="mailbox-delete-confirm">
                      <p>确认移除邮箱「{item.label}」？该邮箱下尚未执行的草稿卡片将失效。</p>
                      <div className="mailbox-card-actions">
                        <button type="button" disabled={!!busy} onClick={() => setConfirmDelete(null)}>取消</button>
                        <button type="button" className="danger-button" disabled={!!busy} onClick={() => void deleteItem(item)}>
                          {busy === `del:${item.id}` ? '移除中…' : '确认移除'}
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className="mailbox-card-actions">
                      {!item.isDefault && item.enabled && (
                        <button type="button" disabled={!!busy} onClick={() => void quickUpdate(item, { isDefault: true })}>
                          <Star size={14} aria-hidden="true" /> 设为默认
                        </button>
                      )}
                      <button type="button" disabled={!!busy} onClick={() => void testItem(item)}>
                        <Wifi size={14} aria-hidden="true" /> {busy === `test:${item.id}` ? '测试中…' : '测试连接'}
                      </button>
                      <button type="button" disabled={!!busy} onClick={() => void quickUpdate(item, { enabled: !item.enabled })}>
                        {item.enabled ? <><Pause size={14} aria-hidden="true" /> 停用</> : <><Play size={14} aria-hidden="true" /> 启用</>}
                      </button>
                      <button type="button" disabled={!!busy} onClick={() => startEdit(item)}>
                        <Pencil size={14} aria-hidden="true" /> 编辑
                      </button>
                      <button type="button" className="danger-button" disabled={!!busy} onClick={() => setConfirmDelete(item)}>
                        <Trash2 size={14} aria-hidden="true" /> 移除
                      </button>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    ) : (
      <form className="account-form mailbox-form" onSubmit={submitForm}>
        <label>邮箱服务商
          <select name="mailboxProvider" value={provider} disabled={!!busy}
            onChange={(event) => applyPreset(event.target.value)}>
            {presets.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
          {activePreset?.authHint && <small>{activePreset.authHint}</small>}
        </label>

        <div className="mailbox-grid">
          <label>邮箱别名
            <input name="mailboxLabel" value={label} maxLength={40} placeholder="如：工作邮箱、个人 QQ"
              disabled={!!busy} onChange={(event) => setLabel(event.target.value)} />
          </label>
          <label>邮箱地址
            <input name="mailboxEmail" type="email" value={email} maxLength={254} required placeholder="name@example.com"
              disabled={!!busy} onChange={(event) => {
                const next = event.target.value;
                if (!username || username === email) setUsername(next);
                setEmail(next);
              }} />
          </label>
        </div>

        <div className="mailbox-grid">
          <label>登录用户名
            <input name="mailboxUsername" value={username} maxLength={254} required
              disabled={!!busy} onChange={(event) => setUsername(event.target.value)} />
            <small>通常与邮箱地址相同</small>
          </label>
          <label>授权码 / 应用专用密码
            <input name="mailboxPassword" type="password" value={password} autoComplete="new-password" maxLength={4096}
              required={!editing} placeholder={editing ? '留空表示保持现有授权码' : '请输入授权码或应用专用密码'}
              disabled={!!busy} onChange={(event) => setPassword(event.target.value)} />
            {editing && <small>已安全保存。填写新值可更新授权码。</small>}
          </label>
        </div>

        <fieldset className="mailbox-server-group">
          <legend>IMAP 收件服务器</legend>
          <div className="mailbox-server-row">
            <label>主机
              <input name="imapHost" value={imapHost} maxLength={253} required disabled={!!busy}
                onChange={(event) => setImapHost(event.target.value)} placeholder="imap.example.com" />
            </label>
            <label>端口
              <input name="imapPort" type="number" min={1} max={65535} value={imapPort} required disabled={!!busy}
                onChange={(event) => setImapPort(Number(event.target.value))} />
            </label>
            <label>加密
              <select name="imapEncryption" value={imapEncryption} disabled={!!busy}
                onChange={(event) => setImapEncryption(event.target.value as 'tls' | 'starttls')}>
                <option value="tls">SSL / TLS</option>
                <option value="starttls">STARTTLS</option>
              </select>
            </label>
          </div>
        </fieldset>

        <fieldset className="mailbox-server-group">
          <legend>SMTP 发件服务器</legend>
          <div className="mailbox-server-row">
            <label>主机
              <input name="smtpHost" value={smtpHost} maxLength={253} required disabled={!!busy}
                onChange={(event) => setSmtpHost(event.target.value)} placeholder="smtp.example.com" />
            </label>
            <label>端口
              <input name="smtpPort" type="number" min={1} max={65535} value={smtpPort} required disabled={!!busy}
                onChange={(event) => setSmtpPort(Number(event.target.value))} />
            </label>
            <label>加密
              <select name="smtpEncryption" value={smtpEncryption} disabled={!!busy}
                onChange={(event) => setSmtpEncryption(event.target.value as 'tls' | 'starttls')}>
                <option value="tls">SSL / TLS</option>
                <option value="starttls">STARTTLS</option>
              </select>
            </label>
          </div>
        </fieldset>

        <label className="mailbox-checkbox">
          <input type="checkbox" checked={isDefault} disabled={!!busy}
            onChange={(event) => setIsDefault(event.target.checked)} />
          <span>设为默认邮箱（对话中未指明邮箱时自动使用）</span>
        </label>

        {testResult && (
          <div className="mailbox-test-status" role="status" data-ok={testResult.ok || undefined}>
            {testResult.ok && <CheckCircle2 size={15} aria-hidden="true" />}
            <span>IMAP: {testResult.imapOk ? '正常' : '失败'} · SMTP: {testResult.smtpOk ? '正常' : '失败'}</span>
          </div>
        )}

        <div className="preferences-actions">
          <button type="button" disabled={!!busy} onClick={() => { setMode('list'); setError(''); setNotice(''); setTestResult(null); }}>
            返回列表
          </button>
          <button type="button" disabled={!!busy || !email.trim() || !imapHost.trim() || !smtpHost.trim()}
            onClick={() => void runDraftTest()}>
            <Wifi size={14} aria-hidden="true" /> {busy === 'testing' ? '测试中…' : '测试连接'}
          </button>
          <button className="primary" disabled={!!busy || !email.trim() || !imapHost.trim() || !smtpHost.trim() || (!editing && !password.trim())}>
            <Save size={15} aria-hidden="true" /> {busy === 'saving' ? '验证并保存中…' : editing ? '保存修改' : '验证并授权保存'}
          </button>
        </div>
      </form>
    )}
  </dialog></>;
}
