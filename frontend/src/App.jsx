import { useCallback, useEffect, useState } from 'react';
import AppShell from './components/AppShell.jsx';
import LoginView from './components/LoginView.jsx';
import { NoticeProvider } from './components/Notice.jsx';
import { api } from './lib/api.js';

const TOKEN_KEY = 'manga-trace-token';

export default function App() {
  const [token, setToken] = useState(() => sessionStorage.getItem(TOKEN_KEY) || '');
  const [profile, setProfile] = useState(null);

  useEffect(() => {
    if (!token) {
      setProfile(null);
      return undefined;
    }
    let cancelled = false;
    api('/api/v1/auth/me', { token })
      .then((user) => { if (!cancelled) setProfile(user); })
      .catch(() => {
        if (cancelled) return;
        sessionStorage.removeItem(TOKEN_KEY);
        setToken('');
        setProfile(null);
      });
    return () => { cancelled = true; };
  }, [token]);

  const enter = useCallback((nextToken) => {
    sessionStorage.setItem(TOKEN_KEY, nextToken);
    setProfile(null);
    setToken(nextToken);
  }, []);

  const leave = useCallback(() => {
    sessionStorage.removeItem(TOKEN_KEY);
    setProfile(null);
    setToken('');
  }, []);

  return (
    <NoticeProvider>
      {token && profile ? <AppShell token={token} profile={profile} onLogout={leave} /> :
        token ? <main className="app-loading" role="status">Carregando perfil…</main> : <LoginView onAuthenticated={enter} />}
    </NoticeProvider>
  );
}
