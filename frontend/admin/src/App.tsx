import { useCallback, useEffect, useMemo, useRef, useState, type ComponentType } from 'react';
import type { User } from 'oidc-client-ts';
import { BookOpenText, ChevronRight, CircleAlert, Command, Cpu, LogIn, LogOut, Megaphone, UsersRound } from 'lucide-react';
import { Navigate, NavLink, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { type AdminAccount, type AdminPageProps, ApiError, createAdminApi, errorMessage } from './api';
import { callbackPath, manager } from './session';
import Accounts from './features/accounts';
import Audit from './features/audit';

const featurePages = import.meta.glob<ComponentType<AdminPageProps>>([
  './features/models/index.tsx', './features/announcements/index.tsx',
], { eager: true, import: 'default' });
const Models = featurePages['./features/models/index.tsx'] ?? (() => <Unavailable title="模型配置" />);
const Announcements = featurePages['./features/announcements/index.tsx'] ?? (() => <Unavailable title="站内公告" />);

const navigation = [
  { path: '/accounts', label: '账号', icon: UsersRound, ownerOnly: false },
  { path: '/models', label: '模型配置', icon: Cpu, ownerOnly: false },
  { path: '/announcements', label: '站内公告', icon: Megaphone, ownerOnly: false },
  { path: '/audit', label: '操作日志', icon: BookOpenText, ownerOnly: true },
] as const;

export function App() {
  const [user, setUser] = useState<User | null>(null);
  const [account, setAccount] = useState<AdminAccount | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [identityVersion, setIdentityVersion] = useState(0);
  const location = useLocation();
  const navigate = useNavigate();
  const navigateRef = useRef(navigate);
  useEffect(() => { navigateRef.current = navigate; }, [navigate]);

  useEffect(() => {
    const selected = manager;
    if (!selected) {
      setError('缺少身份服务配置。');
      setLoading(false);
      return;
    }
    let active = true;
    const callback = window.location.pathname === callbackPath;
    const expired = () => {
      void selected.removeUser();
      setUser(null);
      setAccount(null);
      setError('登录已过期，请重新登录。');
    };
    selected.events.addAccessTokenExpired(expired);
    const session = callback ? selected.signinRedirectCallback() : selected.getUser();
    void session.then((current) => {
      if (!active) return;
      if (current?.expired) expired();
      else setUser(current);
      if (callback) {
        const returnTo = (current?.state as { returnTo?: string } | undefined)?.returnTo;
        navigateRef.current(navigation.some(({ path }) => path === returnTo) ? returnTo! : '/accounts', { replace: true });
      }
    }).catch(() => {
      if (!active) return;
      if (callback) navigateRef.current('/accounts', { replace: true });
      setError('身份服务登录失败，请重试。');
    }).finally(() => { if (active) setLoading(false); });
    return () => {
      active = false;
      selected.events.removeAccessTokenExpired(expired);
    };
  }, []);

  const sessionError = useCallback((failure: ApiError) => {
    void manager?.removeUser();
    setUser(null);
    setAccount(null);
    setError(errorMessage(failure));
  }, []);
  const api = useMemo(() => user ? createAdminApi(user.access_token, sessionError) : null, [user, sessionError]);

  useEffect(() => {
    if (!api) return;
    const controller = new AbortController();
    void api<AdminAccount>('/v1/admin/me', { signal: controller.signal })
      .then((identity) => { if (!controller.signal.aborted) { setAccount(identity); setError(''); } })
      .catch((failure: unknown) => {
        if (!controller.signal.aborted) sessionError(failure instanceof ApiError
          ? failure : new ApiError(0, 'NETWORK_ERROR', '无法连接后台服务，请重新登录。'));
      });
    return () => controller.abort();
  }, [api, identityVersion, sessionError]);

  async function login() {
    if (!manager) return;
    setError('');
    setBusy(true);
    try {
      await manager.signinRedirect({ state: { returnTo: location.pathname } });
    } catch {
      setError('无法打开身份服务，请重试。');
      setBusy(false);
    }
  }

  async function logout() {
    setBusy(true);
    setUser(null);
    setAccount(null);
    setError('');
    try {
      if (!manager) return;
      const selected = manager;
      const endSession = await selected.metadataService.getEndSessionEndpoint().catch(() => undefined);
      if (endSession && user) {
        await selected.signoutRedirect({ id_token_hint: user.id_token });
      } else {
        await selected.removeUser();
      }
    } catch {
      await manager?.removeUser();
    } finally {
      setBusy(false);
    }
  }

  if (!account || !api) {
    return <main className="login-frame">
      <div className="login-panel">
        <Brand />
        <h1>管理后台登录</h1>
        {error && <p className="error" role="alert"><CircleAlert size={17} />{error}</p>}
        {loading || user
          ? <p role="status" className="muted">正在验证登录…</p>
          : <button className="primary" disabled={busy || !manager} onClick={() => void login()}><LogIn size={17} />{busy ? '正在跳转…' : '通过身份服务登录'}</button>}
      </div>
    </main>;
  }

  const pages = navigation.filter((page) => !page.ownerOnly || account.role === 'owner');
  const current = pages.find((page) => page.path === location.pathname) ?? pages[0];
  const props = { account, api };
  return <div className="workspace">
    <aside className="sidebar">
      <Brand />
      <nav aria-label="管理后台">
        {pages.map(({ path, label, icon: Icon }) => <NavLink key={path} to={path}><Icon size={18} />{label}</NavLink>)}
      </nav>
      <div className="profile">
        <div><strong title={account.email ?? account.id}>{account.email ?? account.id}</strong><span>{account.role === 'owner' ? '所有者' : '运营管理员'}</span></div>
        <button className="icon-button" aria-label="退出登录" title="退出登录" onClick={() => void logout()}><LogOut size={18} /></button>
      </div>
    </aside>
    <div className="work-area">
      <header className="topbar"><span>管理后台</span><ChevronRight size={14} /><strong>{current.label}</strong></header>
      <main className="content">
        <Routes>
          <Route path="/accounts" element={<Accounts {...props} onIdentityChanged={() => setIdentityVersion((version) => version + 1)} />} />
          <Route path="/models" element={<Models {...props} />} />
          <Route path="/announcements" element={<Announcements {...props} />} />
          <Route path="/audit" element={account.role === 'owner' ? <Audit {...props} /> : <Navigate to="/accounts" replace />} />
          <Route path="*" element={<Navigate to="/accounts" replace />} />
        </Routes>
      </main>
    </div>
  </div>;
}

function Brand() {
  return <div className="brand"><span className="brand-mark"><Command size={19} /></span><strong>Personal Agent</strong></div>;
}

function Unavailable({ title }: { title: string }) {
  return <><h1>{title}</h1><p className="muted">此页面暂未开放。</p></>;
}
