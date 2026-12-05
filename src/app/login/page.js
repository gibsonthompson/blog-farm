'use client';
import { useState } from 'react';

export default function LoginPage() {
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(e) {
    e.preventDefault();
    setBusy(true); setError('');
    try {
      const res = await fetch('/api/login', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Could not log in');
      const next = new URLSearchParams(window.location.search).get('next');
      window.location.href = next && next.startsWith('/') ? next : '/';
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
  }

  return (
    <div className="login-wrap">
      <form className="card login-card stack" onSubmit={submit} style={{ gap: 14, padding: 24 }}>
        <div className="brand">
          <div className="brand-mark">BF</div>
          <div>
            <div className="brand-name">Blog Farm</div>
            <div className="brand-sub">Review and publish your blog posts</div>
          </div>
        </div>
        <div className="field">
          <label className="label" htmlFor="pw">Password</label>
          <input id="pw" className="input" type="password" autoComplete="current-password" autoFocus value={password} onChange={e => setPassword(e.target.value)} />
        </div>
        {error && <div className="notice notice-red">{error}</div>}
        <button className="btn btn-primary btn-lg btn-block" disabled={busy || !password}>{busy ? 'Logging In...' : 'Log In'}</button>
      </form>
    </div>
  );
}
