import fs from 'node:fs';
import path from 'node:path';
import type { DB } from '../db/driver.js';

/**
 * Scheduled database snapshots.
 *
 * The live `hexcrawl.db` has a WAL beside it and cannot be copied safely by
 * anything outside the process. So the process makes the copy: every
 * `everyHours` it writes a consistent snapshot into `dir` and prunes to the
 * newest `keep`. Whatever ships backups off the host (a sidecar container, a
 * cron job, a NAS pull) only ever reads finished files from that directory —
 * it needs no database access and no credentials. See deploy/RUNBOOK.md §9.
 *
 * "Due" is decided from the files on disk, not from process uptime, so a
 * restart (or five deploys in a day) neither skips a snapshot nor makes extra.
 */

export interface SnapshotStatus {
  enabled: boolean;
  /** When the newest snapshot on disk was taken (ms), or null if there is none. */
  lastAt: number | null;
  lastFile: string | null;
  /** Message of the most recent failure since the last success, or null. */
  lastError: string | null;
}

export interface SnapshotOptions {
  dir: string;
  everyHours: number;
  keep: number;
  now?: () => number;
  log?: (message: string) => void;
}

const PREFIX = 'hexcrawl-';
const PATTERN = /^hexcrawl-(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z\.db$/;

/** `hexcrawl-20261208T150000Z.db` — sortable, and the name carries the time. */
export function snapshotName(at: number): string {
  const stamp = new Date(at).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  return `${PREFIX}${stamp}.db`;
}

/** The time a snapshot file name encodes, or null if it is not one of ours. */
export function snapshotTime(name: string): number | null {
  const m = PATTERN.exec(name);
  if (!m) return null;
  return Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!, +m[6]!);
}

export class Snapshotter {
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private lastError: string | null = null;
  private readonly now: () => number;
  private readonly log: (message: string) => void;

  constructor(
    private readonly db: DB,
    private readonly opts: SnapshotOptions,
  ) {
    this.now = opts.now ?? Date.now;
    this.log = opts.log ?? ((m) => console.log(m));
  }

  get enabled(): boolean {
    return this.opts.everyHours > 0 && typeof this.db.backupTo === 'function';
  }

  /** Finished snapshots on disk, oldest first. */
  list(): Array<{ file: string; at: number }> {
    let names: string[];
    try {
      names = fs.readdirSync(this.opts.dir);
    } catch {
      return [];
    }
    return names
      .map((file) => ({ file, at: snapshotTime(file) }))
      .filter((s): s is { file: string; at: number } => s.at !== null)
      .sort((a, b) => a.at - b.at);
  }

  status(): SnapshotStatus {
    const newest = this.enabled ? this.list().at(-1) : undefined;
    return {
      enabled: this.enabled,
      lastAt: newest?.at ?? null,
      lastFile: newest?.file ?? null,
      lastError: this.lastError,
    };
  }

  due(): boolean {
    if (!this.enabled) return false;
    const newest = this.list().at(-1);
    return !newest || this.now() - newest.at >= this.opts.everyHours * 3_600_000;
  }

  /**
   * Take a snapshot now and prune. Written under a temporary name and renamed,
   * so a reader never sees a half-written file under a snapshot name.
   */
  async runOnce(): Promise<string | null> {
    if (!this.enabled || this.running) return null;
    this.running = true;
    const name = snapshotName(this.now());
    const tmp = path.join(this.opts.dir, `.${name}.partial`);
    try {
      fs.mkdirSync(this.opts.dir, { recursive: true });
      fs.rmSync(tmp, { force: true });
      await this.db.backupTo!(tmp);
      fs.renameSync(tmp, path.join(this.opts.dir, name));
      this.lastError = null;
      this.prune();
      this.log(`[snapshot] wrote ${name}`);
      return name;
    } catch (err) {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        // The directory itself is the problem; nothing to clean up.
      }
      this.lastError = err instanceof Error ? err.message : String(err);
      this.log(`[snapshot] FAILED: ${this.lastError}`);
      return null;
    } finally {
      this.running = false;
    }
  }

  private prune(): void {
    const all = this.list();
    for (const old of all.slice(0, Math.max(0, all.length - this.opts.keep))) {
      fs.rmSync(path.join(this.opts.dir, old.file), { force: true });
    }
  }

  /** Check shortly after boot, then every 15 minutes; snapshot when due. */
  start(): void {
    if (!this.enabled || this.timer) return;
    const tick = (): void => {
      if (this.due()) void this.runOnce();
    };
    setTimeout(tick, 30_000).unref();
    this.timer = setInterval(tick, 15 * 60_000);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
