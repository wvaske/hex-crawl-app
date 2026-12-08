import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { migrate } from './db/index.js';
import { openSqlite } from './db/sqlite.js';
import type { DB } from './db/driver.js';
import { Store } from './state/store.js';
import { createApp } from './http/app.js';
import { Hub } from './ws/hub.js';
import { Snapshotter, snapshotName, snapshotTime } from './engine/snapshots.js';

/** Scheduled database snapshots: consistent copies an off-host job can ship. */

let tmp: string;
let db: DB;
let clock: number;
const HOUR = 3_600_000;

const make = (over: Partial<{ everyHours: number; keep: number }> = {}): Snapshotter =>
  new Snapshotter(db, {
    dir: path.join(tmp, 'snapshots'),
    everyHours: 24,
    keep: 3,
    now: () => clock,
    log: () => {},
    ...over,
  });

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hexcrawl-snap-'));
  db = openSqlite(path.join(tmp, 'hexcrawl.db'), { wal: true });
  migrate(db);
  clock = Date.UTC(2026, 11, 8, 15, 0, 0);
});

afterEach(async () => {
  await db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('snapshots', () => {
  it('names carry their time and round-trip', () => {
    expect(snapshotName(clock)).toBe('hexcrawl-20261208T150000Z.db');
    expect(snapshotTime('hexcrawl-20261208T150000Z.db')).toBe(clock);
    expect(snapshotTime('hexcrawl-pre-logins-20261208T144445Z.db')).toBeNull();
    expect(snapshotTime('.hexcrawl-20261208T150000Z.db.partial')).toBeNull();
  });

  it('writes a snapshot that opens as a complete database, with no partial left behind', async () => {
    const store = new Store(db);
    const { runtime } = store.createCampaign('Sunless Marches', 'DM');
    const snaps = make();
    const name = await snaps.runOnce();
    expect(name).toBe('hexcrawl-20261208T150000Z.db');
    expect(fs.readdirSync(path.join(tmp, 'snapshots'))).toEqual([name]);

    const copy = openSqlite(path.join(tmp, 'snapshots', name!));
    const restored = new Store(copy).getCampaign(runtime.id);
    expect(restored?.campaign.name).toBe('Sunless Marches');
    expect(restored?.seats.size).toBe(1);
    await copy.close();
  });

  it('is due from the files on disk, so a restart neither skips nor repeats one', async () => {
    expect(make().due()).toBe(true);
    await make().runOnce();
    // A "restarted" process sees the existing file.
    expect(make().due()).toBe(false);
    clock += 23 * HOUR;
    expect(make().due()).toBe(false);
    clock += HOUR;
    expect(make().due()).toBe(true);
  });

  it('keeps only the newest N and leaves other files alone', async () => {
    const dir = path.join(tmp, 'snapshots');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'hexcrawl-pre-logins-20261208T144445Z.db'), 'manual');
    const snaps = make();
    for (let i = 0; i < 5; i++) {
      await snaps.runOnce();
      clock += 24 * HOUR;
    }
    expect(fs.readdirSync(dir).sort()).toEqual([
      'hexcrawl-20261210T150000Z.db',
      'hexcrawl-20261211T150000Z.db',
      'hexcrawl-20261212T150000Z.db',
      'hexcrawl-pre-logins-20261208T144445Z.db',
    ]);
  });

  it('is off when the interval is 0 or the driver cannot back itself up', async () => {
    const off = make({ everyHours: 0 });
    expect(off.enabled).toBe(false);
    expect(off.due()).toBe(false);
    expect(await off.runOnce()).toBeNull();
    const noBackup = new Snapshotter({ ...db, backupTo: undefined } as DB, {
      dir: tmp, everyHours: 24, keep: 3,
    });
    expect(noBackup.enabled).toBe(false);
  });

  it('records a failure without throwing, and clears it on the next success', async () => {
    const blocked = path.join(tmp, 'snapshots');
    fs.writeFileSync(blocked, 'a file where the directory should be');
    const snaps = make();
    expect(await snaps.runOnce()).toBeNull();
    expect(snaps.status().lastError).toBeTruthy();
    fs.rmSync(blocked);
    expect(await snaps.runOnce()).not.toBeNull();
    expect(snaps.status()).toMatchObject({ enabled: true, lastAt: clock, lastError: null });
  });

  it('reports under /api/health without failing the healthcheck', async () => {
    const snaps = make();
    await snaps.runOnce();
    const app = createApp(new Store(db), new Hub(), { snapshotStatus: () => snaps.status() });
    const body = (await (await app.request('/api/health')).json()) as Record<string, unknown>;
    expect(body.ok).toBe(true);
    expect(body.snapshot).toMatchObject({ enabled: true, lastFile: 'hexcrawl-20261208T150000Z.db' });
    const plain = createApp(new Store(db), new Hub());
    expect(await (await plain.request('/api/health')).json()).not.toHaveProperty('snapshot');
  });
});
