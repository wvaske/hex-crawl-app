import React, { useEffect, useState } from 'react';
import { fetchCampaignInfo, signOut } from '../api.js';
import { useAccount } from '../stores/account.js';
import { useSession } from '../stores/session.js';
import { Button } from '../ui/kit.js';
import { AccountForm } from './AccountForm.js';

/**
 * The login, as seen from inside a table. Signed out, it is the nudge that
 * fixes "I had to re-claim my character": creating a login binds this seat to
 * it, so any other browser that signs in lands on the same seat. Signed in,
 * it is one quiet line and a sign-out.
 */
export function AccountCard({
  campaignId,
  show,
}: {
  campaignId: string;
  /** Which of the two states this placement renders; the other renders nothing. */
  show: 'signedOut' | 'signedIn';
}) {
  const account = useAccount((s) => s.account);
  const loaded = useAccount((s) => s.loaded);
  const seatId = useSession((s) => s.seatId);
  const mySeat = useSession((s) => s.state?.seats.find((seat) => seat.id === s.seatId));
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (!useAccount.getState().loaded) void useAccount.getState().refresh();
  }, []);

  if (!loaded || (account ? show !== 'signedIn' : show !== 'signedOut')) return null;

  /**
   * Ask the server which seat this login owns here. Usually it binds the seat
   * we are already in; if the login already owned another seat at this table,
   * the server has switched this browser to it and the table must reload.
   */
  const afterSignIn = async () => {
    setOpen(false);
    const info = await fetchCampaignInfo(campaignId, null).catch(() => null);
    if (info?.seat && info.seat.id !== seatId) window.location.reload();
  };

  const leave = async () => {
    const seated = mySeat?.hasLogin
      ? ' This browser will leave the table until you sign in again.'
      : '';
    if (!confirm(`Sign out of ${account?.username}?${seated}`)) return;
    await signOut();
    window.location.reload();
  };

  if (account) {
    return (
      <div className="mt-4 pt-3 border-t border-ink-700 flex items-center gap-2 text-xs text-ink-400">
        <span
          className="truncate"
          title={mySeat?.hasLogin ? 'Your seat follows this login to any device' : undefined}
        >
          🔑 Signed in as <span className="text-ink-200">{account.username}</span>
        </span>
        <span className="flex-1" />
        <button className="hover:text-brass-300 cursor-pointer shrink-0" onClick={() => void leave()}>
          Sign out
        </button>
      </div>
    );
  }

  return (
    <div className="mb-4 rounded-lg border border-brass-500/40 bg-brass-500/10 p-3">
      <p className="text-sm font-semibold text-ink-100">🔑 Keep your seat on any device</p>
      <p className="text-xs text-ink-300 mt-1 mb-2.5">
        Right now your seat{mySeat?.characterId ? ' and character live' : ' lives'} only in this
        browser. Create a login and you can sign in from a phone, another computer, or after
        clearing cookies, and land right back here.
      </p>
      {open ? (
        <AccountForm initialMode="signup" onDone={afterSignIn} onCancel={() => setOpen(false)} />
      ) : (
        <Button size="sm" variant="primary" className="w-full" onClick={() => setOpen(true)}>
          Create a login
        </Button>
      )}
    </div>
  );
}
