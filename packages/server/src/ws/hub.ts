import type { WebSocket } from 'ws';
import type { ServerMessage, Viewer } from '@hexcrawl/shared';
import { filterStateForViewer } from '@hexcrawl/shared';
import type { CampaignRuntime, SeatRecord } from '../state/runtime.js';

export interface Conn {
  ws: WebSocket;
  runtime: CampaignRuntime;
  seat: SeatRecord;
  /** Map this connection is browsing; null follows the campaign default. */
  viewedMapId?: string | null;
}

const SYNC_COALESCE_MS = 40;

/**
 * Connection registry + snapshot-driven sync.
 *
 * Every mutation calls `scheduleSync`; shortly after, each connected client
 * receives a fresh snapshot filtered for its seat via filterStateForViewer —
 * the single security boundary. Targeted messages (acks, toasts, animation
 * hints) are sent directly.
 */
export class Hub {
  private rooms = new Map<string, Set<Conn>>();
  private pendingSync = new Map<string, NodeJS.Timeout>();

  add(conn: Conn): void {
    let room = this.rooms.get(conn.runtime.id);
    if (!room) {
      room = new Set();
      this.rooms.set(conn.runtime.id, room);
    }
    room.add(conn);
    conn.runtime.online.add(conn.seat.id);
    this.sendSnapshot(conn);
    this.scheduleSync(conn.runtime); // others see presence change
  }

  remove(conn: Conn): void {
    const room = this.rooms.get(conn.runtime.id);
    room?.delete(conn);
    // Seat may still be connected from another tab.
    const stillConnected = [...(room ?? [])].some((c) => c.seat.id === conn.seat.id);
    if (!stillConnected) conn.runtime.online.delete(conn.seat.id);
    this.scheduleSync(conn.runtime);
  }

  viewerFor(seat: SeatRecord): Viewer {
    return { seatId: seat.id, role: seat.role, characterId: seat.characterId };
  }

  /**
   * Build one connection's snapshot from a full state. A DM viewing as a
   * player (seat.viewAs) gets the player pipeline — freeze, filter, role —
   * for that character, plus `viewingAs` so the client can show the way out.
   */
  private snapshotFor(conn: Conn, full: ReturnType<CampaignRuntime['buildFullState']>): ServerMessage {
    const seat = conn.runtime.effectiveSeat(conn.seat);
    const base = seat.role === 'dm' ? full : conn.runtime.applyPlayerFreeze(full);
    const state = filterStateForViewer(base, this.viewerFor(seat));
    return {
      type: 'snapshot',
      seatId: conn.seat.id,
      role: seat.role,
      state,
      viewingAs: conn.runtime.viewingAsFor(conn.seat),
    };
  }

  sendSnapshot(conn: Conn): void {
    this.send(conn, this.snapshotFor(conn, conn.runtime.buildFullState(conn.viewedMapId)));
  }

  send(conn: Conn, message: ServerMessage): void {
    if (conn.ws.readyState === conn.ws.OPEN) {
      conn.ws.send(JSON.stringify(message));
    }
  }

  /** Send a message to specific seats (and optionally the DM). */
  sendTo(
    runtime: CampaignRuntime,
    message: ServerMessage,
    opts: { seatIds?: string[]; dm?: boolean; all?: boolean },
  ): void {
    const room = this.rooms.get(runtime.id);
    if (!room) return;
    for (const conn of room) {
      const isDm = conn.seat.role === 'dm';
      if (
        opts.all ||
        (opts.dm && isDm) ||
        (opts.seatIds && opts.seatIds.includes(conn.seat.id))
      ) {
        this.send(conn, message);
      }
    }
  }

  /**
   * Close every connection belonging to a seat: after the DM removes it, or
   * when its login signs out / changes password. A browser that still holds a
   * valid seat cookie simply reconnects; one that does not stays out.
   */
  dropSeat(runtime: CampaignRuntime, seatId: string, reason = 'Seat removed by the DM'): void {
    const room = this.rooms.get(runtime.id);
    if (!room) return;
    for (const conn of [...room]) {
      if (conn.seat.id === seatId) {
        conn.ws.close(4001, reason);
        room.delete(conn);
      }
    }
    runtime.online.delete(seatId);
  }

  /** Coalesced full-state resync for every client in the campaign. */
  scheduleSync(runtime: CampaignRuntime): void {
    if (this.pendingSync.has(runtime.id)) return;
    this.pendingSync.set(
      runtime.id,
      setTimeout(() => {
        this.pendingSync.delete(runtime.id);
        const room = this.rooms.get(runtime.id);
        if (!room) return;
        // Connections may be browsing different maps; build one full state per map.
        const fullByMap = new Map<string, ReturnType<CampaignRuntime['buildFullState']>>();
        for (const conn of room) {
          const key = conn.viewedMapId ?? '__default__';
          let full = fullByMap.get(key);
          if (!full) {
            full = runtime.buildFullState(conn.viewedMapId);
            fullByMap.set(key, full);
          }
          this.send(conn, this.snapshotFor(conn, full));
        }
      }, SYNC_COALESCE_MS),
    );
  }
}
