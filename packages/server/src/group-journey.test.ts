import { beforeEach, describe, expect, it } from 'vitest';
import { filterStateForViewer, nextSeriesLabel, remainingWaypoints, seededRng } from '@hexcrawl/shared';
import type { ClientCommand, Token } from '@hexcrawl/shared';
import { createTestDb } from './db/index.js';
import { Store } from './state/store.js';
import { CampaignRuntime, type SeatRecord } from './state/runtime.js';
import { Hub } from './ws/hub.js';
import { createApp } from './http/app.js';
import { dispatchCommand } from './ws/handlers.js';
import { exportCampaign, importCampaign } from './http/portability.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * A group's standing journey (#198): the route its members run. A new member
 * picks it up from where it stands, so feeding a route with a fresh caravan
 * is one call.
 */

let store: Store;
let runtime: CampaignRuntime;
let dmSeat: SeatRecord;
let hub: Hub;
let app: ReturnType<typeof createApp>;
let mapId: string;
let n = 0;

function dm(cmd: Omit<ClientCommand, 'id'>): void {
  dispatchCommand({ ...cmd, id: `j${n++}` } as ClientCommand, { runtime, seat: dmSeat, hub, rng: seededRng(1) });
}
type Json = any;
async function post(path: string, body: unknown): Promise<Response> {
  return await app.request(`/api/integration/campaigns/${runtime.id}${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${runtime.dmSecret}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

const WAYPOINTS = [{ q: 4, r: 0 }, { q: 4, r: 4 }, { q: 8, r: 4 }];
const JOURNEY = { mapId: '', start: { q: 0, r: 0 }, waypoints: WAYPOINTS, loop: false };

function group(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { id: 'caravans', name: 'Caravan', kind: 'caravan', holder: '', faction: '', color: '#553355', icon: '', glyph: '', travelMode: 'wagon', pace: null, wikiPage: '', playerVisibility: null, controllers: [], secretRoads: false, journey: null, ...extra };
}

beforeEach(() => {
  store = new Store(createTestDb());
  const created = store.createCampaign('Journeys', 'The DM');
  runtime = created.runtime;
  dmSeat = created.dmSeat;
  hub = new Hub();
  app = createApp(store, hub);
  n = 0;
  mapId = runtime.campaign.activeMapId!;
  JOURNEY.mapId = mapId;
  dm({ kind: 'map.update', mapId, patch: { fogMode: 'manual', sightRadius: 0, milesPerHex: 6 } } as never);
  dm({ kind: 'campaign.update', settings: { npcTravelHoursPerDay: 24, retinues: [group({ journey: JOURNEY })] } } as never);
});

function tokens(): Token[] {
  return [...runtime.requireMap(mapId).tokens.values()];
}
function create(q: number, r: number, label: string, extra: Record<string, unknown> = {}): Token {
  dm({ kind: 'token.create', mapId, q, r, tokenKind: 'npc', characterId: null, label, color: '#553355', glyph: '', playerVisible: false, retinueId: 'caravans', ...extra } as never);
  return tokens().find((t) => t.label === label)!;
}

describe('remainingWaypoints', () => {
  it('heads for the first waypoint when the mover is nowhere near a leg', () => {
    expect(remainingWaypoints({ q: -6, r: -6 }, WAYPOINTS)).toEqual(WAYPOINTS);
  });
  it('picks up the leg the mover stands on', () => {
    expect(remainingWaypoints({ q: 4, r: 2 }, WAYPOINTS)).toEqual(WAYPOINTS.slice(1));
    expect(remainingWaypoints({ q: 6, r: 4 }, WAYPOINTS)).toEqual(WAYPOINTS.slice(2));
  });
  it('moves on from a waypoint it stands exactly on', () => {
    expect(remainingWaypoints({ q: 4, r: 0 }, WAYPOINTS)).toEqual(WAYPOINTS.slice(1));
    expect(remainingWaypoints({ q: 4, r: 4 }, WAYPOINTS)).toEqual(WAYPOINTS.slice(2));
  });
});

describe('nextSeriesLabel', () => {
  it('counts after the highest number in use, ignoring case and other names', () => {
    expect(nextSeriesLabel('Caravan', [])).toBe('Caravan 1');
    expect(nextSeriesLabel('Caravan', ['caravan 2', 'Caravan 6', 'Caravan guard', 'Caravan 3b', 'Wagon 9'])).toBe('Caravan 7');
  });
  it('rolls over to another digit without losing the number', () => {
    const base = 'B'.repeat(58);
    expect(nextSeriesLabel(base, [`${base} 9`])).toBe(`${'B'.repeat(57)} 1`);
    expect(nextSeriesLabel(base, [`${base} 9`]).length).toBeLessThanOrEqual(60);
  });
});

describe('a new member and the group journey', () => {
  it('takes it up when asked to, ending at the last waypoint', () => {
    const t = create(0, 0, 'Caravan 1', { journey: true });
    expect(t.waypoints).toEqual(WAYPOINTS);
    expect(t.route.at(-1)).toEqual({ q: 8, r: 4 });
    expect(t.route).toContainEqual({ q: 4, r: 0 });
    expect(t.route).toContainEqual({ q: 4, r: 4 });
  });

  it('is left standing when not asked to', () => {
    const t = create(0, 0, 'Guard');
    expect(t.route).toEqual([]);
    expect(t.waypoints).toEqual([]);
  });

  it('dropped in part-way along, continues from there', () => {
    const t = create(4, 2, 'Late', { journey: true });
    expect(t.waypoints).toEqual(WAYPOINTS.slice(1));
    expect(t.route).not.toContainEqual({ q: 4, r: 0 });
    expect(t.route.at(-1)).toEqual({ q: 8, r: 4 });
  });

  it('a patrol keeps the whole circuit and loops', () => {
    dm({ kind: 'group.update', groupId: 'caravans', group: { journey: { ...JOURNEY, loop: true } } } as never);
    const t = create(4, 2, 'Patrol', { journey: true });
    expect(t.loop).toBe(true);
    expect(t.waypoints).toEqual(WAYPOINTS);
    // The first lap still starts from the leg it stands on.
    expect(t.route[0]).not.toEqual({ q: 4, r: 1 });
  });

  it('a patrol placed on its last waypoint starts the next lap instead of standing', () => {
    dm({ kind: 'group.update', groupId: 'caravans', group: { journey: { ...JOURNEY, loop: true } } } as never);
    const t = create(8, 4, 'Patrol', { journey: true });
    expect(t.loop).toBe(true);
    expect(t.route.length).toBeGreaterThan(0);
    expect(t.route.at(-1)).toEqual({ q: 8, r: 4 });
    dm({ kind: 'time.advance', minutes: 120 } as never);
    const now = runtime.findToken(t.id)!;
    expect([now.q, now.r]).not.toEqual([8, 4]);
  });

  it('walks the journey as the clock runs', () => {
    const t = create(0, 0, 'Caravan 1', { journey: true });
    const hexes = t.route.length;
    dm({ kind: 'time.advance', minutes: 60 * 24 * 3 } as never);
    const now = runtime.findToken(t.id)!;
    expect([now.q, now.r]).toEqual([8, 4]);
    expect(now.route).toEqual([]);
    expect(hexes).toBeGreaterThan(0);
  });
});

describe('changing the journey', () => {
  it('does not move members already walking; re-route does, and is undoable', () => {
    const t = create(0, 0, 'Caravan 1', { journey: true });
    const elsewhere = [{ q: -5, r: 0 }];
    dm({ kind: 'group.update', groupId: 'caravans', group: { journey: { ...JOURNEY, waypoints: elsewhere } } } as never);
    expect(runtime.findToken(t.id)!.waypoints).toEqual(WAYPOINTS);
    dm({ kind: 'group.reroute', groupId: 'caravans' } as never);
    expect(runtime.findToken(t.id)!.waypoints).toEqual(elsewhere);
    expect(runtime.findToken(t.id)!.route.at(-1)).toEqual({ q: -5, r: 0 });
    dm({ kind: 'undo' } as never);
    expect(runtime.findToken(t.id)!.waypoints).toEqual(WAYPOINTS);
  });

  it('re-route refuses a group with no journey', () => {
    dm({ kind: 'group.update', groupId: 'caravans', group: { journey: null } } as never);
    create(0, 0, 'Caravan 1');
    expect(() => dm({ kind: 'group.reroute', groupId: 'caravans' } as never)).toThrow();
  });

  it('players are not shown the journey', () => {
    dm({ kind: 'group.update', groupId: 'caravans', group: { kind: 'retinue' } } as never);
    dm({ kind: 'token.create', mapId, q: 1, r: 1, tokenKind: 'npc', characterId: null, label: 'Seen', color: '#553355', glyph: '', playerVisible: true, retinueId: 'caravans', visibleThroughFog: true } as never);
    const view = filterStateForViewer(runtime.buildFullState(), { seatId: 'p', role: 'player', characterId: null });
    const g = view.campaign.settings.retinues.find((x) => x.id === 'caravans');
    expect(g).toBeDefined();
    expect(g!.journey).toBeNull();
  });
});

describe('export and import', () => {
  it('the journey follows its map to the new id', () => {
    const uploadsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hexcrawl-journey-'));
    try {
      const archive = exportCampaign(store.db, runtime.id, uploadsDir)!;
      const imported = importCampaign(store.db, archive, { uploadsDir });
      const restored = new Store(store.db).getCampaign(imported.campaignId)!;
      const journey = restored.campaign.settings.retinues[0]!.journey!;
      expect(journey.mapId).not.toBe(mapId);
      expect(restored.maps.has(journey.mapId)).toBe(true);
      expect(journey.waypoints).toEqual(WAYPOINTS);
    } finally {
      fs.rmSync(uploadsDir, { recursive: true, force: true });
    }
  });
});

describe('spawning through the integration API', () => {
  it('one call puts a numbered member at the start and on its way', async () => {
    const a = await (await post('/tokens', { mapId, label: 'Caravan', labelSeries: true, retinueId: 'caravans', playerVisible: false })).json() as Json;
    expect(a).toMatchObject({ label: 'Caravan 1', q: 0, r: 0, updated: false });
    expect(a.routeHexes).toBeGreaterThan(0);
    const b = await (await post('/tokens', { mapId, label: 'Caravan', labelSeries: true, retinueId: 'caravans' })).json() as Json;
    expect(b.label).toBe('Caravan 2');
    expect(b.tokenId).not.toBe(a.tokenId);
    expect(tokens().filter((t) => t.retinueId === 'caravans')).toHaveLength(2);
    expect(runtime.findToken(a.tokenId)!.waypoints).toEqual(WAYPOINTS);
    expect(runtime.findToken(a.tokenId)!.playerVisible).toBe(false);
  });

  it('a spawned member is seen the way the group already is', async () => {
    // No member yet: a caravan (not a retinue) does not show through the fog.
    const first = await (await post('/tokens', { mapId, label: 'Caravan', labelSeries: true, retinueId: 'caravans', playerVisible: false })).json() as Json;
    expect(runtime.findToken(first.tokenId)!.visibleThroughFog).toBe(false);
    // The next one names no flags and copies the hidden one.
    const next = await (await post('/tokens', { mapId, label: 'Caravan', labelSeries: true, retinueId: 'caravans' })).json() as Json;
    expect(runtime.findToken(next.tokenId)).toMatchObject({ playerVisible: false, visibleThroughFog: false });
  });

  it('numbers after the highest in use, on any map', async () => {
    create(3, 3, 'Caravan 6');
    const res = await (await post('/tokens', { mapId, label: 'Caravan', labelSeries: true, retinueId: 'caravans' })).json() as Json;
    expect(res.label).toBe('Caravan 7');
  });

  it('a long base label keeps its number, and keeps counting', async () => {
    const base = 'A'.repeat(60);
    const a = await (await post('/tokens', { mapId, label: base, labelSeries: true, retinueId: 'caravans' })).json() as Json;
    const b = await (await post('/tokens', { mapId, label: base, labelSeries: true, retinueId: 'caravans' })).json() as Json;
    expect(a.label).toBe(`${'A'.repeat(58)} 1`);
    expect(b.label).toBe(`${'A'.repeat(58)} 2`);
    expect(a.label.length).toBeLessThanOrEqual(60);
  });

  it('routeTo: [] means no route, and an explicit place wins over the start', async () => {
    const res = await (await post('/tokens', { mapId, label: 'Idle', retinueId: 'caravans', q: 2, r: 2, routeTo: [] })).json() as Json;
    expect(res).toMatchObject({ q: 2, r: 2, routeHexes: 0 });
    expect(runtime.findToken(res.tokenId)!.waypoints).toEqual([]);
  });

  it('a new token with neither a place nor a journey start is refused', async () => {
    dm({ kind: 'group.update', groupId: 'caravans', group: { journey: null } } as never);
    const res = await post('/tokens', { mapId, label: 'Lost', retinueId: 'caravans' });
    expect(res.status).toBe(400);
  });

  it('a re-seed of the groups keeps the journey unless the body names it', async () => {
    const { journey: _omit, ...seed } = group();
    await post('/retinues', { retinues: [seed] });
    expect(runtime.campaign.settings.retinues[0]!.journey).toMatchObject({ waypoints: WAYPOINTS });
    await post('/retinues', { retinues: [{ ...seed, journey: null }] });
    expect(runtime.campaign.settings.retinues[0]!.journey).toBeNull();
  });

  it('lists the groups with their journeys', async () => {
    const res = await app.request(`/api/integration/campaigns/${runtime.id}/retinues`, {
      headers: { Authorization: `Bearer ${runtime.dmSecret}` },
    });
    const body = await res.json() as Json;
    expect(body.retinues[0]).toMatchObject({ id: 'caravans', journey: { start: { q: 0, r: 0 } } });
  });
});
