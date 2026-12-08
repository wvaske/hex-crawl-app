import type { Context, Hono, Next } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { z } from 'zod';
import type { SeatRole } from '@hexcrawl/shared';
import { AccountError, SESSION_TTL_MS, type Account } from '../state/accounts.js';
import type { Store } from '../state/store.js';
import type { CampaignRuntime, SeatRecord } from '../state/runtime.js';
import type { Hub } from '../ws/hub.js';

/**
 * Optional logins over the seat-cookie model (state/accounts.ts explains the
 * split). Everything a login does for a campaign funnels through
 * `resolveSeat`: it turns "this browser is signed in" into "this browser holds
 * the cookie of the seat that account owns", after which the rest of the app
 * (HTTP routes, the WebSocket upgrade, plugins, uploads) is exactly as before.
 */

export const SESSION_COOKIE = 'hc_session';

export interface AccountDeps {
  store: Store;
  hub: Hub;
  /** The per-IP limiter for password attempts. */
  authRateLimit: (c: Context, next: Next) => Promise<Response | void>;
  getSeat: (c: { req: { raw: Request } }, runtime: CampaignRuntime) => SeatRecord | null;
  setSeatCookie: (c: never, runtime: CampaignRuntime, seat: SeatRecord) => void;
  seatCookieName: (campaignId: string) => string;
}

/** The signed-in account behind this request, if any. */
export function sessionAccount(c: Context, store: Store): Account | null {
  return store.accounts.accountForSession(getCookie(c, SESSION_COOKIE));
}

function isHttps(c: Context): boolean {
  return (
    new URL(c.req.url).protocol === 'https:' ||
    (c.req.header('x-forwarded-proto') ?? '').split(',')[0]?.trim() === 'https'
  );
}

function startSession(c: Context, store: Store, account: Account): void {
  setCookie(c, SESSION_COOKIE, store.accounts.createSession(account.id), {
    httpOnly: true,
    sameSite: 'Lax',
    secure: isHttps(c),
    path: '/',
    maxAge: Math.floor(SESSION_TTL_MS / 1000),
  });
}

/** Seats in `runtime` that belong to `accountId`. */
export function accountSeats(runtime: CampaignRuntime, accountId: string): SeatRecord[] {
  return [...runtime.seats.values()].filter((s) => s.accountId === accountId);
}

/**
 * The seat this request acts as in `runtime`, reconciling the seat cookie with
 * the login:
 *
 * - not signed in: whatever the seat cookie says (the pre-login behaviour);
 * - the cookie's seat already belongs to this account: that seat;
 * - the account owns a seat here but the browser holds another (or none): the
 *   account's seat wins and its cookie is set. This is the "new device" case,
 *   and the reason a character claim survives it;
 * - the account owns no seat here and the browser holds an unowned one: the
 *   seat is bound to the account, so the next device finds it.
 *
 * `preferRole` breaks the tie for an account that is both DM and player here.
 */
export function resolveSeat(
  c: Context,
  runtime: CampaignRuntime,
  deps: AccountDeps,
  preferRole: SeatRole | null = null,
): SeatRecord | null {
  const cookieSeat = deps.getSeat(c, runtime);
  const account = sessionAccount(c, deps.store);
  if (!account) return cookieSeat;
  if (cookieSeat?.accountId === account.id) return cookieSeat;
  const mine = accountSeats(runtime, account.id);
  if (mine.length > 0) {
    const seat =
      (preferRole && mine.find((s) => s.role === preferRole)) ||
      mine.find((s) => s.characterId) ||
      mine.find((s) => s.role === 'dm') ||
      mine[0]!;
    deps.setSeatCookie(c as never, runtime, seat);
    return seat;
  }
  if (cookieSeat && !cookieSeat.accountId) {
    deps.store.linkSeat(runtime, cookieSeat, account.id);
    deps.hub.scheduleSync(runtime); // the roster shows who has a login
  }
  return cookieSeat;
}

const Credentials = z.object({
  username: z.string().min(1).max(64),
  password: z.string().min(1).max(400),
});

export function mountAccountRoutes(app: Hono, deps: AccountDeps): void {
  const { store, authRateLimit } = deps;
  const publicAccount = (a: Account): { username: string } => ({ username: a.username });

  app.use('/api/account/*', async (c, next) => {
    c.header('Cache-Control', 'private, no-store');
    await next();
  });
  app.use('/api/account', async (c, next) => {
    c.header('Cache-Control', 'private, no-store');
    await next();
  });

  app.get('/api/account', (c) => {
    const account = sessionAccount(c, store);
    return c.json({ account: account ? publicAccount(account) : null });
  });

  app.post('/api/account/register', authRateLimit, async (c) => {
    const body = Credentials.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: 'Username and password required' }, 400);
    try {
      const account = await store.accounts.register(body.data.username, body.data.password);
      startSession(c, store, account);
      return c.json({ account: publicAccount(account) });
    } catch (err) {
      if (err instanceof AccountError) return c.json({ error: err.message }, 400);
      throw err;
    }
  });

  app.post('/api/account/login', authRateLimit, async (c) => {
    const body = Credentials.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: 'Username and password required' }, 400);
    const account = await store.accounts.verify(body.data.username, body.data.password);
    if (!account) return c.json({ error: 'Wrong username or password' }, 401);
    startSession(c, store, account);
    return c.json({ account: publicAccount(account) });
  });

  /**
   * Sign out of this browser: the session ends, and so do the seat cookies of
   * seats this account owns — otherwise the browser would stay seated and
   * "sign out" on a shared computer would mean nothing. Cookie-only seats
   * (never bound to a login) are left alone. Other devices signed in to the
   * same login keep their session and their seat.
   */
  app.post('/api/account/logout', (c) => {
    const token = getCookie(c, SESSION_COOKIE);
    const account = store.accounts.accountForSession(token);
    if (account) {
      for (const campaignId of store.accounts.campaignIdsFor(account.id)) {
        const runtime = store.getCampaign(campaignId);
        const seat = runtime && deps.getSeat(c, runtime);
        if (runtime && seat?.accountId === account.id) {
          deleteCookie(c, deps.seatCookieName(campaignId), { path: '/' });
          // Other tabs of this browser hold live sockets that never re-check
          // the cookie. Close the seat's connections: devices that are still
          // signed in reconnect on their own, this browser cannot.
          deps.hub.dropSeat(runtime, seat.id, 'Signed out');
        }
      }
    }
    store.accounts.endSession(token);
    deleteCookie(c, SESSION_COOKIE, { path: '/' });
    return c.json({ ok: true });
  });

  app.post('/api/account/password', authRateLimit, async (c) => {
    const account = sessionAccount(c, store);
    if (!account) return c.json({ error: 'Not signed in' }, 401);
    const body = z
      .object({ current: z.string().max(400), next: z.string().max(400) })
      .safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: 'Current and new password required' }, 400);
    if (!(await store.accounts.verify(account.username, body.data.current))) {
      return c.json({ error: 'Current password is wrong' }, 401);
    }
    try {
      await store.accounts.changePassword(account, body.data.next);
    } catch (err) {
      if (err instanceof AccountError) return c.json({ error: err.message }, 400);
      throw err;
    }
    // A changed password signs every other browser out — and that has to
    // include the seat cookies those browsers were handed, or they would stay
    // at the table. Rotate each owned seat's token, give this browser the new
    // one where it held the old, and close the seat's open connections.
    store.accounts.endOtherSessions(account.id, getCookie(c, SESSION_COOKIE) ?? null);
    for (const campaignId of store.accounts.campaignIdsFor(account.id)) {
      const runtime = store.getCampaign(campaignId);
      if (!runtime) continue;
      const held = deps.getSeat(c, runtime);
      for (const seat of accountSeats(runtime, account.id)) {
        runtime.rotateSeatToken(seat.id);
        if (held?.id === seat.id) deps.setSeatCookie(c as never, runtime, seat);
        deps.hub.dropSeat(runtime, seat.id, 'Password changed');
      }
    }
    return c.json({ ok: true });
  });

  /** The campaigns this account has a seat in — the bookmark replacement. */
  app.get('/api/account/campaigns', (c) => {
    const account = sessionAccount(c, store);
    if (!account) return c.json({ error: 'Not signed in' }, 401);
    const campaigns = [];
    for (const campaignId of store.accounts.campaignIdsFor(account.id)) {
      const runtime = store.getCampaign(campaignId);
      if (!runtime) continue;
      for (const seat of accountSeats(runtime, account.id)) {
        campaigns.push({
          campaignId,
          name: runtime.campaign.name,
          role: seat.role,
          seatName: seat.name,
          characterName:
            (seat.characterId && runtime.characters.get(seat.characterId)?.name) || null,
        });
      }
    }
    campaigns.sort((a, b) => a.name.localeCompare(b.name));
    return c.json({ campaigns });
  });
}
