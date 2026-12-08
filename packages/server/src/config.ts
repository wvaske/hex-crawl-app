import fs from 'node:fs';
import path from 'node:path';

/**
 * Minimal `.env` loader (no dependency). Reads the first `.env` found walking
 * up from cwd to the repo root, and sets any key it defines that is not
 * already present in the real environment — real env vars always win, so
 * containers/compose/systemd override the file.
 *
 * Supported syntax: `KEY=value`, `#` comments, optional `export ` prefix,
 * single/double quoted values (`\n` unescaped inside double quotes).
 * See `.env.example` at the repo root for the documented contract.
 */
function loadDotEnv(): void {
  if (process.env.HEXCRAWL_SKIP_DOTENV) return;
  let dir = process.env.DOTENV_DIR ?? process.cwd();
  for (let i = 0; i < 5; i++) {
    const candidate = path.join(dir, '.env');
    if (fs.existsSync(candidate)) {
      applyDotEnv(candidate);
      return;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
}

function applyDotEnv(file: string): void {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return;
  }
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line
      .slice(0, eq)
      .replace(/^export\s+/, '')
      .trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    if (process.env[key] !== undefined) continue; // real env wins
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      const quote = value[0];
      value = value.slice(1, -1);
      if (quote === '"') value = value.replace(/\\n/g, '\n').replace(/\\"/g, '"');
    } else {
      const hash = value.indexOf(' #');
      if (hash >= 0) value = value.slice(0, hash).trim(); // trailing comment
    }
    process.env[key] = value;
  }
}

loadDotEnv();

export const PORT = Number(process.env.PORT ?? 3000);
export const HOST = process.env.HOST ?? '0.0.0.0';

/** All persistent state lives here: SQLite db + uploaded images. */
export const DATA_DIR = process.env.DATA_DIR ?? path.resolve(process.cwd(), '../../data');
export const DB_PATH = path.join(DATA_DIR, 'hexcrawl.db');
export const UPLOADS_DIR = path.join(DATA_DIR, 'uploads');
/**
 * Scheduled database snapshots (engine/snapshots.ts): consistent copies of the
 * SQLite file, written next to it so an off-host job can pick them up without
 * ever touching the live database. `SNAPSHOT_EVERY_HOURS=0` turns them off.
 */
export const SNAPSHOT_DIR = process.env.SNAPSHOT_DIR?.trim() || path.join(DATA_DIR, 'snapshots');
export const SNAPSHOT_EVERY_HOURS = num('SNAPSHOT_EVERY_HOURS', 24);
export const SNAPSHOT_KEEP = Math.max(1, Math.floor(num('SNAPSHOT_KEEP', 7)));

/**
 * Optional PostgreSQL connection string (issue #73). Unset — the default and
 * the quickstart path — keeps the embedded SQLite file under DATA_DIR. Set it
 * to `postgres://user:pass@host:5432/db` to put the rows on a database server
 * instead, which is what makes network-mounted (NFS) storage safe: SQLite's WAL
 * and its locking are not.
 *
 * Uploaded images stay on disk under DATA_DIR either way.
 */
export const DATABASE_URL = process.env.DATABASE_URL?.trim() ?? '';

export const MAX_UPLOAD_BYTES = 30 * 1024 * 1024;

// -- public-instance hardening (see .env.example / deploy/RUNBOOK.md) --------

function num(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function bool(name: string, fallback: boolean): boolean {
  const raw = process.env[name]?.trim().toLowerCase();
  if (raw === undefined || raw === '') return fallback;
  return raw !== '0' && raw !== 'false' && raw !== 'no' && raw !== 'off';
}

/**
 * Optional instance-level gate on campaign creation (create + restore). Unset
 * (the default) keeps the open behaviour any private instance wants.
 */
export const CREATE_PASSWORD = process.env.CREATE_PASSWORD ?? '';

/** Per-campaign cap on the total size of uploaded images. */
export const UPLOAD_QUOTA_BYTES = num('UPLOAD_QUOTA_MB', 200) * 1024 * 1024;

/**
 * Largest backup archive `POST /api/campaigns/import` accepts. Archives carry
 * every uploaded image as base64, so an image-heavy campaign can exceed the
 * 100MB default — raise it rather than trimming the backup.
 */
export const MAX_IMPORT_BYTES = num('MAX_IMPORT_MB', 100) * 1024 * 1024;

/**
 * Trust `X-Forwarded-For` for the rate-limiter's client identity. True by
 * default because the documented deployment sits behind a reverse proxy; set
 * TRUST_PROXY=0 when the server is exposed directly, or clients can spoof
 * their way around the limits.
 */
export const TRUST_PROXY = bool('TRUST_PROXY', true);

/** Requests per IP per RATE_LIMIT_WINDOW_SEC. 0 disables that limit. */
export const RATE_LIMIT_WINDOW_MS = num('RATE_LIMIT_WINDOW_SEC', 60) * 1000;
export const RATE_LIMIT_CREATE = num('RATE_LIMIT_CREATE', 3);
export const RATE_LIMIT_IMPORT = num('RATE_LIMIT_IMPORT', 3);
export const RATE_LIMIT_JOIN = num('RATE_LIMIT_JOIN', 10);
export const RATE_LIMIT_EXPORT = num('RATE_LIMIT_EXPORT', 10);
/** Sign-in / sign-up attempts (password guesses) per IP per window. */
export const RATE_LIMIT_AUTH = num('RATE_LIMIT_AUTH', 10);

/**
 * D&D Beyond game-log import (issue #146). Off by default: the feed is
 * unofficial and needs a DM's session cookie stored on the server, so an
 * instance opts in explicitly with DDB_GAMELOG=1.
 */
export const DDB_GAMELOG = /^(1|true|yes)$/i.test(process.env.DDB_GAMELOG ?? '');
