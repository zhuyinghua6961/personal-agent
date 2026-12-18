import { useEffect, useRef, useState, type FormEvent } from 'react';
import { CircleAlert, LogIn, RefreshCw } from 'lucide-react';
import { readTaskRunLocation } from './taskRunLocation';
import { PasswordField } from './PasswordField';

export function Login({ signedIn }: { signedIn: () => void }) {
  const [challenge, setChallenge] = useState<{ id: string; image: string }>();
  const [phase, setPhase] = useState<'challenge' | 'login' | 'idle'>('challenge');
  const busy = phase !== 'idle';
  const [error, setError] = useState('');
  const code = useRef<HTMLInputElement>(null);

  async function refresh(previousId?: string) {
    setPhase('challenge');
    setChallenge(undefined);
    if (code.current) code.current.value = '';
    try {
      const response = await fetch('/v1/session/challenge', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ previousId }),
      });
      if (!response.ok) throw new Error((await response.json().catch(() => null))?.error?.message || '验证码加载失败，请刷新重试。');
      setChallenge(await response.json());
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '无法加载数字验证码。');
    } finally {
      setPhase('idle');
    }
  }
  useEffect(() => { void refresh(); }, []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!challenge || busy) return;
    const fields = Object.fromEntries(new FormData(event.currentTarget));
    setPhase('login');
    setError('');
    try {
      const response = await fetch('/v1/session/login', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...fields, challengeId: challenge.id,
          adminPath: new URLSearchParams(location.search).get('adminPath') }),
      });
      const result = await response.json().catch(() => null);
      if (!response.ok || !result) throw new Error(result?.error?.message || '登录失败，请重试。');
      if (!readTaskRunLocation() && result.path.startsWith('/admin/')) {
        location.replace(result.path);
        return;
      }
      signedIn();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '无法登录，请重试。');
      await refresh(challenge.id);
      code.current?.focus();
    }
  }

  return <form className="account-form login-form" onSubmit={(event) => void submit(event)}>
    <label>用户名<input name="username" autoComplete="username" autoCapitalize="none" spellCheck={false} maxLength={255} required /></label>
    <PasswordField id="login-password" name="password" label="密码" autoComplete="current-password" required />
    <div className="login-code">
      <label htmlFor="login-code">数字验证码</label>
      <div className="login-code-controls">
        <input id="login-code" ref={code} name="code" inputMode="numeric" autoComplete="off" spellCheck={false} aria-describedby={error ? "login-error" : undefined}
          pattern="[0-9]{6}" maxLength={6} required />
        <button type="button" className="challenge-refresh" disabled={busy} onClick={() => { setError(''); void refresh(challenge?.id).then(() => code.current?.focus()); }}
          aria-label="刷新数字验证码" title="刷新数字验证码">
          <span className="challenge-image">
            {challenge ? <img src={challenge.image} alt="六位数字验证码" width={164} height={46} /> :
              <span>{phase === 'challenge' ? '加载中…' : '刷新验证码'}</span>}
          </span>
          <RefreshCw size={16} aria-hidden="true" />
        </button>
      </div>
    </div>
    {error && <p id="login-error" role="alert" className="error"><CircleAlert size={16} aria-hidden="true" />{error}</p>}
    <button className="primary" disabled={busy || !challenge}><LogIn size={16} aria-hidden="true" /> {phase === 'login' ? '正在登录…' : '登录'}</button>
  </form>;
}
