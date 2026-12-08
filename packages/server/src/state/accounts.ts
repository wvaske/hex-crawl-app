import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { nanoid } from 'nanoid';
import type { DB } from '../db/driver.js';

/**
 * Optional logins.
 *
 * A seat is still what every role check resolves to, and a seat is still
 * remembered by a per-campaign cookie. An account only adds a way back to a
 * seat from a browser that does not hold that cookie: `seat.account_id` names
 * the login a seat belongs to, and a signed-in browser is handed the cookie of
 * the seat its account owns (see `resolveSeat` in http/accounts.ts). Nothing
 * else in the app knows accounts exist.
 *
 * Like `CampaignRuntime`, this is the cache: everything is loaded once and the
 * database is only written to afterwards, so no request ever reads it (which
 * an async driver could not serve).
 */

export interface Account {
  id: string;
  /** As typed at sign-up; shown back to the user. */
  username: string;
  passwordHash: string;
  createdAt: number;
}

/** A sign-up/sign-in problem worth showing to the person typing. */
export class AccountError extends Error {}

export const SESSION_TTL_MS = 180 * 24 * 60 * 60 * 1000;
export const USERNAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 ._-]{1,30}[A-Za-z0-9]$/;
export const PASSWORD_MIN = 8;
export const PASSWORD_MAX = 200;

const SCRYPT_N = 16384;
const KEY_LEN = 32;

/** Usernames are unique ignoring case and runs of whitespace. */
export function usernameKey(username: string): string {
  return username.trim().replace(/\s+/g, ' ').toLowerCase();
}

function scryptAsync(password: string, salt: Buffer, n: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password.normalize('NFKC'), salt, KEY_LEN, { N: n }, (err, key) =>
      err ? reject(err) : resolve(key),
    );
  });
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scryptAsync(password, salt, SCRYPT_N);
  return `scrypt$${SCRYPT_N}$${salt.toString('base64')}$${key.toString('base64')}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [scheme, n, salt, key] = stored.split('$');
  if (scheme !== 'scrypt' || !n || !salt || !key) return false;
  const expected = Buffer.from(key, 'base64');
  const actual = await scryptAsync(password, Buffer.from(salt, 'base64'), Number(n));
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/** Session tokens are bearer secrets; only their hash is stored. */
function tokenHash(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

interface Loaded {
  accounts: Account[];
  sessions: Array<{ tokenHash: string; accountId: string; expiresAt: number }>;
  seats: Array<{ accountId: string; campaignId: string }>;
}

export class Accounts {
  private byId = new Map<string, Account>();
  private byKey = new Map<string, Account>();
  private sessions = new Map<string, { accountId: string; expiresAt: number }>();
  /** account id -> campaigns it holds (or once held) a seat in. */
  private campaigns = new Map<string, Set<string>>();
  /** A hash to burn time on when the username is unknown (no user oracle). */
  private decoy: Promise<string> | null = null;

  constructor(
    private readonly db: DB,
    private readonly now: () => number = Date.now,
  ) {}

  /** Pure read of everything; safe to replay inside `withReadCache`. */
  read(): Loaded {
    const accounts = (
      this.db.prepare('SELECT * FROM account').all() as Array<Record<string, unknown>>
    ).map((r) => ({
      id: r.id as string,
      username: r.username as string,
      passwordHash: r.password_hash as string,
      createdAt: Number(r.created_at),
    }));
    const sessions = (
      this.db.prepare('SELECT * FROM account_session').all() as Array<Record<string, unknown>>
    ).map((r) => ({
      tokenHash: r.token_hash as string,
      accountId: r.account_id as string,
      expiresAt: Number(r.expires_at),
    }));
    const seats = (
      this.db
        .prepare('SELECT account_id, campaign_id FROM seat WHERE account_id IS NOT NULL')
        .all() as Array<Record<string, unknown>>
    ).map((r) => ({ accountId: r.account_id as string, campaignId: r.campaign_id as string }));
    return { accounts, sessions, seats };
  }

  apply(loaded: Loaded): void {
    this.byId.clear();
    this.byKey.clear();
    this.sessions.clear();
    this.campaigns.clear();
    for (const a of loaded.accounts) {
      this.byId.set(a.id, a);
      this.byKey.set(usernameKey(a.username), a);
    }
    const now = this.now();
    for (const s of loaded.sessions) {
      if (s.expiresAt > now && this.byId.has(s.accountId)) {
        this.sessions.set(s.tokenHash, { accountId: s.accountId, expiresAt: s.expiresAt });
      }
    }
    for (const s of loaded.seats) this.noteCampaign(s.accountId, s.campaignId);
  }

  get(accountId: string | null | undefined): Account | null {
    return (accountId && this.byId.get(accountId)) || null;
  }

  async register(username: string, password: string): Promise<Account> {
    const shown = username.trim().replace(/\s+/g, ' ');
    if (!USERNAME_PATTERN.test(shown)) {
      throw new AccountError(
        'Usernames are 3–32 characters: letters, numbers, spaces, dots, dashes or underscores.',
      );
    }
    if (password.length < PASSWORD_MIN || password.length > PASSWORD_MAX) {
      throw new AccountError(`Passwords need at least ${PASSWORD_MIN} characters.`);
    }
    const key = usernameKey(shown);
    if (this.byKey.has(key)) throw new AccountError('That username is taken.');
    const passwordHash = await hashPassword(password);
    // Re-check: another sign-up may have landed while this one was hashing.
    if (this.byKey.has(key)) throw new AccountError('That username is taken.');
    const account: Account = { id: nanoid(14), username: shown, passwordHash, createdAt: this.now() };
    this.byId.set(account.id, account);
    this.byKey.set(key, account);
    this.db
      .prepare(
        'INSERT INTO account (id, username, username_key, password_hash, created_at) VALUES (?,?,?,?,?)',
      )
      .run(account.id, account.username, key, account.passwordHash, account.createdAt);
    return account;
  }

  /** The account for these credentials, or null. Costs one hash either way. */
  async verify(username: string, password: string): Promise<Account | null> {
    const account = this.byKey.get(usernameKey(username)) ?? null;
    if (password.length > PASSWORD_MAX) return null;
    if (!account) {
      this.decoy ??= hashPassword('decoy');
      await verifyPassword(password, await this.decoy);
      return null;
    }
    return (await verifyPassword(password, account.passwordHash)) ? account : null;
  }

  async changePassword(account: Account, next: string): Promise<void> {
    if (next.length < PASSWORD_MIN || next.length > PASSWORD_MAX) {
      throw new AccountError(`Passwords need at least ${PASSWORD_MIN} characters.`);
    }
    account.passwordHash = await hashPassword(next);
    this.db
      .prepare('UPDATE account SET password_hash = ? WHERE id = ?')
      .run(account.passwordHash, account.id);
  }

  /** Start a session; the returned token is what goes in the cookie. */
  createSession(accountId: string): string {
    const token = nanoid(40);
    const hash = tokenHash(token);
    const createdAt = this.now();
    const expiresAt = createdAt + SESSION_TTL_MS;
    this.sessions.set(hash, { accountId, expiresAt });
    this.db
      .prepare(
        'INSERT INTO account_session (token_hash, account_id, created_at, expires_at) VALUES (?,?,?,?)',
      )
      .run(hash, accountId, createdAt, expiresAt);
    return token;
  }

  accountForSession(token: string | null | undefined): Account | null {
    if (!token) return null;
    const hash = tokenHash(token);
    const session = this.sessions.get(hash);
    if (!session) return null;
    if (session.expiresAt <= this.now()) {
      this.dropSession(hash);
      return null;
    }
    return this.byId.get(session.accountId) ?? null;
  }

  endSession(token: string | null | undefined): void {
    if (token) this.dropSession(tokenHash(token));
  }

  /** Sign an account out everywhere except (optionally) one session. */
  endOtherSessions(accountId: string, keepToken: string | null): void {
    const keep = keepToken ? tokenHash(keepToken) : null;
    for (const [hash, session] of this.sessions) {
      if (session.accountId === accountId && hash !== keep) this.dropSession(hash);
    }
  }

  private dropSession(hash: string): void {
    this.sessions.delete(hash);
    this.db.prepare('DELETE FROM account_session WHERE token_hash = ?').run(hash);
  }

  /** Remember that `accountId` has a seat in `campaignId` (for "your campaigns"). */
  noteCampaign(accountId: string, campaignId: string): void {
    let set = this.campaigns.get(accountId);
    if (!set) this.campaigns.set(accountId, (set = new Set()));
    set.add(campaignId);
  }

  /**
   * Campaign ids this account may have a seat in. A hint, not the truth: seats
   * get removed, so callers confirm against the runtime's seats.
   */
  campaignIdsFor(accountId: string): string[] {
    return [...(this.campaigns.get(accountId) ?? [])];
  }
}
