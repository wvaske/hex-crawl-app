import React, { useState } from 'react';
import { signIn, signUp, type Account } from '../api.js';
import { useAccount } from '../stores/account.js';
import { Button, Field, Input } from '../ui/kit.js';

/**
 * Sign in / create a login. Deliberately small: a username and a password,
 * no email. The caller decides what happens next (`onDone`) — usually asking
 * the server which seat this login owns.
 */
export function AccountForm({
  initialMode = 'signin',
  onDone,
  onCancel,
}: {
  initialMode?: 'signin' | 'signup';
  onDone: (account: Account) => void | Promise<void>;
  onCancel?: () => void;
}) {
  const [mode, setMode] = useState(initialMode);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const signup = mode === 'signup';

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (!username.trim() || !password) return;
    setBusy(true);
    setError(null);
    try {
      const account = await (signup ? signUp : signIn)(username.trim(), password);
      useAccount.getState().set(account);
      await onDone(account);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Sign-in failed');
      setBusy(false);
    }
  };

  return (
    <form onSubmit={submit} className="space-y-3">
      <Field label="Username">
        <Input
          value={username}
          onChange={(e) => setUsername(e.target.value)}
          autoComplete="username"
          autoCapitalize="none"
          maxLength={32}
        />
      </Field>
      <Field label={signup ? 'Password (8+ characters)' : 'Password'}>
        <Input
          type="password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          autoComplete={signup ? 'new-password' : 'current-password'}
          maxLength={200}
        />
      </Field>
      {error && <p className="text-sm text-ember-500">{error}</p>}
      <div className="flex gap-2">
        <Button
          type="submit"
          variant="primary"
          className="flex-1"
          disabled={busy || !username.trim() || !password}
        >
          {busy ? 'One moment…' : signup ? 'Create login' : 'Sign in'}
        </Button>
        {onCancel && (
          <Button type="button" variant="ghost" onClick={onCancel} disabled={busy}>
            Cancel
          </Button>
        )}
      </div>
      <button
        type="button"
        className="block w-full text-xs text-ink-400 hover:text-brass-300 cursor-pointer text-center"
        onClick={() => {
          setMode(signup ? 'signin' : 'signup');
          setError(null);
        }}
      >
        {signup ? 'Already have a login? Sign in' : 'No login yet? Create one'}
      </button>
    </form>
  );
}
