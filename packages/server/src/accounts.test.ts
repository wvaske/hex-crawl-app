import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDb } from './db/index.js';
import { Store } from './state/store.js';
import { createApp, seatCookieName } from './http/app.js';
import { SESSION_COOKIE } from './http/accounts.js';
import { SEAT_LINK_TTL_MS } from './state/runtime.js';
import { Hub } from './ws/hub.js';

/**
 * Optional logins: a signed-in browser gets back the seat its account owns,
 * so a character claim survives a new device or cleared cookies. Plus the
 * DM's one-time seat sign-in link, the recovery path that needs no login.
 */

let store: Store;
let campaign: ReturnType<Store['createCampaign']>;
let hub: Hub;
let app: ReturnType<typeof createApp>;
let clock = 1_700_000_000_000;

/** A browser: remembers cookies across requests. */
class Browser {
  jar = new Map<string, string>();

  async request(
    path: string,
    init: { method?: string; body?: unknown } = {},
  ): Promise<{ status: number; body: Record<string, any> }> {
    const res = await app.request(path, {
      method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
      headers: {
        'Content-Type': 'application/json',
        Cookie: [...this.jar].map(([k, v]) => `${k}=${v}`).join('; '),
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
    for (const line of res.headers.getSetCookie()) {
      const [pair] = line.split(';');
      const idx = pair!.indexOf('=');
      const name = pair!.slice(0, idx);
      const value = pair!.slice(idx + 1);
      if (value === '' || /max-age=0/i.test(line)) this.jar.delete(name);
      else this.jar.set(name, value);
    }
    return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, any> };
  }

  register(username: string, password = 'correct horse'): ReturnType<Browser['request']> {
    return this.request('/api/account/register', { body: { username, password } });
  }
  login(username: string, password = 'correct horse'): ReturnType<Browser['request']> {
    return this.request('/api/account/login', { body: { username, password } });
  }
  info(key?: string): ReturnType<Browser['request']> {
    return this.request(`/api/campaigns/${campaign.runtime.id}${key ? `?key=${key}` : ''}`);
  }
  join(name: string, key = campaign.runtime.playerSecret): ReturnType<Browser['request']> {
    return this.request(`/api/campaigns/${campaign.runtime.id}/join`, { body: { key, name } });
  }
  seatId(): string | null {
    const token = this.jar.get(seatCookieName(campaign.runtime.id));
    return store.findSeatByToken(campaign.runtime, token ?? null)?.id ?? null;
  }
}

function dmBrowser(): Browser {
  const dm = new Browser();
  dm.jar.set(seatCookieName(campaign.runtime.id), campaign.dmSeat.token);
  return dm;
}

function addCharacter(name: string): string {
  const id = `ch-${name}`;
  campaign.runtime.upsertCharacter({
    id, name, color: '#fff', glyph: name[0]!, speed: 30, skills: {}, ddbId: null,
    extra: {}, proficiencies: [],
  } as never);
  return id;
}

beforeEach(() => {
  store = new Store(createTestDb());
  campaign = store.createCampaign('Sunless Marches', 'DM');
  hub = new Hub();
  app = createApp(store, hub, { now: () => clock });
});

afterEach(() => store.db.close());

describe('accounts', () => {
  it('registers, signs in and out, and never stores the password or session token', async () => {
    const b = new Browser();
    expect((await b.request('/api/account')).body.account).toBeNull();
    const reg = await b.register('Mallory');
    expect(reg.status).toBe(200);
    expect(reg.body.account).toEqual({ username: 'Mallory' });
    expect((await b.request('/api/account')).body.account).toEqual({ username: 'Mallory' });

    const row = store.db.prepare('SELECT * FROM account').get() as Record<string, string>;
    expect(row.password_hash).toMatch(/^scrypt\$/);
    expect(JSON.stringify(row)).not.toContain('correct horse');
    const session = store.db.prepare('SELECT * FROM account_session').get() as Record<string, string>;
    expect(session.token_hash).not.toBe(b.jar.get(SESSION_COOKIE));

    await b.request('/api/account/logout', { method: 'POST' });
    expect(b.jar.has(SESSION_COOKIE)).toBe(false);
    expect((await b.request('/api/account')).body.account).toBeNull();

    expect((await b.login('mallory', 'wrong password')).status).toBe(401);
    expect((await b.login('nobody', 'correct horse')).status).toBe(401);
    expect((await b.login('  MALLORY ')).status).toBe(200); // case/space-insensitive
  });

  it('rejects duplicate usernames, bad usernames and short passwords', async () => {
    expect((await new Browser().register('Mallory')).status).toBe(200);
    const dup = await new Browser().register('mallory');
    expect(dup.status).toBe(400);
    expect(dup.body.error).toMatch(/taken/);
    expect((await new Browser().register('x')).status).toBe(400);
    expect((await new Browser().register('<script>')).status).toBe(400);
    expect((await new Browser().register('Trent', 'short')).status).toBe(400);
  });

  it('rate limits password attempts', async () => {
    app = createApp(store, hub, { rateLimits: { auth: { limit: 2, windowMs: 60_000 } } });
    const b = new Browser();
    expect((await b.login('a', 'b')).status).toBe(401);
    expect((await b.login('a', 'b')).status).toBe(401);
    expect((await b.login('a', 'b')).status).toBe(429);
  });

  it('survives a restart: accounts, sessions and seat links reload from the database', async () => {
    const b = new Browser();
    await b.register('Mallory');
    await b.join('Mallory');
    const seatId = b.seatId();
    const reloaded = new Store(store.db);
    const account = reloaded.accounts.accountForSession(b.jar.get(SESSION_COOKIE));
    expect(account?.username).toBe('Mallory');
    expect(reloaded.getCampaign(campaign.runtime.id)!.seats.get(seatId!)!.accountId).toBe(account!.id);
    expect(reloaded.accounts.campaignIdsFor(account!.id)).toEqual([campaign.runtime.id]);
  });

  it('changing the password needs the current one and signs other browsers out', async () => {
    const a = new Browser();
    await a.register('Mallory');
    const b = new Browser();
    await b.login('Mallory');
    expect(
      (await a.request('/api/account/password', { body: { current: 'nope', next: 'new password!' } })).status,
    ).toBe(401);
    expect(
      (await a.request('/api/account/password', { body: { current: 'correct horse', next: 'new password!' } })).status,
    ).toBe(200);
    expect((await a.request('/api/account')).body.account).not.toBeNull();
    expect((await b.request('/api/account')).body.account).toBeNull();
    expect((await new Browser().login('Mallory')).status).toBe(401);
    expect((await new Browser().login('Mallory', 'new password!')).status).toBe(200);
  });
});

describe('keeping a character claim across devices', () => {
  it('a signed-in player who joins gets the same seat, and character, on a new device', async () => {
    const laptop = new Browser();
    await laptop.register('Mallory');
    await laptop.join('Mallory');
    const seatId = laptop.seatId()!;
    const characterId = addCharacter('Brannigan');
    campaign.runtime.claimCharacter(seatId, characterId);

    // New device: no seat cookie, no invite key in the URL — just the login.
    const phone = new Browser();
    expect((await phone.info()).status).toBe(403);
    await phone.login('Mallory');
    const info = await phone.info();
    expect(info.status).toBe(200);
    expect(info.body.seat).toMatchObject({ id: seatId, characterId, hasLogin: true });
    expect(info.body.account).toEqual({ username: 'Mallory' });
    expect(phone.seatId()).toBe(seatId);
    // Joining again through the invite link reuses it too: no second seat.
    expect((await phone.join('Mallory again')).body.seatId).toBe(seatId);
    expect(campaign.runtime.seats.size).toBe(2);
  });

  it('an existing cookie-only seat is bound to the account the first time its browser signs in', async () => {
    const laptop = new Browser();
    await laptop.join('Mallory'); // joined the old way, no login
    const seatId = laptop.seatId()!;
    const characterId = addCharacter('Brannigan');
    campaign.runtime.claimCharacter(seatId, characterId);
    expect(campaign.runtime.seatsPublic().find((s) => s.id === seatId)!.hasLogin).toBe(false);

    await laptop.register('Mallory');
    expect((await laptop.info()).body.seat.id).toBe(seatId);
    expect(campaign.runtime.seatsPublic().find((s) => s.id === seatId)!.hasLogin).toBe(true);

    // Cookies cleared: signing back in restores the seat instead of stranding the claim.
    const wiped = new Browser();
    await wiped.login('Mallory');
    expect((await wiped.info(campaign.runtime.playerSecret)).body.seat).toMatchObject({
      id: seatId,
      characterId,
    });
  });

  it("the account's seat wins over a fresh seat the browser joined before signing in", async () => {
    const laptop = new Browser();
    await laptop.register('Mallory');
    await laptop.join('Mallory');
    const original = laptop.seatId()!;

    const phone = new Browser();
    await phone.join('Mallory (phone)'); // re-joined as a stranger first
    const stray = phone.seatId()!;
    expect(stray).not.toBe(original);
    await phone.login('Mallory');
    expect((await phone.info()).body.seat.id).toBe(original);
    expect(phone.seatId()).toBe(original);
    // The stray seat is not silently bound to the account.
    expect(campaign.runtime.seats.get(stray)!.accountId ?? null).toBeNull();
  });

  it("never hands one account another account's seat", async () => {
    const mallory = new Browser();
    await mallory.register('Mallory');
    await mallory.join('Mallory');
    const trent = new Browser();
    await trent.register('Trent');
    expect((await trent.info()).status).toBe(403);
    await trent.join('Trent');
    expect(trent.seatId()).not.toBe(mallory.seatId());
    // Trent signing in on Mallory's browser does not take her seat over.
    const shared = new Browser();
    shared.jar.set(seatCookieName(campaign.runtime.id), mallory.jar.get(seatCookieName(campaign.runtime.id))!);
    await shared.login('Trent');
    expect((await shared.info()).body.seat.id).toBe(trent.seatId());
    expect(campaign.runtime.seats.get(mallory.seatId()!)!.accountId).not.toBe(
      campaign.runtime.seats.get(trent.seatId()!)!.accountId,
    );
  });

  it('keeps a DM seat and a player seat apart for one account, by invite role', async () => {
    const b = new Browser();
    await b.register('Wes');
    await b.join('Wes', campaign.runtime.dmSecret);
    const dmSeat = b.seatId()!;
    expect(campaign.runtime.seats.get(dmSeat)!.role).toBe('dm');
    const fresh = new Browser();
    await fresh.login('Wes');
    expect((await fresh.info()).body.seat).toMatchObject({ id: dmSeat, role: 'dm' });
  });

  it('signing out drops the seats the login owns from this browser, but not cookie-only seats', async () => {
    const b = new Browser();
    await b.register('Mallory');
    await b.join('Mallory');
    expect(b.seatId()).not.toBeNull();
    await b.request('/api/account/logout', { method: 'POST' });
    expect(b.seatId()).toBeNull();
    expect((await b.info()).status).toBe(403);

    const guest = new Browser();
    await guest.join('Guest');
    await guest.request('/api/account/logout', { method: 'POST' });
    expect(guest.seatId()).not.toBeNull();
  });

  it('signing out closes the open connections of the seats it leaves', async () => {
    const b = new Browser();
    await b.register('Mallory');
    await b.join('Mallory');
    const seatId = b.seatId()!;
    const drop = vi.spyOn(hub, 'dropSeat');
    await b.request('/api/account/logout', { method: 'POST' });
    expect(drop).toHaveBeenCalledWith(campaign.runtime, seatId, 'Signed out');
  });

  it('a password change revokes the seat cookies other browsers hold, not this one', async () => {
    const laptop = new Browser();
    await laptop.register('Mallory');
    await laptop.join('Mallory');
    const seatId = laptop.seatId()!;
    const phone = new Browser();
    await phone.login('Mallory');
    expect((await phone.info()).body.seat.id).toBe(seatId);
    const drop = vi.spyOn(hub, 'dropSeat');

    await laptop.request('/api/account/password', {
      body: { current: 'correct horse', next: 'new password!' },
    });
    // The phone's session AND its seat cookie are dead: no way back in.
    expect(phone.seatId()).toBeNull();
    expect((await phone.info()).status).toBe(403);
    expect(drop).toHaveBeenCalledWith(campaign.runtime, seatId, 'Password changed');
    // The laptop that changed it carries on in the same seat.
    expect(laptop.seatId()).toBe(seatId);
    expect((await laptop.info()).body.seat.id).toBe(seatId);
  });

  it('lists the campaigns an account is seated in', async () => {
    const b = new Browser();
    expect((await b.request('/api/account/campaigns')).status).toBe(401);
    await b.register('Mallory');
    await b.join('Mallory');
    campaign.runtime.claimCharacter(b.seatId()!, addCharacter('Brannigan'));
    store.createCampaign('Someone else’s table', 'Other DM');
    const { body } = await b.request('/api/account/campaigns');
    expect(body.campaigns).toEqual([
      {
        campaignId: campaign.runtime.id,
        name: 'Sunless Marches',
        role: 'player',
        seatName: 'Mallory',
        characterName: 'Brannigan',
      },
    ]);
    // A seat the DM removed drops out of the list.
    campaign.runtime.deleteSeat(b.seatId()!);
    expect((await b.request('/api/account/campaigns')).body.campaigns).toEqual([]);
  });

  it('does not export account ids with the seats', async () => {
    const b = new Browser();
    await b.register('Mallory');
    await b.join('Mallory');
    const res = await app.request(`/api/campaigns/${campaign.runtime.id}/export?key=${campaign.runtime.dmSecret}`);
    const text = await res.text();
    expect(text).not.toContain('account_id');
  });
});

describe('DM seat sign-in links', () => {
  const linkFor = async (seatId: string, as = dmBrowser()): Promise<{ status: number; token: string }> => {
    const res = await as.request(`/api/campaigns/${campaign.runtime.id}/seats/${seatId}/link`, {
      method: 'POST',
    });
    return { status: res.status, token: res.body.token };
  };
  const redeem = (b: Browser, token: string): ReturnType<Browser['request']> =>
    b.request(`/api/campaigns/${campaign.runtime.id}/seat-link`, { body: { token } });

  it('only the DM can mint one', async () => {
    const player = new Browser();
    await player.join('Mallory');
    expect((await linkFor(player.seatId()!, player)).status).toBe(403);
    expect((await linkFor(player.seatId()!, new Browser())).status).toBe(403);
    expect((await linkFor('nope')).status).toBe(404);
  });

  it('seats whoever opens it as that seat, once', async () => {
    const old = new Browser();
    await old.join('Mallory');
    const seatId = old.seatId()!;
    const characterId = addCharacter('Brannigan');
    campaign.runtime.claimCharacter(seatId, characterId);

    const { token } = await linkFor(seatId);
    const phone = new Browser();
    expect((await redeem(phone, token)).body).toEqual({ seatId, role: 'player' });
    expect((await phone.info()).body.seat).toMatchObject({ id: seatId, characterId });
    expect((await redeem(new Browser(), token)).status).toBe(403); // spent
    expect((await redeem(new Browser(), 'made-up')).status).toBe(403);
  });

  it('expires, and a newer link replaces an older one', async () => {
    const old = new Browser();
    await old.join('Mallory');
    const first = await linkFor(old.seatId()!);
    const second = await linkFor(old.seatId()!);
    expect((await redeem(new Browser(), first.token)).status).toBe(403);
    clock += SEAT_LINK_TTL_MS + 1;
    expect((await redeem(new Browser(), second.token)).status).toBe(403);
  });

  it('rebinds the seat to the login of whoever redeems it (forgotten password)', async () => {
    const old = new Browser();
    await old.register('Mallory');
    await old.join('Mallory');
    const seatId = old.seatId()!;

    // Forgot the password: new account, DM sends a link for the old seat.
    const phone = new Browser();
    await phone.register('Mallory2');
    await phone.join('Mallory again');
    const stray = phone.seatId()!;
    await redeem(phone, (await linkFor(seatId)).token);
    expect((await phone.info()).body.seat.id).toBe(seatId);
    const fresh = new Browser();
    await fresh.login('Mallory2');
    expect((await fresh.info()).body.seat.id).toBe(seatId);
    expect(campaign.runtime.seats.get(stray)!.accountId ?? null).toBeNull();
    // The old login no longer leads to the seat.
    const stale = new Browser();
    await stale.login('Mallory');
    expect((await stale.info()).status).toBe(403);

    // A signed-out redeemer changes nothing about who owns the seat.
    const guest = new Browser();
    await redeem(guest, (await linkFor(seatId)).token);
    expect(guest.seatId()).toBe(seatId);
    const owner = store.accounts.accountForSession(fresh.jar.get(SESSION_COOKIE))!.id;
    expect(campaign.runtime.seats.get(seatId)!.accountId).toBe(owner);
  });
});
