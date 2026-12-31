import fs from 'node:fs';
import { DATA_DIR, DATABASE_URL, DB_PATH, UPLOADS_DIR } from '../config.js';
import type { DB } from './driver.js';
import { openSqlite } from './sqlite.js';
import { PostgresDb, pgConnector } from './postgres.js';
import { POSTGRES_SCHEMA, addColumnSql } from './schema.pg.js';

export type { DB } from './driver.js';

let db: DB | null = null;

/**
 * The embedded SQLite database under DATA_DIR — the default and the quickstart
 * path. Synchronous, so it can be called from anywhere.
 */
export function getDb(): DB {
  if (db) return db;
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
  db = openSqlite(DB_PATH, { wal: true });
  migrate(db);
  return db;
}

/**
 * Open whichever backend this instance is configured for: Postgres when
 * `DATABASE_URL` is set, otherwise the embedded SQLite file. Async because the
 * Postgres driver has to connect and migrate before anything can read.
 */
export async function openDatabase(): Promise<DB> {
  if (!DATABASE_URL) return getDb();
  // Uploaded images still live on disk; only the rows move to Postgres.
  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
  const pg = new PostgresDb(pgConnector(DATABASE_URL));
  // Existing columns first, so `ensureColumn` knows what it has to add; then
  // the queued DDL + ALTERs, then a refresh so `tableColumns` is accurate for
  // the portability importer.
  await pg.refreshColumns();
  migrate(pg);
  await pg.flush();
  await pg.refreshColumns();
  db = pg;
  return pg;
}

/** For tests: an isolated in-memory database. */
export function createTestDb(): DB {
  const mem = openSqlite(':memory:');
  migrate(mem);
  return mem;
}

export function migrate(d: DB): void {
  d.exec(
    d.dialect === 'postgres'
      ? POSTGRES_SCHEMA
      : `
    CREATE TABLE IF NOT EXISTS campaign (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      dm_secret TEXT NOT NULL,
      player_secret TEXT NOT NULL,
      active_map_id TEXT,
      settings TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS seat (
      id TEXT PRIMARY KEY,
      campaign_id TEXT NOT NULL REFERENCES campaign(id) ON DELETE CASCADE,
      role TEXT NOT NULL CHECK (role IN ('dm','player')),
      name TEXT NOT NULL,
      token TEXT NOT NULL UNIQUE,
      character_id TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS seat_campaign ON seat(campaign_id);

    CREATE TABLE IF NOT EXISTS character (
      id TEXT PRIMARY KEY,
      campaign_id TEXT NOT NULL REFERENCES campaign(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      color TEXT NOT NULL,
      glyph TEXT NOT NULL DEFAULT '',
      speed INTEGER NOT NULL DEFAULT 30,
      skills TEXT NOT NULL DEFAULT '{}'
    );
    CREATE INDEX IF NOT EXISTS character_campaign ON character(campaign_id);

    CREATE TABLE IF NOT EXISTS map (
      id TEXT PRIMARY KEY,
      campaign_id TEXT NOT NULL REFERENCES campaign(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      orientation TEXT NOT NULL,
      hex_size REAL NOT NULL,
      origin_x REAL NOT NULL DEFAULT 0,
      origin_y REAL NOT NULL DEFAULT 0,
      grid_style TEXT NOT NULL DEFAULT '{}',
      sight_radius INTEGER NOT NULL DEFAULT 1,
      fog_mode TEXT NOT NULL DEFAULT 'auto',
      fog_decay INTEGER NOT NULL DEFAULT 1,
      move_mode TEXT NOT NULL DEFAULT 'free',
      miles_per_hex REAL NOT NULL DEFAULT 6,
      encounter_check TEXT NOT NULL DEFAULT '{}',
      sort_order INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS map_campaign ON map(campaign_id);

    CREATE TABLE IF NOT EXISTS image_layer (
      id TEXT PRIMARY KEY,
      map_id TEXT NOT NULL REFERENCES map(id) ON DELETE CASCADE,
      path TEXT NOT NULL,
      name TEXT NOT NULL DEFAULT 'Map image',
      x REAL NOT NULL DEFAULT 0,
      y REAL NOT NULL DEFAULT 0,
      scale REAL NOT NULL DEFAULT 1,
      opacity REAL NOT NULL DEFAULT 1,
      z INTEGER NOT NULL DEFAULT 0,
      dm_only INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS image_layer_map ON image_layer(map_id);

    CREATE TABLE IF NOT EXISTS hex (
      map_id TEXT NOT NULL REFERENCES map(id) ON DELETE CASCADE,
      q INTEGER NOT NULL,
      r INTEGER NOT NULL,
      terrain TEXT NOT NULL,
      PRIMARY KEY (map_id, q, r)
    );

    CREATE TABLE IF NOT EXISTS hex_edge (
      map_id TEXT NOT NULL REFERENCES map(id) ON DELETE CASCADE,
      q INTEGER NOT NULL,
      r INTEGER NOT NULL,
      dir INTEGER NOT NULL,
      difficulty TEXT NOT NULL,
      PRIMARY KEY (map_id, q, r, dir)
    );

    CREATE TABLE IF NOT EXISTS fog (
      map_id TEXT NOT NULL REFERENCES map(id) ON DELETE CASCADE,
      q INTEGER NOT NULL,
      r INTEGER NOT NULL,
      state TEXT NOT NULL,
      PRIMARY KEY (map_id, q, r)
    );

    CREATE TABLE IF NOT EXISTS token (
      id TEXT PRIMARY KEY,
      map_id TEXT NOT NULL REFERENCES map(id) ON DELETE CASCADE,
      q INTEGER NOT NULL,
      r INTEGER NOT NULL,
      kind TEXT NOT NULL,
      character_id TEXT,
      label TEXT NOT NULL DEFAULT '',
      color TEXT NOT NULL,
      glyph TEXT NOT NULL DEFAULT '',
      player_visible INTEGER NOT NULL DEFAULT 1
    );
    CREATE INDEX IF NOT EXISTS token_map ON token(map_id);

    CREATE TABLE IF NOT EXISTS marker (
      id TEXT PRIMARY KEY,
      map_id TEXT NOT NULL REFERENCES map(id) ON DELETE CASCADE,
      q INTEGER NOT NULL,
      r INTEGER NOT NULL,
      glyph TEXT NOT NULL,
      label TEXT NOT NULL DEFAULT '',
      dm_only INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS marker_map ON marker(map_id);

    CREATE TABLE IF NOT EXISTS content (
      id TEXT PRIMARY KEY,
      map_id TEXT NOT NULL REFERENCES map(id) ON DELETE CASCADE,
      q INTEGER NOT NULL,
      r INTEGER NOT NULL,
      type TEXT NOT NULL,
      title TEXT NOT NULL,
      dm_notes TEXT NOT NULL DEFAULT '',
      glyph TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS content_map ON content(map_id);

    CREATE TABLE IF NOT EXISTS clue (
      id TEXT PRIMARY KEY,
      content_id TEXT NOT NULL REFERENCES content(id) ON DELETE CASCADE,
      text TEXT NOT NULL,
      gate TEXT NOT NULL,
      sort_order INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS clue_content ON clue(content_id);

    CREATE TABLE IF NOT EXISTS discovery (
      id TEXT PRIMARY KEY,
      campaign_id TEXT NOT NULL REFERENCES campaign(id) ON DELETE CASCADE,
      clue_id TEXT NOT NULL REFERENCES clue(id) ON DELETE CASCADE,
      character_id TEXT NOT NULL,
      at INTEGER NOT NULL,
      how TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS discovery_campaign ON discovery(campaign_id);
    CREATE UNIQUE INDEX IF NOT EXISTS discovery_unique ON discovery(clue_id, character_id);

    CREATE TABLE IF NOT EXISTS enc_table (
      id TEXT PRIMARY KEY,
      campaign_id TEXT NOT NULL REFERENCES campaign(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      terrains TEXT NOT NULL DEFAULT '[]',
      die TEXT NOT NULL DEFAULT '1d12',
      entries TEXT NOT NULL DEFAULT '[]'
    );
    CREATE INDEX IF NOT EXISTS enc_table_campaign ON enc_table(campaign_id);

    CREATE TABLE IF NOT EXISTS log (
      id TEXT PRIMARY KEY,
      campaign_id TEXT NOT NULL REFERENCES campaign(id) ON DELETE CASCADE,
      at INTEGER NOT NULL,
      kind TEXT NOT NULL,
      text TEXT NOT NULL,
      visibility TEXT NOT NULL,
      data TEXT NOT NULL DEFAULT '{}'
    );
    CREATE INDEX IF NOT EXISTS log_campaign_at ON log(campaign_id, at);

    CREATE TABLE IF NOT EXISTS trail (
      id TEXT PRIMARY KEY,
      map_id TEXT NOT NULL REFERENCES map(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      glyph TEXT NOT NULL DEFAULT '👣',
      dm_notes TEXT NOT NULL DEFAULT '',
      gate TEXT NOT NULL DEFAULT '{"kind":"auto"}',
      cells TEXT NOT NULL DEFAULT '[]'
    );
    CREATE INDEX IF NOT EXISTS trail_map ON trail(map_id);

    CREATE TABLE IF NOT EXISTS hex_visit (
      map_id TEXT NOT NULL REFERENCES map(id) ON DELETE CASCADE,
      q INTEGER NOT NULL,
      r INTEGER NOT NULL,
      first_arrived INTEGER NOT NULL,
      last_arrived INTEGER NOT NULL,
      total_minutes INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (map_id, q, r)
    );

    CREATE TABLE IF NOT EXISTS trail_discovery (
      id TEXT PRIMARY KEY,
      campaign_id TEXT NOT NULL REFERENCES campaign(id) ON DELETE CASCADE,
      trail_id TEXT NOT NULL REFERENCES trail(id) ON DELETE CASCADE,
      cell_index INTEGER NOT NULL,
      character_id TEXT NOT NULL,
      at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS trail_discovery_campaign ON trail_discovery(campaign_id);
    CREATE UNIQUE INDEX IF NOT EXISTS trail_discovery_unique ON trail_discovery(trail_id, cell_index, character_id);

    CREATE TABLE IF NOT EXISTS search_attempt (
      id TEXT PRIMARY KEY,
      campaign_id TEXT NOT NULL REFERENCES campaign(id) ON DELETE CASCADE,
      map_id TEXT NOT NULL REFERENCES map(id) ON DELETE CASCADE,
      q INTEGER NOT NULL,
      r INTEGER NOT NULL,
      character_id TEXT NOT NULL,
      skill TEXT NOT NULL,
      roll INTEGER NOT NULL,
      modifier INTEGER NOT NULL,
      total INTEGER NOT NULL,
      at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS search_attempt_map ON search_attempt(map_id);
    CREATE UNIQUE INDEX IF NOT EXISTS search_attempt_unique ON search_attempt(map_id, q, r, character_id, skill);

    CREATE TABLE IF NOT EXISTS pending_reveal (
      id TEXT PRIMARY KEY,
      campaign_id TEXT NOT NULL REFERENCES campaign(id) ON DELETE CASCADE,
      clue_id TEXT NOT NULL REFERENCES clue(id) ON DELETE CASCADE,
      character_id TEXT NOT NULL,
      attempt_id TEXT NOT NULL REFERENCES search_attempt(id) ON DELETE CASCADE,
      direction TEXT,
      locates INTEGER NOT NULL DEFAULT 0,
      roll INTEGER NOT NULL,
      modifier INTEGER NOT NULL,
      total INTEGER NOT NULL,
      at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS pending_reveal_campaign ON pending_reveal(campaign_id);
    CREATE UNIQUE INDEX IF NOT EXISTS pending_reveal_unique ON pending_reveal(clue_id, character_id);

    CREATE TABLE IF NOT EXISTS integration_secret (
      campaign_id TEXT NOT NULL REFERENCES campaign(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      value TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (campaign_id, kind)
    );

    CREATE TABLE IF NOT EXISTS imported_roll (
      campaign_id TEXT NOT NULL REFERENCES campaign(id) ON DELETE CASCADE,
      external_id TEXT NOT NULL,
      at INTEGER NOT NULL,
      PRIMARY KEY (campaign_id, external_id)
    );

    CREATE TABLE IF NOT EXISTS plugin_data (
      campaign_id TEXT NOT NULL REFERENCES campaign(id) ON DELETE CASCADE,
      plugin_id TEXT NOT NULL,
      key TEXT NOT NULL,
      value TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (campaign_id, plugin_id, key)
    );

    CREATE TABLE IF NOT EXISTS account (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL,
      username_key TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS account_session (
      token_hash TEXT PRIMARY KEY,
      account_id TEXT NOT NULL REFERENCES account(id) ON DELETE CASCADE,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS account_session_account ON account_session(account_id);
  `,
  );
  // Additive migrations for columns introduced after first release.
  ensureColumn(d, 'content', 'show_label', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(d, 'content', 'scale_visibility', 'INTEGER NOT NULL DEFAULT 1');
  ensureColumn(d, 'content', 'wiki_page', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(d, 'image_layer', 'visible', 'INTEGER NOT NULL DEFAULT 1');
  ensureColumn(d, 'map', 'move_approval', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(d, 'token', 'party_id', 'TEXT');
  // Retinue markers: NPC tokens that belong to a faction cell and travel on
  // the campaign clock along a planned route.
  ensureColumn(d, 'token', 'retinue_id', 'TEXT');
  ensureColumn(d, 'token', 'icon', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(d, 'token', 'mph', 'REAL'); // superseded by travel_mode + pace; kept, unread
  ensureColumn(d, 'token', 'travel_mode', 'TEXT');
  ensureColumn(d, 'token', 'pace', 'TEXT');
  ensureColumn(d, 'trail', 'kind', "TEXT NOT NULL DEFAULT 'tracks'");
  ensureColumn(d, 'token', 'waypoints', "TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(d, 'token', 'loop', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(d, 'token', 'encounter_every_miles', 'REAL');
  ensureColumn(d, 'token', 'encounter_miles', 'REAL NOT NULL DEFAULT 0');
  ensureColumn(d, 'token', 'lay_tracks', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(d, 'token', 'tracks_gate', `TEXT NOT NULL DEFAULT '{"kind":"auto"}'`);
  ensureColumn(d, 'token', 'tracks_dc_per_day', 'REAL NOT NULL DEFAULT 2');
  ensureColumn(d, 'token', 'tracks_expire_days', 'REAL NOT NULL DEFAULT 7');
  ensureColumn(d, 'token', 'content_id', 'TEXT');
  ensureColumn(d, 'token', 'observe', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(d, 'token', 'observation', 'REAL NOT NULL DEFAULT 10');
  ensureColumn(d, 'token', 'journal', "TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(d, 'trail', 'fade', 'TEXT');
  ensureColumn(d, 'trail', 'mover_id', 'TEXT');
  // Secret roads and trail notes (#197).
  ensureColumn(d, 'trail', 'secret', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(d, 'trail', 'notes', "TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(d, 'trail_discovery', 'notes', "TEXT NOT NULL DEFAULT '[]'");
  // What a mover carries (#200): JSON `{label, value}` or NULL.
  ensureColumn(d, 'token', 'cargo', 'TEXT');
  ensureColumn(d, 'token', 'last_met', 'TEXT');
  ensureColumn(d, 'token', 'visible_through_fog', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(d, 'token', 'note', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(d, 'token', 'route', "TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(d, 'token', 'travel_credit', 'REAL NOT NULL DEFAULT 0');
  ensureColumn(d, 'clue', 'indicates_direction', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(d, 'clue', 'indicates_distance', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(d, 'discovery', 'distance', 'INTEGER');
  ensureColumn(d, 'pending_reveal', 'distance', 'INTEGER');
  ensureColumn(d, 'discovery', 'direction', 'TEXT');
  // Grandfather pre-existing discoveries as locating: players who could see a
  // pin before the senses rework keep seeing it.
  ensureColumn(d, 'discovery', 'locates', 'INTEGER NOT NULL DEFAULT 1');
  ensureColumn(d, 'enc_table', 'enabled', 'INTEGER NOT NULL DEFAULT 1');
  ensureColumn(d, 'character', 'ddb_id', 'TEXT');
  ensureColumn(d, 'clue', 'reveals_location', 'INTEGER NOT NULL DEFAULT 1');
  ensureColumn(d, 'content', 'enabled', 'INTEGER NOT NULL DEFAULT 1');
  ensureColumn(d, 'content', 'quest', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(d, 'content', 'known_location', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(d, 'content', 'completed', 'INTEGER NOT NULL DEFAULT 0');
  // Campaign clock (issue #57): JSON blob, zod defaults make it migration-free.
  ensureColumn(d, 'campaign', 'time', "TEXT NOT NULL DEFAULT '{}'");
  // Map settings inherited from campaign.settings.mapDefaults (issue #60):
  // JSON array of field names. Existing maps inherit nothing.
  ensureColumn(d, 'map', 'inherited_fields', "TEXT NOT NULL DEFAULT '[]'");
  // Player-placed party notes (issue #74): existing markers are all DM-placed.
  ensureColumn(d, 'marker', 'player_placed', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(d, 'marker', 'owner_seat_id', 'TEXT');

  // Sticker library (issue #67): `icon` is a sticker id, empty for the
  // emoji-glyph markers that predate it; `scale` is the size multiplier.
  ensureColumn(d, 'marker', 'icon', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(d, 'marker', 'scale', 'REAL NOT NULL DEFAULT 1');
  // Character sheet extras (issue #63): JSON blob (bio/appearance/goals/inventory/notes).
  ensureColumn(d, 'character', 'extra', "TEXT NOT NULL DEFAULT '{}'");
  // Multi-hex region footprints (issue #69): JSON array of {q,r} members
  // beside the anchor. Existing content stays single-hex.
  ensureColumn(d, 'content', 'area', "TEXT NOT NULL DEFAULT '[]'");
  // Routed travel through explored hexes (issue #130): on for every map.
  ensureColumn(d, 'map', 'route_explored', 'INTEGER NOT NULL DEFAULT 1');
  // Nested maps: { placement, outline } as one JSON blob (shared/rules/nesting.ts).
  ensureColumn(d, 'map', 'nesting', "TEXT NOT NULL DEFAULT '{}'");
  // Clue vantage hexes (issue #123): JSON arrays of {q,r}; empty = by distance.
  ensureColumn(d, 'clue', 'observe_from', "TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(d, 'content', 'observe_from', "TEXT NOT NULL DEFAULT '[]'");
  // Dice rolls with trimmings (issue #129): skill proficiencies per character
  // and the arithmetic behind a search roll's total.
  ensureColumn(d, 'character', 'proficiencies', "TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(d, 'search_attempt', 'detail', 'TEXT');
  // Optional login: the account a seat belongs to (null = cookie-only seat).
  ensureColumn(d, 'seat', 'account_id', 'TEXT');
}

/**
 * Add `column` if the table does not have it yet. `decl` is written in SQLite
 * types and translated per dialect by `columnDecl` — one declaration list, both
 * backends, so a new column can never land on only one of them.
 */
function ensureColumn(d: DB, table: string, column: string, decl: string): void {
  if (!d.tableColumns(table).has(column)) {
    d.exec(addColumnSql(table, column, decl, d.dialect));
  }
}
