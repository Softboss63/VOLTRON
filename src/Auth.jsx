import { useState } from 'react';
import voltronLogo from './assets/logo.svg';

export default function Auth({ onAuthenticated, onClose, initialMode = 'login' }) {
  const [mode, setMode] = useState(initialMode);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  async function submit(event) {
    event.preventDefault();
    setBusy(true); setError('');
    try {
      const response = await fetch(`/api/auth/${mode === 'signup' ? 'signup' : 'login'}`, {
        method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'Could not authenticate. Try again.');
      onAuthenticated(data.user);
    } catch (requestError) {
      setError(requestError instanceof TypeError
        ? 'Cannot reach Voltron. Check your connection and that the server is running, then try again.'
        : requestError.message);
    }
    finally { setBusy(false); }
  }
  return <div className="auth-screen" onMouseDown={event => { if (event.target === event.currentTarget) onClose?.(); }}>
    <section className="auth-card" role="dialog" aria-modal="true" aria-labelledby="auth-title">
      <button className="auth-close" type="button" aria-label="Close sign-in" onClick={onClose}>×</button>
      <div className="auth-brand"><img className="brand-logo" src={voltronLogo} alt="" width="34" height="34"/><span>voltron</span></div>
      <div className="auth-copy"><span className="auth-kicker">Match intelligence</span>
        <h1 id="auth-title">{mode === 'signup' ? 'Create your account' : 'Welcome back'}</h1>
        <p>{mode === 'signup' ? 'Save your bankroll journey, ticket history and picks to your account.' : 'Sign in to continue to your saved accounting and picks.'}</p>
      </div>
      <div className="auth-switch" role="tablist" aria-label="Account access">
        <button type="button" role="tab" aria-selected={mode === 'login'} onClick={() => { setMode('login'); setError(''); }}>Log in</button>
        <button type="button" role="tab" aria-selected={mode === 'signup'} onClick={() => { setMode('signup'); setError(''); }}>Sign up</button>
      </div>
      <form className="auth-form" onSubmit={submit}>
        <label>Email address<input type="email" name="email" autoComplete="email" autoCapitalize="none" spellCheck="false" value={email} onChange={event => setEmail(event.target.value)} required maxLength={254}/></label>
        <label>Password<input type="password" name="password" autoComplete={mode === 'signup' ? 'new-password' : 'current-password'} value={password} onChange={event => setPassword(event.target.value)} required minLength={8} maxLength={1024}/>
          {mode === 'signup' && <small>Use at least 8 characters.</small>}</label>
        {error && <p className="auth-error" role="alert">{error}</p>}
        <button className="auth-submit" type="submit" disabled={busy}>{busy ? 'Please wait…' : mode === 'signup' ? 'Create account' : 'Log in'}</button>
      </form>
      <p className="auth-session-note">Your session lasts up to seven days. Log out on shared devices.</p>
    </section>
    <p className="auth-footnote">Your email and password are used only to secure your Voltron account.</p>
  </div>;
}
