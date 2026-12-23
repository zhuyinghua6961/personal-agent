import { useEffect, useRef, useState, type FormEvent, type RefObject } from 'react';
import { ChevronUp, KeyRound, LogOut, Mail, Monitor, Moon, Pencil, Plug, Radio, Save, SlidersHorizontal, Sun, Upload, UserRound, Wallet, X } from 'lucide-react';
import type { Api } from './conversations';
import { PreferencesDialog } from './Preferences';
import { QQSettings } from './QQSettings';
import { WalletDialog } from './WalletDialog';
import { MailboxSettings } from './MailboxSettings';
import { getThemePreference, setThemePreference, subscribeTheme, type ThemePreference } from '../../theme';
import { bindDialogLightDismiss } from '../../dialog';
import { showToast } from '../../toast';

type Profile = { nickname: string; avatarUrl: string };

function Avatar({ src }: { src?: string }) {
  const [failed, setFailed] = useState('');
  return <span className="avatar" aria-hidden="true">
    {src && failed !== src ? <img src={src} alt="" width={54} height={54} onError={() => setFailed(src)} /> : <UserRound size={16} />}
  </span>;
}

export function AccountMenu({ api, selfServiceEnabled, changePassword, signOut, openMCP, toggleRef: toggle }: {
  toggleRef: RefObject<HTMLButtonElement | null>; api: Api; selfServiceEnabled: boolean; changePassword: () => void; signOut: () => Promise<void>; openMCP: () => void;
}) {
  const [profile, setProfile] = useState<Profile>();
  const [billing, setBilling] = useState<{ wallet: boolean; redemption: boolean }>();
  const [theme, setTheme] = useState<ThemePreference>(getThemePreference);
  const [open, setOpen] = useState(false);
  const [nickname, setNickname] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [loadError, setLoadError] = useState('');
  const [notice, setNotice] = useState('');
  const dialog = useRef<HTMLDialogElement>(null);
  const pending = useRef<AbortController | null>(null);

  useEffect(() => subscribeTheme(setTheme), []);

  useEffect(() => {
    const el = dialog.current;
    if (!el) return;
    return bindDialogLightDismiss(el, () => { if (!busy) el.close(); }, () => !busy);
  }, [busy]);

  useEffect(() => {
    const controller = new AbortController();
    void api<{ wallet: boolean; redemption: boolean }>('/v1/billing/capabilities', { signal: controller.signal })
      .then((value) => { if (!controller.signal.aborted) setBilling(value); }).catch(() => undefined);
    return () => controller.abort();
  }, [api]);

  useEffect(() => {
    function refresh() {
      if (dialog.current?.open) return;
      pending.current?.abort();
      const controller = new AbortController();
      pending.current = controller;
      void api<Profile>('/v1/profile', { signal: controller.signal }).then((result) => {
        if (controller.signal.aborted) return;
        setProfile(result);
        setLoadError('');
      }).catch(() => {
        if (!controller.signal.aborted) setLoadError('无法读取用户资料。');
      });
    }
    refresh();
    window.addEventListener('focus', refresh);
    return () => {
      pending.current?.abort();
      window.removeEventListener('focus', refresh);
    };
  }, [api]);

  async function edit() {
    pending.current?.abort();
    setOpen(false);
    setError('');
    setNotice('');
    setNickname(profile?.nickname ?? '');
    dialog.current?.showModal();
    setBusy(true);
    try {
      const latest = await api<Profile>('/v1/profile');
      setProfile(latest);
      setNickname(latest.nickname);
      setLoadError('');
    } catch {
      setError('无法读取用户资料，请重试。');
    } finally {
      setBusy(false);
    }
  }

  async function save(path: string, options: RequestInit, message: string) {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      setProfile(await api<Profile>(path, options));
      setNotice(message);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '保存失败，请重试。');
    } finally {
      setBusy(false);
    }
  }

  function saveNickname(event: FormEvent) {
    event.preventDefault();
    if (!busy) void save('/v1/profile', { method: 'PATCH', body: JSON.stringify({ nickname }) }, '昵称已保存。');
  }

  function pickTheme(next: ThemePreference) {
    setThemePreference(next);
    showToast(next === 'system' ? '外观已跟随系统' : next === 'dark' ? '已切换至暗色模式' : '已切换至浅色模式');
  }

  return <div className="sidebar-account"
    onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false); }}
    onKeyDown={(event) => {
      if (event.key === 'Escape' && open && !dialog.current?.open) {
        event.stopPropagation();
        setOpen(false);
        toggle.current?.focus();
      }
    }}>
    {loadError && <p className="field-error" role="alert">{loadError}</p>}
    <div className="sidebar-theme-row" role="group" aria-label="外观主题">
      <span className="sidebar-theme-label">外观</span>
      <div className="theme-switcher">
        <button type="button" aria-label="跟随系统" title="跟随系统" aria-pressed={theme === 'system'} onClick={() => pickTheme('system')}><Monitor size={13} aria-hidden="true" /></button>
        <button type="button" aria-label="浅色模式" title="浅色模式" aria-pressed={theme === 'light'} onClick={() => pickTheme('light')}><Sun size={13} aria-hidden="true" /></button>
        <button type="button" aria-label="暗色模式" title="暗色模式" aria-pressed={theme === 'dark'} onClick={() => pickTheme('dark')}><Moon size={13} aria-hidden="true" /></button>
      </div>
    </div>
    <button ref={toggle} type="button" className="account-toggle" aria-label="账号菜单"
      aria-controls={open ? "account-menu" : undefined} aria-expanded={open} onClick={() => setOpen((value) => !value)}>
      <Avatar src={profile?.avatarUrl} /><span className="account-name" title={profile?.nickname}>{profile?.nickname ?? '当前账号'}</span>
      <ChevronUp size={15} aria-hidden="true" />
    </button>
    <WalletDialog api={api} redemption={billing?.redemption === true} onClose={() => toggle.current?.focus()} trigger={(showWallet) =>
    <MailboxSettings api={api} onClose={() => toggle.current?.focus()} trigger={(showMailboxes) =>
    <QQSettings api={api} onClose={() => toggle.current?.focus()} trigger={(showQQ) =>
    <PreferencesDialog api={api} onClose={() => toggle.current?.focus()} trigger={(showPreferences) =>
      open && <div className="account-menu" id="account-menu">
        <button type="button" onClick={() => void edit()}><Pencil size={15} aria-hidden="true" /> 编辑资料</button>
        <button type="button" onClick={() => { showPreferences(); setOpen(false); }}>
          <SlidersHorizontal size={15} aria-hidden="true" /> 个人偏好
        </button>
        <button type="button" onClick={() => { showMailboxes(); setOpen(false); }}>
          <Mail size={15} aria-hidden="true" /> 邮箱管理
        </button>
        <button type="button" onClick={() => { showQQ(); setOpen(false); }}>
          <Radio size={15} aria-hidden="true" /> IM 接入
        </button>
        <button type="button" onClick={() => { openMCP(); setOpen(false); }}><Plug size={15} aria-hidden="true" /> MCP 连接</button>
        {billing?.wallet && <button type="button" onClick={() => { showWallet(); setOpen(false); }}>
          <Wallet size={15} aria-hidden="true" /> 余额与用量
        </button>}
        {selfServiceEnabled && <button type="button" onClick={changePassword}><KeyRound size={15} aria-hidden="true" /> 修改密码</button>}
        <button type="button" className="menu-danger" onClick={() => void signOut().catch(() => setLoadError('退出失败，请重试。'))}>
          <LogOut size={15} aria-hidden="true" /> 退出登录
        </button>
      </div>} />} />} />} />
    <dialog ref={dialog} className="profile-dialog" aria-labelledby="profile-title" onClose={() => toggle.current?.focus()}
      onCancel={(event) => { event.stopPropagation(); if (busy) event.preventDefault(); }}
      onKeyDown={(event) => event.stopPropagation()}>
      <div className="profile-heading">
        <h2 id="profile-title" className="dialog-title-with-icon"><UserRound size={18} aria-hidden="true" /><span>编辑资料</span></h2>
        <button type="button" className="icon-button" aria-label="关闭资料" disabled={busy}
          onClick={() => dialog.current?.close()}><X size={18} /></button>
      </div>
      <div className="avatar-settings">
        <Avatar src={profile?.avatarUrl} />
        <label className="file-picker">
          <Upload size={15} aria-hidden="true" /> {profile?.avatarUrl ? '更换头像' : '上传头像'}
          <input type="file" accept="image/jpeg,image/png,image/gif,image/webp" disabled={busy} onChange={(event) => {
            const file = event.target.files?.[0];
            event.target.value = '';
            if (!file) return;
            const body = new FormData();
            body.append('file', file);
            void save('/v1/profile/avatar', { method: 'PUT', body }, '头像已保存。');
          }} />
        </label>
        <small className="muted">JPEG、PNG、GIF、WebP，最大 5 MiB</small>
      </div>
      <form className="account-form" onSubmit={saveNickname}>
        <label>昵称<input name="nickname" autoComplete="nickname" value={nickname} onChange={(event) => setNickname(event.target.value)} maxLength={64} required disabled={busy} /></label>
        {error && <p className="error" role="alert">{error}</p>}
        {notice && <p className="account-notice" role="status">{notice}</p>}
        <button className="primary" disabled={busy || !nickname.trim()}><Save size={15} aria-hidden="true" /> 保存昵称</button>
      </form>
    </dialog>
  </div>;
}
