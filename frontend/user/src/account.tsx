import { useEffect, useState, type FormEvent } from 'react';

export const selfServiceEnabled = import.meta.env.VITE_ACCOUNT_SELF_SERVICE === 'true';
export const passwordUpdated = '密码已更新，请重新登录';
const titles = { register: '注册账号', reset: '找回密码', change: '修改密码' } as const;

export function AccountForm({ purpose, token, finished, close }: {
  purpose: keyof typeof titles; token?: string; finished: (message: string) => void; close?: () => void;
}) {
  const [email, setEmail] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [sent, setSent] = useState(false);
  const [remaining, setRemaining] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const change = purpose === 'change';
  const register = purpose === 'register';
  const root = '/v1/account/' + purpose;

  useEffect(() => {
    if (!token) return;
    const controller = new AbortController();
    void fetch(root + '/email', { signal: controller.signal, headers: { Authorization: 'Bearer ' + token } })
      .then(async (response) => {
        if (!response.ok) throw new Error(response.status === 400 ? '当前账号需要已验证的邮箱。' : '无法读取已验证邮箱，请重试。');
        setEmail((await response.json()).email);
      }).catch((failure) => {
        if (!controller.signal.aborted) setError(failure.message);
      });
    return () => controller.abort();
  }, [root, token]);

  useEffect(() => {
    if (!remaining) return;
    const next = setTimeout(() => setRemaining(remaining - 1), 1000);
    return () => clearTimeout(next);
  }, [remaining]);

  async function submit(send: boolean) {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const response = await fetch(root + (send ? '/code' : '/confirm'), {
        method: 'POST', headers: { 'Content-Type': 'application/json', ...(token && { Authorization: 'Bearer ' + token }) },
        body: JSON.stringify({ ...(!change && { email }), ...(!send && { code, password, ...(register && { username }) }) }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        if (send && response.status === 429) {
          setRemaining(Number(response.headers.get('Retry-After')) || 60);
          setSent(true);
        }
        const fallback = send ? '发送失败，请稍后重试。' : '操作失败，请重试。';
        throw new Error(response.status >= 500 ? fallback : data.error?.message || fallback);
      }
      if (send) {
        setSent(true);
        setRemaining(data.retryAfter || 60);
        setNotice(purpose === 'reset' ? '若邮箱可用于找回密码，验证码将发送到该邮箱。' : '验证码已发送，请查收。');
      } else {
        finished(register ? '注册成功，请登录。' : passwordUpdated);
      }
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '操作失败，请重试。');
    } finally {
      setBusy(false);
    }
  }

  function sendCode(form: HTMLFormElement | null) {
    if (form?.querySelector<HTMLInputElement>('#account-email')?.reportValidity()) void submit(true);
  }

  function confirm(event: FormEvent) {
    event.preventDefault();
    void submit(false);
  }

  return <section aria-label={titles[purpose]} className="account-section">
    <h2>{titles[purpose]}</h2>
    <form className="account-form" onSubmit={confirm}>
      {register && <label>用户名<input autoComplete="username" value={username}
        onChange={(event) => setUsername(event.target.value)} minLength={3} maxLength={64} required /></label>}
      <label>{change ? '已验证邮箱' : '邮箱'}<input id="account-email" type="email" autoComplete="email" required
        value={email} maxLength={254} readOnly={change} onChange={(event) => setEmail(event.target.value)} /></label>
      <div className="account-code">
        <label>邮箱验证码<input autoComplete="one-time-code" inputMode="numeric" pattern="[0-9]{6}"
          value={code} maxLength={6} onChange={(event) => setCode(event.target.value)} required /></label>
        <button type="button" disabled={busy || remaining > 0 || !email}
          onClick={(event) => sendCode(event.currentTarget.form)}>
          {remaining ? `重新发送（${remaining} 秒）` : sent ? '重新发送' : '发送验证码'}
        </button>
      </div>
      <label>{register ? '密码' : '新密码'}<input type="password" autoComplete="new-password" value={password}
        minLength={12} maxLength={128} required onChange={(event) => setPassword(event.target.value)} /></label>
      <small>密码长度为 12–128 个字符。</small>
      {notice && <p role="status">{notice}</p>}
      {error && <p role="alert" className="error">{error}</p>}
      <div className="account-actions">
        <button className="primary" disabled={busy || !email}>{register ? '注册账号' : '更新密码'}</button>
        {close ? <button type="button" onClick={close}>返回对话</button> : <a href="/?signedOut=1">返回登录</a>}
      </div>
    </form>
  </section>;
}
