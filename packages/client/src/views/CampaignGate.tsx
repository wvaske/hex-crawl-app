import React, { useEffect, useState } from 'react';
import { useParams, useSearchParams } from 'react-router';
import { fetchCampaignInfo, joinCampaign, redeemSeatLink, type CampaignInfo } from '../api.js';
import { AccountForm } from '../components/AccountForm.js';
import { useAccount } from '../stores/account.js';
import { Button, Field, Input } from '../ui/kit.js';
import { TableView } from './TableView.js';

type GateState =
  | { phase: 'loading' }
  | { phase: 'error'; message: string }
  | { phase: 'join'; info: CampaignInfo }
  | { phase: 'ready' };

/**
 * Resolves seat access for /c/:campaignId, then renders the table. Three ways
 * in: the seat cookie this browser already holds, a login that owns a seat
 * here (the server hands back that seat's cookie), or an invite key to join
 * with. `?seat=<token>` is a DM's one-time sign-in link for a specific seat.
 */
export function CampaignGate() {
  const { campaignId } = useParams<{ campaignId: string }>();
  const [params, setParams] = useSearchParams();
  const key = params.get('key');
  const [gate, setGate] = useState<GateState>({ phase: 'loading' });
  /** Bumped to ask the server again, after signing in. */
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!campaignId) return;
    let cancelled = false;
    (async () => {
      let linkError: string | null = null;
      const seatToken = new URLSearchParams(window.location.search).get('seat');
      if (seatToken) {
        try {
          await redeemSeatLink(campaignId, seatToken);
        } catch (err) {
          linkError = err instanceof Error ? err.message : 'That sign-in link did not work.';
        }
        if (cancelled) return;
        // Spent either way: keep it out of the address bar and the history.
        setParams(
          (prev) => {
            const next = new URLSearchParams(prev);
            next.delete('seat');
            return next;
          },
          { replace: true },
        );
      }
      try {
        const info = await fetchCampaignInfo(campaignId, key);
        if (cancelled) return;
        useAccount.getState().set(info.account);
        if (info.seat) {
          setGate({ phase: 'ready' });
        } else if (info.keyRole) {
          setGate({ phase: 'join', info });
        } else {
          setGate({
            phase: 'error',
            message:
              linkError ??
              'This link is missing a valid invite key. Ask your DM to share the invite link again.',
          });
        }
      } catch (err) {
        if (cancelled) return;
        // The server answers 403 without saying who we are; find out, so the
        // error screen can offer the sign-in form or name the login.
        await useAccount.getState().refresh();
        if (cancelled) return;
        setGate({
          phase: 'error',
          message: linkError ?? (err instanceof Error ? err.message : 'Campaign not found'),
        });
      }
    })();
    return () => {
      cancelled = true;
    };
    // `setParams` is stable enough; re-running on it would refetch needlessly.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [campaignId, key, attempt]);

  if (!campaignId) return null;
  const retry = () => {
    setGate({ phase: 'loading' });
    setAttempt((n) => n + 1);
  };

  if (gate.phase === 'loading') {
    return <Centered><p className="text-ink-400 animate-pulse">Entering the wilds…</p></Centered>;
  }
  if (gate.phase === 'error') {
    return (
      <Centered>
        <div className="w-full max-w-sm px-6">
          <div className="text-center">
            <div className="text-4xl mb-3">🌫️</div>
            <p className="text-ink-200">{gate.message}</p>
          </div>
          <SignInToReturn onSignedIn={retry} />
        </div>
      </Centered>
    );
  }
  if (gate.phase === 'join') {
    return (
      <JoinForm
        campaignId={campaignId}
        info={gate.info}
        keyValue={key!}
        onJoined={() => setGate({ phase: 'ready' })}
        onSignedIn={retry}
      />
    );
  }
  return <TableView campaignId={campaignId} />;
}

/**
 * Shown when the browser has no way into the table: a login that owns a seat
 * here is one. Signed-in already means this login simply has no seat.
 */
function SignInToReturn({ onSignedIn }: { onSignedIn: () => void }) {
  const account = useAccount((s) => s.account);
  if (account) {
    return (
      <p className="text-xs text-ink-400 text-center mt-4">
        Signed in as <span className="text-ink-200">{account.username}</span>, but this login has
        no seat at this table yet. Open your DM's invite link to join.
      </p>
    );
  }
  return (
    <div className="mt-6 bg-ink-850/80 border border-ink-700 rounded-xl p-5">
      <p className="text-sm text-ink-200 mb-3">Played here before? Sign in to return to your seat.</p>
      <AccountForm onDone={onSignedIn} />
    </div>
  );
}

function Centered({ children }: { children: React.ReactNode }) {
  return (
    <div className="h-full overflow-y-auto flex">
      <div className="m-auto w-full flex justify-center py-6">{children}</div>
    </div>
  );
}

function JoinForm({
  campaignId,
  info,
  keyValue,
  onJoined,
  onSignedIn,
}: {
  campaignId: string;
  info: CampaignInfo;
  keyValue: string;
  onJoined: () => void;
  /** A login was just used: ask the server again — it may already own a seat here. */
  onSignedIn: () => void;
}) {
  const account = useAccount((s) => s.account);
  const [showLogin, setShowLogin] = useState(false);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    setBusy(true);
    try {
      await joinCampaign(campaignId, keyValue, name.trim());
      onJoined();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to join');
      setBusy(false);
    }
  };

  return (
    <Centered>
      <div className="w-full max-w-md px-6">
        <div className="text-center mb-6">
          <div className="text-4xl mb-2">⬡</div>
          <h1 className="text-2xl font-bold text-ink-100">{info.name}</h1>
          {info.description && <p className="text-ink-400 mt-1">{info.description}</p>}
          <p className="text-ink-300 mt-3">
            You've been invited {info.keyRole === 'dm' ? 'as the DM' : 'as a player'}.
          </p>
        </div>
        <form onSubmit={submit} className="bg-ink-850/80 border border-ink-700 rounded-xl p-5 space-y-4">
          <Field label="Your name">
            <Input value={name} onChange={(e) => setName(e.target.value)} autoFocus maxLength={60} placeholder="What shall we call you?" />
          </Field>
          {error && <p className="text-sm text-ember-500">{error}</p>}
          <Button type="submit" variant="primary" className="w-full" disabled={busy || !name.trim()}>
            {busy ? 'Joining…' : 'Join the table'}
          </Button>
        </form>
        <div className="mt-4 bg-ink-850/80 border border-ink-700 rounded-xl p-5">
          {account ? (
            <p className="text-xs text-ink-400 text-center">
              Signed in as <span className="text-ink-200">{account.username}</span>. Your seat and
              character will follow this login to any device.
            </p>
          ) : showLogin ? (
            <AccountForm onDone={onSignedIn} onCancel={() => setShowLogin(false)} />
          ) : (
            <>
              <p className="text-sm text-ink-200">Joined before, or play on more than one device?</p>
              <p className="text-xs text-ink-400 mt-1 mb-3">
                Sign in to go straight back to your seat and character. A login is optional, but
                without one your seat lives only in this browser.
              </p>
              <Button type="button" className="w-full" onClick={() => setShowLogin(true)}>
                Sign in or create a login
              </Button>
            </>
          )}
        </div>
      </div>
    </Centered>
  );
}
