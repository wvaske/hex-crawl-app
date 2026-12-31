import { Hono, type Context, type Next } from 'hono';
import { getConnInfo } from '@hono/node-server/conninfo';
import { getCookie, setCookie } from 'hono/cookie';
import { bodyLimit } from 'hono/body-limit';
import { stream } from 'hono/streaming';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { nanoid } from 'nanoid';
import { z } from 'zod';
import type { Content, ImageLayer, Token } from '@hexcrawl/shared';
import {
  ContentTypeSchema,
  GateSchema,
  TrailNoteSchema,
  convertHex,
  nextSeriesLabel,
  RetinueSchema,
  pixelToHex,
  seededRng,
  type Rng,
} from '@hexcrawl/shared';
import { evaluateKnowledge } from '../engine/knowledge.js';
import { deliverDiscoveries } from '../engine/deliver.js';
import { evaluateTrails } from '../engine/trails.js';
import { discoverCampaigns, mintToken, stopConnector } from '../engine/ddbGameLog.js';
import { fetchDdbCharacter, parseDdbId } from '../engine/ddb.js';
import { generateSettlementClues } from '../engine/settlements.js';
import { followGroupJourney, planRoute } from '../engine/travellers.js';
import {
  CREATE_PASSWORD,
  MAX_UPLOAD_BYTES,
  RATE_LIMIT_CREATE,
  RATE_LIMIT_AUTH,
  RATE_LIMIT_EXPORT,
  RATE_LIMIT_IMPORT,
  RATE_LIMIT_JOIN,
  RATE_LIMIT_WINDOW_MS,
  MAX_IMPORT_BYTES,
  TRUST_PROXY,
  UPLOAD_QUOTA_BYTES,
  UPLOADS_DIR,
  DDB_GAMELOG,
} from '../config.js';
import {
  exportCampaignChunks,
  exportFileName,
  exportReadPlan,
  importCampaign,
} from './portability.js';
import { fetchWikiPage, isWikiError, wikiApiEndpoint } from './wiki.js';
import {
  WIKI_BOT_SECRET,
  WikiError,
  forgetWikiSession,
  wikiBotStatus,
  wikiLogin,
} from '../engine/wikiBot.js';
import { mountPlugins } from '../plugins/host.js';
import { installedPlugins } from '../plugins/registry.js';
import {
  RateLimiter,
  clientIp,
  dirSizeBytes,
  extensionFor,
  secretEquals,
  sniffImage,
  type RateLimitRule,
} from './security.js';
import type { Store } from '../state/store.js';
import type { CampaignRuntime, SeatRecord } from '../state/runtime.js';
import type { Hub } from '../ws/hub.js';
import type { SnapshotStatus } from '../engine/snapshots.js';
import {
  accountSeats,
  mountAccountRoutes,
  resolveSeat,
  sessionAccount,
  type AccountDeps,
} from './accounts.js';

export function seatCookieName(campaignId: string): string {
  return `hc_seat_${campaignId}`;
}

/**
 * Remote socket address, or null when there is none (unit tests drive the app
 * through `app.request`, which has no connection behind it).
 */
function socketAddress(c: Context): string | null {
  try {
    return getConnInfo(c).remote.address ?? null;
  } catch {
    return null;
  }
}

/**
 * Test/embedding overrides for the public-instance hardening. Production passes
 * nothing and the values come from the environment (`config.ts`).
 */
export interface SecurityOptions {
  /** Non-empty = campaign creation and restore require this password. */
  createPassword?: string;
  uploadQuotaBytes?: number;
  /** Largest backup archive the import endpoint accepts. Defaults to MAX_IMPORT_MB. */
  maxImportBytes?: number;
  /** Where uploaded images live. Defaults to config's UPLOADS_DIR. */
  uploadsDir?: string;
  trustProxy?: boolean;
  rateLimits?: Partial<Record<RateLimitName, RateLimitRule>>;
  /** Injectable clock so tests can step past a rate-limit window. */
  now?: () => number;
  /** Dice source handed to plugin actions. Production passes the server's RNG. */
  rng?: Rng;
  /** Reported under `snapshot` in /api/health (engine/snapshots.ts). */
  snapshotStatus?: () => SnapshotStatus;
}

type RateLimitName = 'create' | 'import' | 'join' | 'export' | 'auth';

export function createApp(store: Store, hub: Hub, security: SecurityOptions = {}): Hono {
  const app = new Hono();

  // -- hardening: per-IP rate limits, create gate, upload quota --------------

  const createPassword = security.createPassword ?? CREATE_PASSWORD;
  const uploadQuotaBytes = security.uploadQuotaBytes ?? UPLOAD_QUOTA_BYTES;
  const maxImportBytes = security.maxImportBytes ?? MAX_IMPORT_BYTES;
  const uploadsDir = security.uploadsDir ?? UPLOADS_DIR;
  const trustProxy = security.trustProxy ?? TRUST_PROXY;
  const now = security.now ?? Date.now;
  const window = RATE_LIMIT_WINDOW_MS;
  const rule = (name: RateLimitName, limit: number): RateLimitRule =>
    security.rateLimits?.[name] ?? { limit, windowMs: window };
  const limiters: Record<RateLimitName, RateLimiter> = {
    create: new RateLimiter(rule('create', RATE_LIMIT_CREATE), now),
    import: new RateLimiter(rule('import', RATE_LIMIT_IMPORT), now),
    join: new RateLimiter(rule('join', RATE_LIMIT_JOIN), now),
    export: new RateLimiter(rule('export', RATE_LIMIT_EXPORT), now),
    auth: new RateLimiter(rule('auth', RATE_LIMIT_AUTH), now),
  };

  /** Hono middleware: 429 (with Retry-After) once an IP outruns the window. */
  const rateLimit =
    (name: RateLimitName) =>
    async (c: Context, next: Next): Promise<Response | void> => {
      const ip = clientIp(c.req.raw, socketAddress(c), trustProxy);
      const verdict = limiters[name].check(ip);
      if (!verdict.ok) {
        c.header('Retry-After', String(verdict.retryAfterSec));
        return c.json({ error: `Too many requests — try again in ${verdict.retryAfterSec}s` }, 429);
      }
      await next();
    };

  /** True when the instance is open, or the caller sent the right password. */
  const createAllowed = (supplied: unknown): boolean =>
    !createPassword || (typeof supplied === 'string' && secretEquals(createPassword, supplied));

  /** Advertise instance-level policy to the Landing page (no secrets). */
  app.get('/api/instance', (c) => c.json({ createGated: Boolean(createPassword) }));

  const getSeat = (c: { req: { raw: Request } }, runtime: CampaignRuntime): SeatRecord | null => {
    const token = getCookie(c as never, seatCookieName(runtime.id)) ?? null;
    return store.findSeatByToken(runtime, token);
  };

  const setSeatCookie = (c: never, runtime: CampaignRuntime, seat: SeatRecord): void => {
    setCookie(c, seatCookieName(runtime.id), seat.token, {
      httpOnly: true,
      sameSite: 'Lax',
      path: '/',
      maxAge: 60 * 60 * 24 * 365,
    });
  };

  // -- optional logins (http/accounts.ts) ------------------------------------

  const accountDeps: AccountDeps = {
    store,
    hub,
    authRateLimit: rateLimit('auth'),
    getSeat,
    setSeatCookie,
    seatCookieName,
  };
  mountAccountRoutes(app, accountDeps);

  // -- campaign lifecycle ----------------------------------------------------

  app.post('/api/campaigns', rateLimit('create'), async (c) => {
    const body = z
      .object({
        name: z.string().min(1).max(120),
        dmName: z.string().min(1).max(60).default('DM'),
        /** Only required when the instance sets CREATE_PASSWORD. */
        createPassword: z.string().max(200).optional(),
      })
      .safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: 'Campaign name required' }, 400);
    if (!createAllowed(body.data.createPassword)) {
      return c.json({ error: 'Wrong instance password' }, 403);
    }
    const { runtime, dmSeat } = store.createCampaign(body.data.name, body.data.dmName);
    setSeatCookie(c as never, runtime, dmSeat);
    return c.json({
      campaignId: runtime.id,
      dmKey: runtime.dmSecret,
      playerKey: runtime.playerSecret,
    });
  });

  // -- portability: export / import -----------------------------------------
  // Registered before the SPA fallback below; `/api/*` also gets an explicit
  // 404 so a wrong method or typo can never fall through to index.html.

  /**
   * Full campaign archive (rows + base64 images) as one JSON attachment.
   * Auth: DM seat cookie, or `?key=<dmSecret>` so cron/curl can pull it.
   */
  app.get('/api/campaigns/:id/export', rateLimit('export'), (c) => {
    // `param('id')` widens to `string | undefined` once middleware is chained.
    const runtime = store.getCampaign(c.req.param('id') ?? '');
    if (!runtime) return c.json({ error: 'Campaign not found' }, 404);
    const key = c.req.query('key');
    const seat = getSeat(c, runtime);
    if (key !== runtime.dmSecret && seat?.role !== 'dm') return c.json({ error: 'DM only' }, 403);
    c.header('Content-Type', 'application/json; charset=utf-8');
    c.header('Content-Disposition', `attachment; filename="${exportFileName(runtime.id)}"`);
    c.header('Cache-Control', 'no-store');
    return stream(c, async (s) => {
      // The export generator reads rows straight from the database (that is the
      // point — the archive is the schema). On a driver with async reads the
      // rows have to be pulled into the read cache first; `withReadCache` keeps
      // that cache in scope across the writes below. SQLite streams directly.
      const withReadCache = store.db.withReadCache?.bind(store.db);
      const write = async (): Promise<void> => {
        for (const chunk of exportCampaignChunks(store.db, runtime.id, uploadsDir)) {
          await s.write(chunk);
        }
      };
      if (!withReadCache) return write();
      await withReadCache(async (prime) => {
        await prime(() => exportReadPlan(store.db, runtime.id));
        await write();
      });
    });
  });

  /**
   * Restore an archive as a NEW campaign (fresh ids and invite keys) and seat
   * the caller as its DM. Accepts multipart (`file` field, from the Landing
   * page picker) or a raw JSON body (from curl).
   */
  app.post(
    '/api/campaigns/import',
    rateLimit('import'),
    bodyLimit({
      maxSize: maxImportBytes,
      onError: (c) =>
        c.json(
          { error: `Backup too large (max ${Math.round(maxImportBytes / 1024 / 1024)}MB)` },
          413,
        ),
    }),
    async (c) => {
      const contentType = c.req.header('Content-Type') ?? '';
      let raw: unknown;
      let dmName = 'DM';
      // Restoring a backup creates a campaign, so it passes the same gate as
      // POST /api/campaigns — otherwise the gate is trivially side-stepped.
      let supplied: unknown;
      try {
        if (contentType.includes('multipart/form-data')) {
          const body = await c.req.parseBody();
          const file = body.file;
          if (!(file instanceof File)) return c.json({ error: 'No backup file' }, 400);
          if (typeof body.dmName === 'string' && body.dmName.trim()) {
            dmName = body.dmName.trim().slice(0, 60);
          }
          supplied = body.createPassword;
          if (!createAllowed(supplied)) return c.json({ error: 'Wrong instance password' }, 403);
          raw = JSON.parse(await file.text());
        } else {
          raw = await c.req.json();
          supplied = (raw as { createPassword?: unknown } | null)?.createPassword;
          if (!createAllowed(supplied)) return c.json({ error: 'Wrong instance password' }, 403);
        }
      } catch {
        return c.json({ error: 'Backup file is not valid JSON' }, 400);
      }

      let result;
      try {
        result = importCampaign(store.db, raw, { uploadsDir });
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : 'Import failed' }, 400);
      }
      // The importer writes rows behind the runtime's back, so the campaign has
      // to be read back in. `loadCampaign` awaits that read (and, on Postgres,
      // the queued inserts) instead of assuming it can happen synchronously.
      store.forget(result.campaignId);
      const runtime = await store.loadCampaign(result.campaignId);
      if (!runtime) return c.json({ error: 'Import failed to load' }, 500);
      const dmSeat = runtime.createSeat('dm', dmName);
      setSeatCookie(c as never, runtime, dmSeat);
      return c.json({
        campaignId: runtime.id,
        dmKey: runtime.dmSecret,
        playerKey: runtime.playerSecret,
        imported: result.counts,
      });
    },
  );

  app.get('/api/campaigns/:id', async (c, next) => {
    c.header('Cache-Control', 'private, no-store');
    c.header('Vary', 'Cookie');
    const runtime = store.getCampaign(c.req.param('id') ?? '');
    // Reloading a seated table is not an invite-key probe. Players behind
    // one NAT must not lock each other out by refreshing their browsers.
    if (runtime && getSeat(c, runtime)) return next();
    return rateLimit('join')(c, next);
  }, (c) => {
    const runtime = store.getCampaign(c.req.param('id') ?? '');
    if (!runtime) return c.json({ error: 'Campaign not found' }, 404);
    const key = c.req.query('key') ?? null;
    const invited =
      key && secretEquals(key, runtime.dmSecret) ? 'dm'
        : key && secretEquals(key, runtime.playerSecret) ? 'player' : null;
    // A signed-in browser is handed the seat its account owns here, which is
    // how a character claim follows a player to a new device.
    const seat = resolveSeat(c, runtime, accountDeps, invited);
    const account = sessionAccount(c, store);
    // Seated browsers need no invite verdict (and must not become an
    // unthrottled key oracle just because their reloads bypass the limiter).
    const keyRole = seat ? null : invited;
    if (!seat && !keyRole) {
      return c.json({ error: 'A valid invite link or campaign seat is required. Ask your DM for an invite.' }, 403);
    }
    return c.json({
      campaignId: runtime.id,
      name: runtime.campaign.name,
      description: runtime.campaign.settings.description,
      keyRole,
      account: account ? { username: account.username } : null,
      seat: seat
        ? {
            id: seat.id,
            role: seat.role,
            name: seat.name,
            characterId: seat.characterId,
            hasLogin: Boolean(seat.accountId),
          }
        : null,
      characters: [...runtime.characters.values()].map((ch) => ({
        id: ch.id,
        name: ch.name,
        color: ch.color,
        glyph: ch.glyph,
        claimedBy: [...runtime.seats.values()].find((s) => s.characterId === ch.id)?.name ?? null,
      })),
    });
  });

  app.post('/api/campaigns/:id/join', rateLimit('join'), async (c) => {
    const runtime = store.getCampaign(c.req.param('id') ?? '');
    if (!runtime) return c.json({ error: 'Campaign not found' }, 404);
    const body = z
      .object({ key: z.string(), name: z.string().min(1).max(60) })
      .safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: 'Name required' }, 400);
    const role =
      body.data.key === runtime.dmSecret
        ? 'dm'
        : body.data.key === runtime.playerSecret
          ? 'player'
          : null;
    if (!role) return c.json({ error: 'Invalid invite link' }, 403);
    // Reuse an existing seat if this browser (or its login) already has one.
    const existing = resolveSeat(c, runtime, accountDeps, role);
    if (existing && (existing.role === role || existing.role === 'dm')) {
      return c.json({ seatId: existing.id, role: existing.role });
    }
    const account = sessionAccount(c, store);
    const seat = runtime.createSeat(role, body.data.name, account?.id ?? null);
    if (account) store.accounts.noteCampaign(account.id, runtime.id);
    setSeatCookie(c as never, runtime, seat);
    hub.scheduleSync(runtime);
    return c.json({ seatId: seat.id, role: seat.role });
  });

  /**
   * DM: mint a one-time sign-in link for a seat. Whoever opens it becomes that
   * seat — character, notes and all — which is the recovery path for a player
   * who lost their browser's seat and has no login (or forgot it).
   */
  app.post('/api/campaigns/:id/seats/:seatId/link', (c) => {
    const runtime = store.getCampaign(c.req.param('id'));
    if (!runtime) return c.json({ error: 'Campaign not found' }, 404);
    if (getSeat(c, runtime)?.role !== 'dm') return c.json({ error: 'DM only' }, 403);
    const seatId = c.req.param('seatId');
    if (!runtime.seats.has(seatId)) return c.json({ error: 'Seat not found' }, 404);
    return c.json({ token: runtime.issueSeatLink(seatId, now()) });
  });

  /**
   * Spend a seat sign-in link. A POST, not a GET, so a chat app unfurling the
   * link cannot use it up. The DM vouched for whoever holds the link, so a
   * signed-in redeemer's login takes the seat over from any login it had —
   * the way out of a forgotten password: make a new login, then open the link.
   */
  app.post('/api/campaigns/:id/seat-link', rateLimit('join'), async (c) => {
    const runtime = store.getCampaign(c.req.param('id') ?? '');
    if (!runtime) return c.json({ error: 'Campaign not found' }, 404);
    const body = z
      .object({ token: z.string().min(1).max(100) })
      .safeParse(await c.req.json().catch(() => null));
    const seat = body.success ? runtime.redeemSeatLink(body.data.token, now()) : null;
    if (!seat) {
      return c.json(
        { error: 'That sign-in link has expired or was already used. Ask your DM for a new one.' },
        403,
      );
    }
    // Signed in: this seat is now that login's seat here (and its only one of
    // this role). Signed out: the seat keeps whatever login it had, so a
    // player who merely changed devices does not lose theirs.
    const account = sessionAccount(c, store);
    if (account && seat.accountId !== account.id) {
      for (const other of accountSeats(runtime, account.id)) {
        if (other.role === seat.role) store.linkSeat(runtime, other, null);
      }
      store.linkSeat(runtime, seat, account.id);
    }
    setSeatCookie(c as never, runtime, seat);
    hub.scheduleSync(runtime);
    return c.json({ seatId: seat.id, role: seat.role });
  });

  /** DM key holders can retrieve the player invite key. */
  app.get('/api/campaigns/:id/keys', (c) => {
    const runtime = store.getCampaign(c.req.param('id'));
    if (!runtime) return c.json({ error: 'Campaign not found' }, 404);
    const key = c.req.query('key');
    const seat = getSeat(c, runtime);
    if (key !== runtime.dmSecret && seat?.role !== 'dm') {
      return c.json({ error: 'DM only' }, 403);
    }
    return c.json({ dmKey: runtime.dmSecret, playerKey: runtime.playerSecret });
  });

  app.get('/api/campaigns/:id/me', (c) => {
    const runtime = store.getCampaign(c.req.param('id'));
    if (!runtime) return c.json({ error: 'Campaign not found' }, 404);
    const seat = getSeat(c, runtime);
    if (!seat) return c.json({ error: 'No seat' }, 401);
    return c.json({
      seatId: seat.id,
      role: seat.role,
      name: seat.name,
      characterId: seat.characterId,
    });
  });

  /**
   * Read one page of the campaign's wiki as sanitized HTML, for the location
   * detail dialog (#66). Any seated member may read it: the wiki is public to
   * whoever can open it in a browser, and the app cannot enforce wiki-side
   * secrecy — see docs/WIKI-TEMPLATE.md. The target host comes from the DM's
   * `wikiBaseUrl` setting, never from the request.
   */
  app.get('/api/campaigns/:id/wiki-page', async (c) => {
    const runtime = store.getCampaign(c.req.param('id'));
    if (!runtime) return c.json({ error: 'Campaign not found' }, 404);
    const seat = getSeat(c, runtime);
    if (!seat) return c.json({ error: 'No seat' }, 401);
    const title = (c.req.query('title') ?? '').trim();
    if (!title) return c.json({ error: 'Page title required' }, 400);
    // Content may store a full URL instead of a title; that is a plain link,
    // not something to proxy (and keeps this route pinned to one host).
    if (/^[a-z]+:\/\//i.test(title)) {
      return c.json({ error: 'Wiki page is an external link' }, 404);
    }
    const endpoint = wikiApiEndpoint(runtime.campaign.settings.wikiBaseUrl);
    if (!endpoint) return c.json({ error: 'No wiki configured' }, 404);
    const result = await fetchWikiPage(endpoint, title);
    if (isWikiError(result)) return c.json({ error: result.error }, result.status);
    return c.json({ title: result.title, html: result.html });
  });

  /**
   * Sync a character's skills from their PUBLIC D&D Beyond sheet.
   * DM or the seat that claimed the character.
   */
  app.post('/api/campaigns/:id/characters/:charId/sync-ddb', async (c) => {
    const runtime = store.getCampaign(c.req.param('id'));
    if (!runtime) return c.json({ error: 'Campaign not found' }, 404);
    const seat = getSeat(c, runtime);
    const charId = c.req.param('charId');
    const character = runtime.characters.get(charId);
    if (!character) return c.json({ error: 'Character not found' }, 404);
    if (!seat || (seat.role !== 'dm' && seat.characterId !== charId)) {
      return c.json({ error: 'Only the DM or the claiming player can sync' }, 403);
    }
    const body = (await c.req.json().catch(() => ({}))) as { ddbId?: string };
    const ddbId = body.ddbId ? parseDdbId(body.ddbId) : character.ddbId;
    if (!ddbId) return c.json({ error: 'No D&D Beyond character id or URL given' }, 400);
    try {
      const sync = await fetchDdbCharacter(ddbId);
      runtime.upsertCharacter({
        ...character,
        skills: sync.skills,
        proficiencies: sync.proficiencies,
        ddbId,
      });
      hub.scheduleSync(runtime);
      return c.json({
        name: sync.name,
        classes: sync.classes,
        level: sync.level,
        skills: sync.skills,
        proficiencies: sync.proficiencies,
      });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : 'Sync failed' }, 502);
    }
  });

  // -- wiki write access (plugins) --------------------------------------------

  /** DM only: is a bot login stored? Never returns the password. */
  app.get('/api/campaigns/:id/integrations/wiki', (c) => {
    const runtime = store.getCampaign(c.req.param('id'));
    if (!runtime) return c.json({ error: 'Campaign not found' }, 404);
    const seat = getSeat(c, runtime);
    if (!seat || seat.role !== 'dm') return c.json({ error: 'DM only' }, 403);
    return c.json(wikiBotStatus(runtime));
  });

  /**
   * Store a MediaWiki bot login (Special:BotPasswords) so plugins can write to
   * the campaign's wiki. Write-only, verified by logging in before it is kept;
   * lives in `integration_secret` and never reaches a snapshot or an export.
   */
  app.post('/api/campaigns/:id/integrations/wiki/secret', async (c) => {
    const runtime = store.getCampaign(c.req.param('id'));
    if (!runtime) return c.json({ error: 'Campaign not found' }, 404);
    const seat = getSeat(c, runtime);
    if (!seat || seat.role !== 'dm') return c.json({ error: 'DM only' }, 403);
    const body = z
      .object({ username: z.string().min(1).max(200), password: z.string().min(1).max(500) })
      .safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: 'Bot username and password required' }, 400);
    const endpoint = wikiApiEndpoint(runtime.campaign.settings.wikiBaseUrl);
    if (!endpoint) return c.json({ error: 'Set the campaign wiki URL first' }, 400);
    const creds = { username: body.data.username.trim(), password: body.data.password };
    try {
      await wikiLogin(endpoint, creds);
    } catch (err) {
      return c.json({ error: err instanceof WikiError ? err.message : 'Wiki login failed' }, 502);
    }
    runtime.setSecret(WIKI_BOT_SECRET, JSON.stringify(creds));
    forgetWikiSession(runtime);
    return c.json(wikiBotStatus(runtime));
  });

  app.delete('/api/campaigns/:id/integrations/wiki/secret', (c) => {
    const runtime = store.getCampaign(c.req.param('id'));
    if (!runtime) return c.json({ error: 'Campaign not found' }, 404);
    const seat = getSeat(c, runtime);
    if (!seat || seat.role !== 'dm') return c.json({ error: 'DM only' }, 403);
    runtime.setSecret(WIKI_BOT_SECRET, null);
    forgetWikiSession(runtime);
    return c.json(wikiBotStatus(runtime));
  });

  // -- plugins (plugins/AGENTS.md) ---------------------------------------------

  mountPlugins(app, installedPlugins(), {
    getRuntime: (id) => store.getCampaign(id),
    getSeat,
    hub,
    rng: security.rng ?? seededRng(Date.now() ^ (Math.random() * 0xffffffff)),
  });

  // -- D&D Beyond game log (issue #146) ---------------------------------------

  /**
   * Store the DM's CobaltSession cookie (write-only; never read back), mint a
   * token with it, and report the account's active campaigns so the DM can
   * pick one. The cookie is a session credential: it stays in
   * `integration_secret` and is deleted with DELETE below.
   */
  app.post('/api/campaigns/:id/integrations/ddb/secret', async (c) => {
    const runtime = store.getCampaign(c.req.param('id'));
    if (!runtime) return c.json({ error: 'Campaign not found' }, 404);
    const seat = getSeat(c, runtime);
    if (!seat || seat.role !== 'dm') return c.json({ error: 'DM only' }, 403);
    if (!DDB_GAMELOG)
      return c.json({ error: 'D&D Beyond import is disabled on this instance (DDB_GAMELOG)' }, 400);
    const body = z
      .object({ cookie: z.string().min(10).max(4000) })
      .safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: 'Paste the CobaltSession cookie value' }, 400);
    const cookie = body.data.cookie.trim().replace(/^CobaltSession=/, '');
    let token;
    try {
      token = await mintToken(cookie);
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : 'D&D Beyond rejected the cookie' },
        502,
      );
    }
    // The cookie works: keep it even if the campaign list is unavailable.
    runtime.setSecret('ddbCobalt', cookie);
    let campaigns: Awaited<ReturnType<typeof discoverCampaigns>> = [];
    let warning: string | null = null;
    try {
      campaigns = await discoverCampaigns(token.token);
    } catch (err) {
      warning = err instanceof Error ? err.message : 'campaign list failed';
    }
    const settings = runtime.campaign.settings.ddbGameLog;
    // One campaign, or the one already chosen, needs no further click. The
    // DM's user id comes from the token when it names it, else from the
    // campaign (the DM is who listens).
    const chosen =
      campaigns.find((cp) => cp.id === settings.campaignId) ??
      (campaigns.length === 1 ? campaigns[0] : undefined);
    const userId = token.userId || chosen?.dmId || settings.userId || '';
    const patch: Record<string, unknown> = { userId };
    if (chosen) {
      patch.campaignId = chosen.id;
      patch.campaignName = chosen.name;
    }
    runtime.updateCampaign({ settings: { ddbGameLog: patch as never } });
    hub.scheduleSync(runtime);
    if (!userId && !warning) {
      warning =
        campaigns.length > 1
          ? 'Pick the campaign below to set the DM user id.'
          : `Could not read a user id from the token (claims: ${token.claims.join(', ') || 'none'}).`;
    }
    return c.json({
      userId,
      displayName: token.displayName,
      campaigns,
      tokenClaims: token.claims,
      warning,
    });
  });

  app.delete('/api/campaigns/:id/integrations/ddb/secret', (c) => {
    const runtime = store.getCampaign(c.req.param('id'));
    if (!runtime) return c.json({ error: 'Campaign not found' }, 404);
    const seat = getSeat(c, runtime);
    if (!seat || seat.role !== 'dm') return c.json({ error: 'DM only' }, 403);
    stopConnector(runtime, 'cookie removed');
    runtime.setSecret('ddbCobalt', null);
    runtime.updateCampaign({ settings: { ddbGameLog: { enabled: false } } });
    hub.scheduleSync(runtime);
    return c.json({ ok: true });
  });

  // -- image upload ----------------------------------------------------------

  app.post('/api/campaigns/:id/maps/:mapId/images', async (c) => {
    const runtime = store.getCampaign(c.req.param('id'));
    if (!runtime) return c.json({ error: 'Campaign not found' }, 404);
    const seat = getSeat(c, runtime);
    if (!seat || seat.role !== 'dm') return c.json({ error: 'DM only' }, 403);
    const mapId = c.req.param('mapId');
    if (!runtime.maps.has(mapId)) return c.json({ error: 'Map not found' }, 404);

    const body = await c.req.parseBody();
    const file = body.file;
    if (!(file instanceof File)) return c.json({ error: 'No file' }, 400);
    if (file.size > MAX_UPLOAD_BYTES) {
      return c.json({ error: `Image too large (max ${MAX_UPLOAD_BYTES / 1024 / 1024}MB)` }, 400);
    }

    // Trust the bytes, not the Content-Type or the filename: a script or HTML
    // payload renamed `map.png` must never land in the uploads dir, which is
    // served back to browsers.
    const bytes = Buffer.from(await file.arrayBuffer());
    const sniffed = sniffImage(bytes);
    if (!sniffed) return c.json({ error: 'Only PNG, JPEG, or WebP images' }, 400);
    const ext = extensionFor(sniffed);

    const dir = path.join(uploadsDir, runtime.id);
    if (uploadQuotaBytes > 0 && dirSizeBytes(dir) + bytes.length > uploadQuotaBytes) {
      return c.json(
        {
          error: `Upload quota reached (${Math.round(uploadQuotaBytes / 1024 / 1024)}MB per campaign) — delete some images first`,
        },
        413,
      );
    }

    fs.mkdirSync(dir, { recursive: true });
    const fileName = `${nanoid(12)}${ext}`;
    fs.writeFileSync(path.join(dir, fileName), bytes);

    const existing = runtime.imageLayersFor(mapId);
    const layer: ImageLayer = {
      id: nanoid(10),
      mapId,
      path: `/uploads/${runtime.id}/${fileName}`,
      name: file.name || 'Map image',
      x: 0,
      y: 0,
      scale: 1,
      opacity: 1,
      z: existing.length,
      dmOnly: false,
      visible: true,
    };
    runtime.addImageLayer(layer);
    hub.scheduleSync(runtime);
    return c.json({ layer });
  });

  /**
   * DM only: one summary row per map for the map manager's thumbnails.
   * Snapshots only carry the viewed map's layers, so this fills the gap for
   * every other map without bloating (or leaking) the state sync.
   */
  app.get('/api/campaigns/:id/map-thumbs', (c) => {
    const runtime = store.getCampaign(c.req.param('id'));
    if (!runtime) return c.json({ error: 'Campaign not found' }, 404);
    const seat = getSeat(c, runtime);
    if (!seat || seat.role !== 'dm') return c.json({ error: 'DM only' }, 403);
    const maps = [...runtime.maps.values()].map((m) => ({
      mapId: m.id,
      image: runtime.imageLayersFor(m.id).find((l) => l.visible)?.path ?? null,
      hexCount: runtime.mapStates.get(m.id)?.hexes.size ?? 0,
      // For aligning a map over its parent (nested maps).
      layers: runtime.imageLayersFor(m.id),
    }));
    return c.json({ maps });
  });

  // -- uploaded files: campaign membership and layer visibility are required --

  app.get('/uploads/:campaignId/:file', (c) => {
    // Never let shared caches store files or denials. Auth must precede both
    // filesystem access and conditional responses (a stale ETag grants nothing).
    c.header('Cache-Control', 'private, no-cache');
    c.header('Vary', 'Cookie');
    c.header('X-Content-Type-Options', 'nosniff');
    const campaignId = c.req.param('campaignId');
    const file = c.req.param('file');
    if (!/^[\w-]+$/.test(campaignId) || !/^[\w-]+\.\w+$/.test(file)) {
      return c.text('Bad path', 400);
    }
    const runtime = store.getCampaign(campaignId);
    const seat = runtime ? getSeat(c, runtime) : null;
    if (!runtime || !seat) return c.text('No seat', 401);
    if (!runtime.canReadUpload(`/uploads/${campaignId}/${file}`, seat)) {
      return c.text('Forbidden', 403);
    }
    const filePath = path.join(uploadsDir, campaignId, file);
    if (!fs.existsSync(filePath)) return c.text('Not found', 404);
    const ext = path.extname(filePath);
    const mime = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
    const bytes = fs.readFileSync(filePath);
    const etag = `"${createHash('sha256').update(bytes).digest('hex')}"`;
    c.header('ETag', etag);
    const matches = (c.req.header('If-None-Match') ?? '').split(',').some((value) => {
      const tag = value.trim().replace(/^W\//, '');
      return tag === '*' || tag === etag;
    });
    if (matches) return c.body(null, 304);
    return c.body(bytes, 200, {
      'Content-Type': mime,
    });
  });

  // -- integration API (for dm-companion and friends) ------------------------
  // Auth: Authorization: Bearer <campaign dm key>. Campaign-scoped.

  const integrationAuth = (c: {
    req: { raw: Request; header(n: string): string | undefined; param(n: string): string };
  }) => {
    const runtime = store.getCampaign(c.req.param('id'));
    if (!runtime) return null;
    const auth = c.req.header('Authorization') ?? '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    return token === runtime.dmSecret ? runtime : null;
  };

  app.get('/api/integration/campaigns/:id/maps', (c) => {
    const runtime = integrationAuth(c);
    if (!runtime) return c.json({ error: 'Unauthorized' }, 401);
    return c.json({
      maps: [...runtime.maps.values()].map((m) => ({
        id: m.id,
        name: m.name,
        milesPerHex: m.milesPerHex,
        hexSize: m.hexSize,
        orientation: m.orientation,
        originX: m.originX,
        originY: m.originY,
      })),
    });
  });

  app.get('/api/integration/campaigns/:id/maps/:mapId/content', (c) => {
    const runtime = integrationAuth(c);
    if (!runtime) return c.json({ error: 'Unauthorized' }, 401);
    const rt = runtime.mapStates.get(c.req.param('mapId'));
    if (!rt) return c.json({ error: 'Map not found' }, 404);
    return c.json({ content: [...rt.contents.values()] });
  });

  const IntegrationContentSchema = z.object({
    mapId: z.string(),
    title: z.string().min(1).max(120),
    /** Pixel coordinates on the map image (wiki DataMap frame) — preferred. */
    x: z.number().optional(),
    y: z.number().optional(),
    /** Or explicit hex coordinates. */
    q: z.number().int().optional(),
    r: z.number().int().optional(),
    // Optional (no zod defaults): an omitted field must MERGE with the
    // existing content on update rather than reset to a default — defaults
    // here made `?? existing` dead code (issue #72 audit finding).
    type: ContentTypeSchema.optional(),
    glyph: z.string().max(8).default(''),
    dmNotes: z.string().max(10000).default(''),
    wikiPage: z.string().max(300).default(''),
    showLabel: z.boolean().optional(),
    scaleVisibility: z.number().int().min(0).max(2).optional(),
    enabled: z.boolean().optional(),
    knownLocation: z.boolean().optional(),
    completed: z.boolean().optional(),
    /** Multi-hex footprint (issue #69): members beside the anchor q/r. */
    area: z
      .array(z.object({ q: z.number().int(), r: z.number().int() }))
      .max(2000)
      .optional(),
    /** Vantage hexes for every clue (issue #123). */
    observeFrom: z
      .array(z.object({ q: z.number().int(), r: z.number().int() }))
      .max(2000)
      .optional(),
    quest: z.string().max(120).default(''),
    clues: z
      .array(
        z.object({
          text: z.string().min(1).max(2000),
          gate: GateSchema.default({ kind: 'auto' }),
          indicatesDirection: z.boolean().default(false),
          indicatesDistance: z.boolean().default(false),
          revealsLocation: z.boolean().default(true),
          observeFrom: z
            .array(z.object({ q: z.number().int(), r: z.number().int() }))
            .max(2000)
            .default([]),
        }),
      )
      .default([]),
  });

  /** Upsert content by (mapId, title). Repeated syncs update in place. */
  app.post('/api/integration/campaigns/:id/content', async (c) => {
    const runtime = integrationAuth(c);
    if (!runtime) return c.json({ error: 'Unauthorized' }, 401);
    const body = IntegrationContentSchema.safeParse(await c.req.json().catch(() => null));
    if (!body.success)
      return c.json({ error: body.error.issues[0]?.message ?? 'Invalid body' }, 400);
    const input = body.data;
    const map = runtime.maps.get(input.mapId);
    const rt = runtime.mapStates.get(input.mapId);
    if (!map || !rt) return c.json({ error: 'Map not found' }, 404);

    let q = input.q;
    let r = input.r;
    if ((q === undefined || r === undefined) && input.x !== undefined && input.y !== undefined) {
      const hex = pixelToHex(
        {
          orientation: map.orientation,
          size: map.hexSize,
          origin: { x: map.originX, y: map.originY },
        },
        { x: input.x, y: input.y },
      );
      q = hex.q;
      r = hex.r;
    }
    if (q === undefined || r === undefined) {
      return c.json({ error: 'Provide x/y pixel coordinates or q/r hex coordinates' }, 400);
    }

    const existing = [...rt.contents.values()].find(
      (ct) => ct.title.toLowerCase() === input.title.toLowerCase(),
    );
    const id = existing?.id ?? nanoid(10);
    const content: Content = {
      id,
      mapId: input.mapId,
      q,
      r,
      area: input.area ?? existing?.area ?? [],
      observeFrom: input.observeFrom ?? existing?.observeFrom ?? [],
      type: input.type ?? existing?.type ?? 'landmark',
      title: input.title,
      dmNotes: input.dmNotes || existing?.dmNotes || '',
      glyph: input.glyph || existing?.glyph || '',
      showLabel: input.showLabel ?? existing?.showLabel ?? false,
      scaleVisibility: input.scaleVisibility ?? existing?.scaleVisibility ?? 1,
      wikiPage: input.wikiPage || existing?.wikiPage || '',
      enabled: input.enabled ?? existing?.enabled ?? true,
      knownLocation: input.knownLocation ?? existing?.knownLocation ?? false,
      completed: input.completed ?? existing?.completed ?? false,
      quest: input.quest || existing?.quest || '',
      clues: input.clues.length
        ? input.clues.map((cl, i) => ({
            id: nanoid(10),
            contentId: id,
            text: cl.text,
            gate: cl.gate,
            sortOrder: i,
            indicatesDirection: cl.indicatesDirection,
            indicatesDistance: cl.indicatesDistance,
            revealsLocation: cl.revealsLocation,
            observeFrom: cl.observeFrom,
          }))
        : (existing?.clues ?? []),
    };
    runtime.upsertContent(content);
    // Deliver, don't just evaluate: an undelivered discovery never reaches the
    // player's journal or the DM feed.
    deliverDiscoveries(runtime, hub, evaluateKnowledge(runtime, input.mapId));
    hub.scheduleSync(runtime);
    return c.json({ contentId: id, q, r, updated: Boolean(existing) });
  });

  // -- retinues ----------------------------------------------------------------

  /** List the groups (retinues, caravans…): what a spawner needs to pick a `retinueId` (#198). */
  app.get('/api/integration/campaigns/:id/retinues', (c) => {
    const runtime = integrationAuth(c);
    if (!runtime) return c.json({ error: 'Unauthorized' }, 401);
    return c.json({ retinues: runtime.campaign.settings.retinues });
  });

  /** Upsert retinues by id (the seed script's first step). */
  app.post('/api/integration/campaigns/:id/retinues', async (c) => {
    const runtime = integrationAuth(c);
    if (!runtime) return c.json({ error: 'Unauthorized' }, 401);
    const raw = await c.req.json().catch(() => null);
    const body = z.object({ retinues: z.array(RetinueSchema).max(50) }).safeParse(raw);
    if (!body.success)
      return c.json({ error: body.error.issues[0]?.message ?? 'Invalid body' }, 400);
    const merged = [...runtime.campaign.settings.retinues];
    body.data.retinues.forEach((rn, n) => {
      const i = merged.findIndex((x) => x.id === rn.id);
      if (i < 0) {
        merged.push(rn);
        return;
      }
      // The seed roster knows nothing of who may see or command a group:
      // settings the DM made in the app survive a re-seed unless the body
      // names them.
      const given = (raw as { retinues: Record<string, unknown>[] }).retinues[n] ?? {};
      merged[i] = {
        ...rn,
        playerVisibility: 'playerVisibility' in given ? rn.playerVisibility : merged[i]!.playerVisibility,
        controllers: 'controllers' in given ? rn.controllers : merged[i]!.controllers,
        secretRoads: 'secretRoads' in given ? rn.secretRoads : merged[i]!.secretRoads,
        journey: 'journey' in given ? rn.journey : merged[i]!.journey,
        onArrival: 'onArrival' in given ? rn.onArrival : merged[i]!.onArrival,
        tally: 'tally' in given ? rn.tally : merged[i]!.tally,
        meetsParty: 'meetsParty' in given ? rn.meetsParty : merged[i]!.meetsParty,
        stealth: 'stealth' in given ? rn.stealth : merged[i]!.stealth,
        passivePerception: 'passivePerception' in given ? rn.passivePerception : merged[i]!.passivePerception,
      };
    });
    if (merged.length > 50) return c.json({ error: 'Too many retinues' }, 400);
    runtime.updateCampaign({ settings: { retinues: merged } });
    hub.scheduleSync(runtime);
    return c.json({ retinues: merged });
  });

  // -- tokens (retinue markers) ------------------------------------------------

  app.get('/api/integration/campaigns/:id/maps/:mapId/tokens', (c) => {
    const runtime = integrationAuth(c);
    if (!runtime) return c.json({ error: 'Unauthorized' }, 401);
    const rt = runtime.mapStates.get(c.req.param('mapId'));
    if (!rt) return c.json({ error: 'Map not found' }, 404);
    return c.json({ tokens: [...rt.tokens.values()] });
  });

  const IntegrationTokenSchema = z.object({
    mapId: z.string(),
    label: z.string().min(1).max(60),
    /** Hex coordinates, or the title of a content item on the map to stand on. */
    q: z.number().int().optional(),
    r: z.number().int().optional(),
    at: z.string().max(120).optional(),
    color: z
      .string()
      .regex(/^#[0-9a-fA-F]{6}$/)
      .optional(),
    glyph: z.string().max(8).optional(),
    icon: z.string().max(120).optional(),
    retinueId: z.string().nullable().optional(),
    travelMode: z.string().max(40).nullable().optional(),
    pace: z.enum(['fast', 'normal', 'careful']).nullable().optional(),
    playerVisible: z.boolean().optional(),
    visibleThroughFog: z.boolean().optional(),
    note: z.string().max(300).optional(),
    loop: z.boolean().optional(),
    layTracks: z.boolean().optional(),
    observe: z.boolean().optional(),
    observation: z.number().int().min(1).max(40).optional(),
    encounterEveryMiles: z.number().min(0.1).max(10000).nullable().optional(),
    /**
     * Journey to plan: hex coordinates or content titles, walked in order with
     * the party's routing. An empty list cancels the current route; omitted
     * leaves it alone.
     */
    routeTo: z
      .array(z.union([z.string().max(120), z.object({ q: z.number().int(), r: z.number().int() })]))
      .max(50)
      .optional(),
    /** What it carries (#200): counted on its group's tally when delivered or intercepted. */
    cargo: z
      .object({ label: z.string().max(60).default(''), value: z.number().min(0).max(1_000_000_000).default(0) })
      .nullable()
      .optional(),
    /**
     * Always create, as the next of a numbered series (#198): `label`
     * "Caravan" becomes "Caravan 7" when 1 to 6 exist. How a spawner feeds a
     * route without tracking which names are taken.
     */
    labelSeries: z.boolean().optional(),
  });

  /**
   * Upsert an NPC token by (mapId, label) — how a seed script places a
   * retinue roster from the wiki. `at` / `routeTo` names resolve against
   * content titles on the map (case-insensitive), so the script never needs
   * hex coordinates for places the map already knows.
   */
  app.post('/api/integration/campaigns/:id/tokens', async (c) => {
    const runtime = integrationAuth(c);
    if (!runtime) return c.json({ error: 'Unauthorized' }, 401);
    const body = IntegrationTokenSchema.safeParse(await c.req.json().catch(() => null));
    if (!body.success)
      return c.json({ error: body.error.issues[0]?.message ?? 'Invalid body' }, 400);
    const input = body.data;
    const map = runtime.maps.get(input.mapId);
    const rt = runtime.mapStates.get(input.mapId);
    if (!map || !rt) return c.json({ error: 'Map not found' }, 404);
    const place = (name: string): { q: number; r: number } | null => {
      const hit = [...rt.contents.values()].find(
        (ct) => ct.title.toLowerCase() === name.toLowerCase(),
      );
      return hit ? { q: hit.q, r: hit.r } : null;
    };
    if (input.labelSeries) {
      // Numbers already used anywhere in the campaign: movers change maps.
      const labels: string[] = [];
      for (const state of runtime.mapStates.values()) {
        for (const t of state.tokens.values()) labels.push(t.label);
      }
      input.label = nextSeriesLabel(input.label, labels);
    }
    const existing = input.labelSeries
      ? undefined
      : [...rt.tokens.values()].find(
          (t) => t.kind === 'npc' && t.label.toLowerCase() === input.label.toLowerCase(),
        );
    let q = input.q;
    let r = input.r;
    if ((q === undefined || r === undefined) && input.at) {
      const hit = place(input.at);
      if (!hit) return c.json({ error: `No content titled "${input.at}" on that map` }, 404);
      q = hit.q;
      r = hit.r;
    }
    const retinue = runtime.campaign.settings.retinues.find(
      (rn) => rn.id === (input.retinueId ?? existing?.retinueId ?? null),
    );
    if ((q === undefined || r === undefined) && !existing) {
      // A new member of a group with a standing journey appears at its start (#198).
      const j = retinue?.journey;
      const start =
        j?.start && (j.mapId === input.mapId ? j.start : convertHex(runtime.maps, j.mapId, input.mapId, j.start));
      if (start) {
        q = start.q;
        r = start.r;
      }
    }
    if (q === undefined || r === undefined) {
      if (!existing)
        return c.json(
          { error: 'Provide q/r or `at` (a content title), or a group whose journey has a start' },
          400,
        );
      q = existing.q;
      r = existing.r;
    }
    const id = existing?.id ?? nanoid(10);
    // A new member is seen the way its group's members already are (#198): a
    // caravan the DM keeps hidden must not gain a visible member because the
    // spawner forgot a flag. With no member to copy, only a retinue (which
    // reports its own position) shows through the fog.
    let peer: Token | undefined;
    if (!existing && retinue) {
      for (const state of runtime.mapStates.values()) {
        peer = [...state.tokens.values()].find((t) => t.kind === 'npc' && t.retinueId === retinue.id);
        if (peer) break;
      }
    }
    const token: Token = {
      id,
      mapId: input.mapId,
      q,
      r,
      kind: 'npc',
      characterId: null,
      label: input.label,
      color: input.color ?? existing?.color ?? retinue?.color ?? '#8d4a4a',
      glyph: input.glyph ?? existing?.glyph ?? retinue?.glyph ?? '',
      icon: input.icon ?? existing?.icon ?? retinue?.icon ?? '',
      playerVisible: input.playerVisible ?? existing?.playerVisible ?? peer?.playerVisible ?? true,
      partyId: existing?.partyId ?? null,
      retinueId: input.retinueId !== undefined ? input.retinueId : (existing?.retinueId ?? null),
      travelMode: input.travelMode !== undefined ? input.travelMode : (existing?.travelMode ?? null),
      pace: input.pace !== undefined ? input.pace : (existing?.pace ?? null),
      visibleThroughFog:
        input.visibleThroughFog ??
        existing?.visibleThroughFog ??
        peer?.visibleThroughFog ??
        (retinue ? (retinue.kind ?? 'retinue') === 'retinue' : false),
      note: input.note ?? existing?.note ?? '',
      route: existing?.route ?? [],
      travelCredit: existing?.travelCredit ?? 0,
      waypoints: existing?.waypoints ?? [],
      loop: input.loop ?? existing?.loop ?? false,
      encounterEveryMiles:
        input.encounterEveryMiles !== undefined
          ? input.encounterEveryMiles
          : (existing?.encounterEveryMiles ?? null),
      encounterMiles: existing?.encounterMiles ?? 0,
      layTracks: input.layTracks ?? existing?.layTracks ?? false,
      tracksGate: existing?.tracksGate ?? { kind: 'auto' },
      tracksDcPerDay: existing?.tracksDcPerDay ?? 2,
      tracksExpireDays: existing?.tracksExpireDays ?? 7,
      contentId: existing?.contentId ?? null,
      observe: input.observe ?? existing?.observe ?? false,
      observation: input.observation ?? existing?.observation ?? 10,
      journal: existing?.journal ?? [],
      cargo: input.cargo !== undefined ? input.cargo : (existing?.cargo ?? null),
      lastMet: existing?.lastMet ?? null,
    };
    // A re-placed token starts fresh: its old journey no longer applies.
    const moved = existing && (existing.q !== q || existing.r !== r);
    if (moved) {
      token.route = [];
      token.travelCredit = 0;
    }
    if (input.routeTo) {
      const route: { q: number; r: number }[] = [];
      const waypoints: { q: number; r: number }[] = [];
      let cur = { q, r };
      for (const stop of input.routeTo) {
        const dest = typeof stop === 'string' ? place(stop) : stop;
        if (!dest) return c.json({ error: `No content titled "${String(stop)}" on that map` }, 404);
        if (dest.q === cur.q && dest.r === cur.r) continue;
        route.push(...planRoute(runtime, map, { ...token, q: cur.q, r: cur.r }, [dest]));
        waypoints.push(dest);
        cur = dest;
      }
      token.route = route;
      token.waypoints = waypoints;
      token.travelCredit = 0;
    }
    if (existing) runtime.updateToken(input.mapId, id, token);
    else runtime.createToken(token);
    // A new member with no journey of its own takes up its group's (#198).
    // `routeTo: []` says "no route" and is respected.
    let routeHexes = token.route.length;
    if (!existing && !input.routeTo && followGroupJourney(runtime, token)) {
      routeHexes = runtime.findToken(id)?.route.length ?? 0;
    }
    hub.scheduleSync(runtime);
    return c.json({ tokenId: id, label: token.label, q, r, routeHexes, updated: Boolean(existing) });
  });

  /** Upsert a trail by (mapId, name): an ordered path of push-direction cells. */
  app.post('/api/integration/campaigns/:id/trails', async (c) => {
    const runtime = integrationAuth(c);
    if (!runtime) return c.json({ error: 'Unauthorized' }, 401);
    const schema = z.object({
      mapId: z.string(),
      name: z.string().min(1).max(120),
      glyph: z.string().max(8).default('👣'),
      dmNotes: z.string().max(10000).default(''),
      gate: GateSchema.default({ kind: 'auto' }),
      cells: z.array(z.object({ q: z.number().int(), r: z.number().int() })).min(2),
      /** `road` makes it a travel way the router prefers (and players see on known ground). */
      kind: z.enum(['tracks', 'road']).default('tracks'),
      /** Road only: secret (#197). Omitted keeps what the trail has. */
      secret: z.boolean().optional(),
      /** What a finder can tell about it, tier by tier. Omitted keeps the trail's notes. */
      notes: z
        .array(TrailNoteSchema.omit({ id: true }).extend({ id: z.string().min(1).max(40).optional() }))
        .max(12)
        .optional(),
    });
    const body = schema.safeParse(await c.req.json().catch(() => null));
    if (!body.success)
      return c.json({ error: body.error.issues[0]?.message ?? 'Invalid body' }, 400);
    const input = body.data;
    const rt = runtime.mapStates.get(input.mapId);
    if (!rt) return c.json({ error: 'Map not found' }, 404);
    const existing = [...rt.trails.values()].find(
      (t) => t.name.toLowerCase() === input.name.toLowerCase(),
    );
    const id = existing?.id ?? nanoid(10);
    runtime.upsertTrail({
      ...input,
      id,
      fade: existing?.fade ?? null,
      moverId: existing?.moverId ?? null,
      secret: input.kind === 'road' && (input.secret ?? existing?.secret ?? false),
      // Notes are matched by text so a re-seed keeps their ids (and who knows them).
      notes: input.notes
        ? input.notes.map((n) => ({
            ...n,
            id: n.id ?? existing?.notes.find((x) => x.text === n.text)?.id ?? nanoid(8),
          }))
        : (existing?.notes ?? []),
    });
    evaluateTrails(runtime, input.mapId);
    hub.scheduleSync(runtime);
    return c.json({ trailId: id, cells: input.cells.length, updated: Boolean(existing) });
  });

  /** Generate the standard sensory clues for every settlement on a map. */
  app.post('/api/integration/campaigns/:id/generate-settlement-clues', async (c) => {
    const runtime = integrationAuth(c);
    if (!runtime) return c.json({ error: 'Unauthorized' }, 401);
    const body = (await c.req.json().catch(() => ({}))) as { mapId?: string };
    const mapId = body.mapId;
    if (!mapId || !runtime.maps.has(mapId)) return c.json({ error: 'Map not found' }, 404);
    const touched = generateSettlementClues(runtime, mapId);
    deliverDiscoveries(runtime, hub, evaluateKnowledge(runtime, mapId));
    hub.scheduleSync(runtime);
    return c.json({ settlements: touched.length, titles: touched.map((t) => t.content.title) });
  });

  app.delete('/api/integration/campaigns/:id/content/:contentId', (c) => {
    const runtime = integrationAuth(c);
    if (!runtime) return c.json({ error: 'Unauthorized' }, 401);
    const removed = runtime.deleteContent(c.req.param('contentId'));
    if (!removed) return c.json({ error: 'Not found' }, 404);
    hub.scheduleSync(runtime);
    return c.json({ deleted: true });
  });

  /**
   * Liveness. `db.failedWrites` is the one number worth alerting on: a queued
   * write that never landed means memory and the database have diverged for
   * that campaign (see `db/postgres.ts`). It is always 0 on SQLite, where a
   * write is durable before `run` returns. The status stays 200 either way, so
   * the container healthcheck keeps its meaning.
   */
  app.get('/api/health', (c) =>
    c.json({
      ok: true,
      db: store.db.health(),
      // Snapshot trouble is reported, not turned into a failing healthcheck:
      // restarting a container that cannot write a backup fixes nothing.
      ...(security.snapshotStatus ? { snapshot: security.snapshotStatus() } : {}),
    }),
  );

  // Unmatched API paths must 404 as JSON. Without this the SPA fallback below
  // answers any unknown GET with index.html — a typo'd or wrong-method API call
  // would silently look like a 200.
  app.all('/api/*', (c) => c.json({ error: 'Not found' }, 404));

  // -- production: serve the built client ------------------------------------
  // CLIENT_DIST points at packages/client/dist; any non-API GET falls back to
  // index.html so /c/:id deep links work.
  const clientDist = process.env.CLIENT_DIST ?? '';
  if (clientDist && fs.existsSync(path.join(clientDist, 'index.html'))) {
    const indexHtml = fs.readFileSync(path.join(clientDist, 'index.html'));
    app.get('*', (c) => {
      const url = new URL(c.req.url);
      const rel = url.pathname.replace(/^\/+/, '');
      const filePath = path.join(clientDist, rel);
      if (
        rel &&
        !rel.includes('..') &&
        filePath.startsWith(clientDist) &&
        fs.existsSync(filePath) &&
        fs.statSync(filePath).isFile()
      ) {
        return c.body(fs.readFileSync(filePath), 200, {
          'Content-Type': mimeFor(path.extname(filePath)),
          'Cache-Control': rel.startsWith('assets/')
            ? 'public, max-age=31536000, immutable'
            : 'no-cache',
        });
      }
      return c.body(indexHtml, 200, { 'Content-Type': 'text/html; charset=utf-8' });
    });
  }

  return app;
}

function mimeFor(ext: string): string {
  switch (ext) {
    case '.html':
      return 'text/html; charset=utf-8';
    case '.js':
      return 'text/javascript';
    case '.css':
      return 'text/css';
    case '.svg':
      return 'image/svg+xml';
    case '.png':
      return 'image/png';
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg';
    case '.webp':
      return 'image/webp';
    case '.woff2':
      return 'font/woff2';
    case '.json':
      return 'application/json';
    default:
      return 'application/octet-stream';
  }
}
