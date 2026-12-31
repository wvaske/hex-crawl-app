import { beforeEach, describe, expect, it } from 'vitest';
import { filterStateForViewer, seededRng } from '@hexcrawl/shared';
import type { ClientCommand, Token } from '@hexcrawl/shared';
import { createTestDb } from './db/index.js';
import { Store } from './state/store.js';
import { CampaignRuntime, type SeatRecord } from './state/runtime.js';
import { Hub } from './ws/hub.js';
import { createApp } from './http/app.js';
import { dispatchCommand } from './ws/handlers.js';

/**
 * Cargo, delivery and the tally (#200): a mover carries something, a group
 * that delivers on arrival takes it off the map at the end of its route and
 * counts it, and an intercepted mover's cargo is counted as lost.
 */

let store: Store;
let runtime: CampaignRuntime;
let dmSeat: SeatRecord;
let hub: Hub;
let app: ReturnType<typeof createApp>;
let mapId: string;
let n = 0;
type Json = any;

function dm(cmd: Omit<ClientCommand, 'id'>): void {
  dispatchCommand({ ...cmd, id: `c${n++}` } as ClientCommand, { runtime, seat: dmSeat, hub, rng: seededRng(1) });
}
async function post(path: string, body: unknown): Promise<Response> {
  return await app.request(`/api/integration/campaigns/${runtime.id}${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${runtime.dmSecret}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}
function group(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { id: 'caravans', name: 'Caravan', kind: 'caravan', holder: '', faction: '', color: '#553355', icon: '', glyph: '', travelMode: 'horse', pace: null, wikiPage: '', playerVisibility: null, controllers: [], secretRoads: false, journey: null, onArrival: 'deliver', tally: { delivered: 0, deliveredCount: 0, lost: 0, lostCount: 0 }, ...extra };
}
function tally() {
  return runtime.campaign.settings.retinues.find((g) => g.id === 'caravans')!.tally;
}
function tokens(): Token[] {
  return [...runtime.requireMap(mapId).tokens.values()];
}
function mover(label: string, value: number, extra: Record<string, unknown> = {}): Token {
  dm({ kind: 'token.create', mapId, q: 0, r: 0, tokenKind: 'npc', characterId: null, label, color: '#553355', glyph: '', playerVisible: false, retinueId: 'caravans', cargo: { label: 'Silver', value }, ...extra } as never);
  return tokens().find((t) => t.label === label)!;
}

beforeEach(() => {
  store = new Store(createTestDb());
  const created = store.createCampaign('Cargo', 'The DM');
  runtime = created.runtime;
  dmSeat = created.dmSeat;
  hub = new Hub();
  app = createApp(store, hub);
  n = 0;
  mapId = runtime.campaign.activeMapId!;
  dm({ kind: 'map.update', mapId, patch: { fogMode: 'manual', sightRadius: 0, milesPerHex: 6 } } as never);
  dm({ kind: 'campaign.update', settings: { npcTravelHoursPerDay: 24, retinues: [group()] } } as never);
});

describe('delivery on arrival', () => {
  it('a member that finishes its route leaves the map and its cargo is counted', () => {
    const t = mover('Caravan 1', 500);
    dm({ kind: 'token.route', tokenId: t.id, waypoints: [{ q: 2, r: 0 }] } as never);
    dm({ kind: 'time.advance', minutes: 60 } as never); // one hex at 6 mph
    expect(runtime.findToken(t.id)).not.toBeNull();
    expect(tally().deliveredCount).toBe(0);
    dm({ kind: 'time.advance', minutes: 600 } as never);
    expect(runtime.findToken(t.id)).toBeNull();
    expect(tally()).toMatchObject({ delivered: 500, deliveredCount: 1, lost: 0, lostCount: 0 });
    const line = runtime.log.find((e) => e.data?.delivered);
    expect(line).toBeDefined();
    expect(line!.visibility).toBe('dm');
    expect(line!.text).toContain('Silver (500)');
    expect(line!.data).toMatchObject({ groupId: 'caravans', cargo: { label: 'Silver', value: 500 } });
  });

  it('undo brings the mover back, same id and cargo, and takes it off the tally', () => {
    const t = mover('Caravan 1', 500);
    dm({ kind: 'token.route', tokenId: t.id, waypoints: [{ q: 2, r: 0 }] } as never);
    dm({ kind: 'time.advance', minutes: 600 } as never);
    expect(runtime.findToken(t.id)).toBeNull();
    dm({ kind: 'undo' } as never);
    const back = runtime.findToken(t.id)!;
    expect([back.q, back.r]).toEqual([0, 0]);
    expect(back.cargo).toEqual({ label: 'Silver', value: 500 });
    expect(back.route.at(-1)).toEqual({ q: 2, r: 0 });
    expect(tally()).toMatchObject({ delivered: 0, deliveredCount: 0 });
    expect(runtime.log.some((e) => e.data?.delivered)).toBe(false);
  });

  it('several deliveries in one tick add up, and undo takes all of them back', () => {
    const a = mover('Caravan 1', 300);
    const b = mover('Caravan 2', 200);
    for (const t of [a, b]) dm({ kind: 'token.route', tokenId: t.id, waypoints: [{ q: 1, r: 0 }] } as never);
    dm({ kind: 'time.advance', minutes: 600 } as never);
    expect(tally()).toMatchObject({ delivered: 500, deliveredCount: 2 });
    dm({ kind: 'undo' } as never);
    expect(tally()).toMatchObject({ delivered: 0, deliveredCount: 0 });
    expect(tokens().filter((t) => t.retinueId === 'caravans')).toHaveLength(2);
  });

  it('a patrol never delivers', () => {
    const t = mover('Patrol', 500);
    dm({ kind: 'token.route', tokenId: t.id, waypoints: [{ q: 2, r: 0 }], loop: true } as never);
    dm({ kind: 'time.advance', minutes: 60 * 24 } as never);
    expect(runtime.findToken(t.id)).not.toBeNull();
    expect(tally().deliveredCount).toBe(0);
  });

  it('a group that does not deliver leaves its member standing at the end', () => {
    dm({ kind: 'group.update', groupId: 'caravans', group: { onArrival: 'stay' } } as never);
    const t = mover('Caravan 1', 500);
    dm({ kind: 'token.route', tokenId: t.id, waypoints: [{ q: 2, r: 0 }] } as never);
    dm({ kind: 'time.advance', minutes: 600 } as never);
    expect(runtime.findToken(t.id)).toMatchObject({ q: 2, r: 0 });
    expect(tally().deliveredCount).toBe(0);
  });

  it('a member with no cargo is still counted, at no value', () => {
    const t = mover('Empty', 0, { cargo: null });
    dm({ kind: 'token.route', tokenId: t.id, waypoints: [{ q: 1, r: 0 }] } as never);
    dm({ kind: 'time.advance', minutes: 600 } as never);
    expect(tally()).toMatchObject({ delivered: 0, deliveredCount: 1 });
  });

  it('a delivery during a party move is undone with the move', () => {
    dm({ kind: 'character.create', character: { name: 'Scout', color: '#00aa00', glyph: '', speed: 30, skills: {}, extra: { bio: '', appearance: '', goals: '', inventory: '', notes: '' } } } as never);
    const charId = [...runtime.characters.keys()][0]!;
    dm({ kind: 'token.create', mapId, q: 10, r: 10, tokenKind: 'pc', characterId: charId, label: '', color: '#00aa00', glyph: '', playerVisible: true } as never);
    const pc = tokens().find((x) => x.kind === 'pc')!;
    const t = mover('Caravan 1', 500);
    dm({ kind: 'token.route', tokenId: t.id, waypoints: [{ q: 1, r: 0 }] } as never);
    dm({ kind: 'token.move', tokenId: pc.id, q: 12, r: 10, teleport: false } as never);
    expect(runtime.findToken(t.id)).toBeNull();
    expect(tally().delivered).toBe(500);
    dm({ kind: 'undo' } as never);
    expect(runtime.findToken(t.id)).not.toBeNull();
    expect(tally().delivered).toBe(0);
  });
});

describe('interception', () => {
  it('removes the mover, counts its cargo as lost, and is undoable', () => {
    const t = mover('Caravan 1', 750);
    dm({ kind: 'token.intercept', tokenId: t.id } as never);
    expect(runtime.findToken(t.id)).toBeNull();
    expect(tally()).toMatchObject({ lost: 750, lostCount: 1, delivered: 0, deliveredCount: 0 });
    const line = runtime.log.find((e) => e.data?.intercepted)!;
    expect(line.visibility).toBe('dm');
    dm({ kind: 'undo' } as never);
    expect(runtime.findToken(t.id)).toMatchObject({ cargo: { label: 'Silver', value: 750 } });
    expect(tally()).toMatchObject({ lost: 0, lostCount: 0 });
    expect(runtime.log.some((e) => e.data?.intercepted)).toBe(false);
  });

  it('only the DM can, and only an NPC', () => {
    const t = mover('Caravan 1', 1);
    const player = runtime.createSeat('player', 'P');
    expect(() =>
      dispatchCommand({ kind: 'token.intercept', tokenId: t.id, id: 'x' } as ClientCommand, { runtime, seat: player, hub, rng: seededRng(1) }),
    ).toThrow();
    expect(runtime.findToken(t.id)).not.toBeNull();
  });

  it('switches its presence content off, and undo switches it back on', () => {
    const t = mover('Caravan 1', 1);
    dm({ kind: 'content.upsert', content: { id: null, mapId, q: 0, r: 0, type: 'other', title: 'Dust on the road', dmNotes: '', glyph: '', clues: [] } } as never);
    const content = [...runtime.requireMap(mapId).contents.values()][0]!;
    dm({ kind: 'token.update', tokenId: t.id, patch: { contentId: content.id } } as never);
    dm({ kind: 'token.intercept', tokenId: t.id } as never);
    expect(runtime.requireMap(mapId).contents.get(content.id)!.enabled).toBe(false);
    dm({ kind: 'undo' } as never);
    expect(runtime.requireMap(mapId).contents.get(content.id)!.enabled).toBe(true);
  });
});

describe('who sees it', () => {
  it('players get no cargo and no tally, for a group they can see included', () => {
    dm({ kind: 'group.update', groupId: 'caravans', group: { kind: 'retinue', tally: { delivered: 900, deliveredCount: 3, lost: 100, lostCount: 1 } } } as never);
    mover('Seen', 500, { playerVisible: true, visibleThroughFog: true });
    const view = filterStateForViewer(runtime.buildFullState(), { seatId: 'p', role: 'player', characterId: null });
    const g = view.campaign.settings.retinues.find((x) => x.id === 'caravans')!;
    expect(g.tally).toEqual({ delivered: 0, deliveredCount: 0, lost: 0, lostCount: 0 });
    expect(g.onArrival).toBe('stay');
    const seen = view.mapState!.tokens.find((x) => x.label === 'Seen')!;
    expect(seen.cargo).toBeNull();
    for (const m of view.movers) expect(m.cargo).toBeNull();
    expect(JSON.stringify(view)).not.toContain('Silver');
    // The DM sees all of it.
    const dmView = filterStateForViewer(runtime.buildFullState(), { seatId: dmSeat.id, role: 'dm', characterId: null });
    expect(dmView.movers.find((m) => m.label === 'Seen')!.cargo).toEqual({ label: 'Silver', value: 500 });
    expect(dmView.campaign.settings.retinues[0]!.tally.delivered).toBe(900);
  });

  it('the DM can correct the tally by hand', () => {
    dm({ kind: 'group.update', groupId: 'caravans', group: { tally: { delivered: 42, deliveredCount: 2, lost: 0, lostCount: 0 } } } as never);
    expect(tally()).toEqual({ delivered: 42, deliveredCount: 2, lost: 0, lostCount: 0 });
  });
});

describe('storage and the integration API', () => {
  it('cargo survives a restart', async () => {
    const t = mover('Caravan 1', 500);
    const reloaded = (await new Store(store.db).loadCampaign(runtime.id))!;
    expect(reloaded.findToken(t.id)!.cargo).toEqual({ label: 'Silver', value: 500 });
  });

  it('the tokens endpoint takes cargo, and a re-seed of groups keeps the tally', async () => {
    const res = await (await post('/tokens', { mapId, label: 'Caravan', labelSeries: true, retinueId: 'caravans', q: 0, r: 0, cargo: { label: 'Coin', value: 120 } })).json() as Json;
    expect(runtime.findToken(res.tokenId)!.cargo).toEqual({ label: 'Coin', value: 120 });
    dm({ kind: 'token.intercept', tokenId: res.tokenId } as never);
    const { tally: _t, onArrival: _o, ...seed } = group();
    await post('/retinues', { retinues: [seed] });
    expect(tally()).toMatchObject({ lost: 120, lostCount: 1 });
    expect(runtime.campaign.settings.retinues[0]!.onArrival).toBe('deliver');
  });
});

describe('delivery across a map border', () => {
  it('a route that ends on the hex where it crosses still delivers, and undo takes it back', () => {
    // Two maps side by side on the overview, as in map-crossing.test.ts:
    // West owns x < 400 of the shared ground, East the rest. West (6,-3) is
    // East (0,0).
    const box = (x0: number, x1: number) => [
      { x: x0, y: -1000 },
      { x: x1, y: -1000 },
      { x: x1, y: 1000 },
      { x: x0, y: 1000 },
    ];
    const newMap = (name: string): string => {
      const before = new Set(runtime.maps.keys());
      dm({ kind: 'map.create', name, orientation: 'flat', hexSize: 48 } as never);
      return [...runtime.maps.keys()].find((id) => !before.has(id))!;
    };
    const west = newMap('West');
    const east = newMap('East');
    dm({ kind: 'map.nest', mapId: west, placement: { parentId: mapId, x: 0, y: 0, scale: 1 }, outline: box(-1000, 400) } as never);
    dm({ kind: 'map.nest', mapId: east, placement: { parentId: mapId, x: 400, y: 0, scale: 1 }, outline: box(0, 2000) } as never);
    dm({ kind: 'token.create', mapId: west, q: 4, r: -2, tokenKind: 'npc', characterId: null, label: 'Border run', color: '#553355', glyph: '', playerVisible: false, retinueId: 'caravans', cargo: { label: 'Silver', value: 250 } } as never);
    const t = [...runtime.requireMap(west).tokens.values()].find((x) => x.label === 'Border run')!;
    dm({ kind: 'token.route', tokenId: t.id, waypoints: [{ q: 6, r: -3 }] } as never);
    expect(runtime.findToken(t.id)!.route.length).toBeGreaterThan(0);
    dm({ kind: 'time.advance', minutes: 3 * 24 * 60 } as never);
    expect(runtime.findToken(t.id)).toBeNull();
    expect(tally()).toMatchObject({ delivered: 250, deliveredCount: 1 });
    dm({ kind: 'undo' } as never);
    expect(runtime.findToken(t.id)).toMatchObject({ mapId: west, q: 4, r: -2, cargo: { label: 'Silver', value: 250 } });
    expect(tally()).toMatchObject({ delivered: 0, deliveredCount: 0 });
  });
});
