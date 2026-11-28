import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Eye, EyeOff, RefreshCw } from 'lucide-react';

export function Login({ signedIn }: { signedIn: () => void }) {
  const [challenge, setChallenge] = useState<{ id: string; image: string }>();
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const [passwordVisible, setPasswordVisible] = useState(false);
  const code = useRef<HTMLInputElement>(null);

  async function refresh(previousId?: string) {
    setBusy(true);
    setChallenge(undefined);
    if (code.current) code.current.value = '';
    try {
      const response = await fetch('/v1/session/challenge', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ previousId }),
      });
      if (!response.ok) throw new Error((await response.json()).error.message);
      setChallenge(await response.json());
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '无法加载数字验证码。');
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => { void refresh(); }, []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!challenge || busy) return;
    const fields = Object.fromEntries(new FormData(event.currentTarget));
    setBusy(true);
    setError('');
    try {
      const response = await fetch('/v1/session/login', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...fields, challengeId: challenge.id,
          adminPath: new URLSearchParams(location.search).get('adminPath') }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error.message);
      if (result.path.startsWith('/admin/')) {
        location.replace(result.path);
        return;
      }
      signedIn();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '无法登录，请重试。');
      await refresh(challenge.id);
    }
  }

  return <form className="account-form login-form" onSubmit={(event) => void submit(event)}>
    {error && <p role="alert" className="error">{error}</p>}
    <label>用户名<input name="username" autoComplete="username" maxLength={255} required /></label>
    <div className="password-field">
      <label htmlFor="login-password">密码</label>
      <div className="password-control">
        <input id="login-password" name="password" type={passwordVisible ? 'text' : 'password'}
          autoComplete="current-password" spellCheck={false} autoCapitalize="none" required />
        <button type="button" className="icon-button" aria-controls="login-password"
          aria-label={passwordVisible ? '隐藏密码' : '显示密码'} title={passwordVisible ? '隐藏密码' : '显示密码'}
          onClick={() => setPasswordVisible((visible) => !visible)}>
          {passwordVisible ? <EyeOff size={17} /> : <Eye size={17} />}
        </button>
      </div>
    </div>
    <div className="login-code">
      <label htmlFor="login-code">数字验证码</label>
      <div className="login-code-controls">
        <input id="login-code" ref={code} name="code" inputMode="numeric" autoComplete="off"
          pattern="[0-9]{6}" maxLength={6} required />
        <button type="button" className="challenge-refresh" disabled={busy} onClick={() => { setError(''); void refresh(challenge?.id); }}
          aria-label="刷新数字验证码" title="刷新数字验证码">
          <span className="challenge-image">
            {challenge && <img src={challenge.image} alt="六位数字验证码" width={164} height={46} />}
          </span>
          <RefreshCw size={16} aria-hidden="true" />
        </button>
      </div>
    </div>
    <button className="primary" disabled={busy || !challenge}>登录</button>
  </form>;
}
