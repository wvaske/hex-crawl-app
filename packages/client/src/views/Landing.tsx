import React, { useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import {
  createCampaign,
  fetchInstanceInfo,
  fetchMyCampaigns,
  signOut,
  type MyCampaign,
} from '../api.js';
import { AccountForm } from '../components/AccountForm.js';
import { useAccount } from '../stores/account.js';
import { Button, Field, Input } from '../ui/kit.js';

export function Landing() {
  const [name, setName] = useState('');
  const [dmName, setDmName] = useState('');
  const [createPassword, setCreatePassword] = useState('');
  /** Set by the operator via CREATE_PASSWORD; probed from /api/instance. */
  const [createGated, setCreateGated] = useState(false);
  const [busy, setBusy] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const navigate = useNavigate();

  useEffect(() => {
    void fetchInstanceInfo().then((info) => setCreateGated(info.createGated));
  }, []);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const result = await createCampaign(name.trim(), dmName.trim() || 'DM', createPassword);
      navigate(`/c/${result.campaignId}?key=${result.dmKey}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create campaign');
      setBusy(false);
    }
  };

  /** Restore a `hexcrawl-*.json` export as a brand-new campaign. */
  const restore = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setRestoring(true);
    setError(null);
    try {
      const form = new FormData();
      form.append('file', file);
      form.append('dmName', dmName.trim() || 'DM');
      // Restore creates a campaign, so it passes the same instance gate.
      if (createPassword) form.append('createPassword', createPassword);
      const res = await fetch('/api/campaigns/import', { method: 'POST', body: form });
      const body = (await res.json().catch(() => ({}))) as {
        error?: string;
        campaignId?: string;
        dmKey?: string;
      };
      if (!res.ok || !body.campaignId) throw new Error(body.error ?? `Restore failed (${res.status})`);
      navigate(`/c/${body.campaignId}?key=${body.dmKey}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to restore backup');
      setRestoring(false);
    }
  };

  return (
    <div className="h-full overflow-y-auto flex bg-[radial-gradient(ellipse_at_top,#1d2230_0%,#0b0d12_65%)]">
      <div className="w-full max-w-md px-6 py-8 m-auto">
        <div className="text-center mb-8">
          <div className="text-5xl mb-3">⬡</div>
          <h1 className="text-3xl font-bold tracking-tight text-ink-100">HexCrawl VTT</h1>
          <p className="text-ink-400 mt-2">
            Fog of war, wandering encounters, and skill-gated discoveries — a virtual tabletop
            built for hex crawl exploration.
          </p>
        </div>
        <YourCampaigns />
        <form
          onSubmit={submit}
          className="bg-ink-850/80 border border-ink-700 rounded-xl p-5 space-y-4 shadow-xl"
        >
          <Field label="Campaign name">
            <Input
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="The Sunless Marches"
              autoFocus
              maxLength={120}
            />
          </Field>
          <Field label="Your name (as DM)">
            <Input
              value={dmName}
              onChange={(e) => setDmName(e.target.value)}
              placeholder="DM"
              maxLength={60}
            />
          </Field>
          {createGated && (
            <Field label="Instance password">
              <Input
                type="password"
                value={createPassword}
                onChange={(e) => setCreatePassword(e.target.value)}
                placeholder="Set by whoever runs this server"
                maxLength={200}
              />
            </Field>
          )}
          {error && <p className="text-sm text-ember-500">{error}</p>}
          <Button
            type="submit"
            variant="primary"
            className="w-full"
            disabled={busy || restoring || !name.trim() || (createGated && !createPassword)}
          >
            {busy ? 'Creating…' : 'Create campaign'}
          </Button>
          <p className="text-xs text-ink-400 text-center">
            You'll get a DM link and a player invite link. A login is optional.
          </p>
          <div className="pt-3 border-t border-ink-700 space-y-2">
            <input
              ref={fileInput}
              type="file"
              accept="application/json,.json"
              className="hidden"
              onChange={restore}
            />
            <Button
              type="button"
              className="w-full"
              disabled={busy || restoring || (createGated && !createPassword)}
              onClick={() => fileInput.current?.click()}
            >
              {restoring ? 'Restoring…' : 'Restore from backup'}
            </Button>
            <p className="text-xs text-ink-400 text-center">
              Loads a <code>hexcrawl-*.json</code> export as a new campaign with new invite links.
            </p>
          </div>
        </form>
      </div>
    </div>
  );
}

/**
 * The way back in without a bookmarked secret link: sign in, and every table
 * this login has a seat at is one click away.
 */
function YourCampaigns() {
  const account = useAccount((s) => s.account);
  const loaded = useAccount((s) => s.loaded);
  const [campaigns, setCampaigns] = useState<MyCampaign[] | null>(null);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    void useAccount.getState().refresh();
  }, []);
  useEffect(() => {
    if (!account) {
      setCampaigns(null);
      return;
    }
    void fetchMyCampaigns().then(setCampaigns);
  }, [account]);

  if (!loaded) return null;
  if (!account) {
    return (
      <div className="mb-4 bg-ink-850/80 border border-ink-700 rounded-xl p-5 shadow-xl">
        {open ? (
          <AccountForm onDone={() => setOpen(false)} onCancel={() => setOpen(false)} />
        ) : (
          <div className="flex items-center gap-3">
            <p className="text-sm text-ink-300 flex-1">Already playing? Sign in to find your tables.</p>
            <Button type="button" size="sm" onClick={() => setOpen(true)}>
              Sign in
            </Button>
          </div>
        )}
      </div>
    );
  }
  return (
    <div className="mb-4 bg-ink-850/80 border border-ink-700 rounded-xl p-5 shadow-xl">
      <div className="flex items-center gap-2 mb-2">
        <h2 className="text-sm font-semibold text-ink-100 flex-1">Your campaigns</h2>
        <span className="text-xs text-ink-400 truncate">{account.username}</span>
        <button
          className="text-xs text-ink-400 hover:text-brass-300 cursor-pointer"
          onClick={() => void signOut().then(() => useAccount.getState().set(null))}
        >
          Sign out
        </button>
      </div>
      {campaigns === null ? (
        <p className="text-xs text-ink-400 animate-pulse">Looking…</p>
      ) : campaigns.length === 0 ? (
        <p className="text-xs text-ink-400">
          No tables yet. Open a DM's invite link while signed in and it will show up here.
        </p>
      ) : (
        <ul className="space-y-1">
          {campaigns.map((c) => (
            <li key={`${c.campaignId}:${c.role}`}>
              <Link
                to={`/c/${c.campaignId}`}
                className="flex items-center gap-2 rounded-md px-2.5 py-2 bg-ink-900/60 hover:bg-ink-700/60 border border-ink-700"
              >
                <span className="text-sm text-ink-100 truncate flex-1">{c.name}</span>
                <span className="text-xs text-ink-400 truncate">
                  {c.role === 'dm' ? 'DM' : (c.characterName ?? c.seatName)}
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
