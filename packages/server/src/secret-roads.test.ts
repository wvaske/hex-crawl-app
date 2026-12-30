import { beforeEach, describe, expect, it } from 'vitest';
import { filterStateForViewer, seededRng } from '@hexcrawl/shared';
import type { CampaignState, ClientCommand } from '@hexcrawl/shared';
import { createTestDb } from './db/index.js';
import { Store } from './state/store.js';
import { CampaignRuntime, type SeatRecord } from './state/runtime.js';
import { Hub } from './ws/hub.js';
import { dispatchCommand, exploredRoute } from './ws/handlers.js';
import { planRoute } from './engine/travellers.js';

/**
 * Secret roads (#197): a road for the movers whose group knows it, tracks for
 * everyone else. Players never get it as a road, the party never routes on
 * it, and a character who crosses it finds the stretch and whatever of its
 * notes their senses (or a search) can read.
 */

let store: Store;
let runtime: CampaignRuntime;
let dmSeat: SeatRecord;
let hub: Hub;
let mapId: string;
let n = 0;

function asSeat(seat: SeatRecord, cmd: Omit<ClientCommand, 'id'>): void {
  dispatchCommand({ ...cmd, id: `s${n++}` } as ClientCommand, { runtime, seat, hub, rng: seededRng(1) });
}
function dm(cmd: Omit<ClientCommand, 'id'>): void {
  asSeat(dmSeat, cmd);
}
function viewFor(seat: SeatRecord): CampaignState {
  return filterStateForViewer(runtime.buildFullState(), {
    seatId: seat.id,
    role: seat.role,
    characterId: seat.characterId,
  });
}

beforeEach(() => {
  store = new Store(createTestDb());
  const created = store.createCampaign('Secret roads', 'The DM');
  runtime = created.runtime;
  dmSeat = created.dmSeat;
  hub = new Hub();
  n = 0;
  mapId = runtime.campaign.activeMapId!;
  dm({ kind: 'map.update', mapId, patch: { fogMode: 'manual', sightRadius: 0, milesPerHex: 6, routeExplored: false } } as never);
  dm({
    kind: 'campaign.update',
    settings: {
      npcTravelHoursPerDay: 24,
      retinues: [
        { id: 'cult', name: 'Caravans', kind: 'caravan', color: '#553355', icon: '', glyph: '', controllers: [], secretRoads: true },
        { id: 'traders', name: 'Traders', kind: 'caravan', color: '#335533', icon: '', glyph: '', controllers: [] },
      ],
    },
  } as never);
});

/** A scout (survival +2, so passive 12) with a token and a claimed seat. */
function party(q = 0, r = 0): { charId: string; tokenId: string; seat: SeatRecord } {
  dm({
    kind: 'character.create',
    character: { name: 'Scout', color: '#00aa00', glyph: '', speed: 30, skills: { survival: 2 }, extra: { bio: '', appearance: '', goals: '', inventory: '', notes: '' } },
  } as never);
  const charId = [...runtime.characters.keys()][0]!;
  const seat = runtime.createSeat('player', 'Player');
  asSeat(seat, { kind: 'seat.claimCharacter', characterId: charId } as never);
  seat.characterId = runtime.seats.get(seat.id)!.characterId;
  dm({ kind: 'token.create', mapId, q, r, tokenKind: 'pc', characterId: charId, label: 'Scout', color: '#00aa00', glyph: '', playerVisible: true } as never);
  const tokenId = [...runtime.requireMap(mapId).tokens.values()].find((t) => t.kind === 'pc')!.id;
  return { charId, tokenId, seat };
}

/** A north-south way through (2,0), which a walk along r = 0 crosses once. */
const CROSSING = [{ q: 2, r: -2 }, { q: 2, r: -1 }, { q: 2, r: 0 }, { q: 2, r: 1 }, { q: 2, r: 2 }];

function road(extra: Record<string, unknown> = {}, cells = CROSSING): string {
  dm({
    kind: 'trail.upsert',
    trail: { id: null, mapId, name: 'The quiet way', glyph: '🛤', dmNotes: '', gate: { kind: 'auto' }, cells, kind: 'road', secret: true, ...extra },
  } as never);
  return [...runtime.requireMap(mapId).trails.values()].find((t) => t.name === 'The quiet way')!.id;
}

function mover(retinueId: string): string {
  dm({ kind: 'token.create', mapId, q: 0, r: 0, tokenKind: 'npc', characterId: null, label: retinueId, color: '#553355', glyph: '', playerVisible: false, retinueId } as never);
  return [...runtime.requireMap(mapId).tokens.values()].find((t) => t.label === retinueId)!.id;
}

describe('who a secret road is a road for', () => {
  // Straight from (0,0) to (4,0) is 4 hexes; the road bows north and takes 5.
  const BOW = [{ q: 0, r: 0 }, { q: 1, r: -1 }, { q: 2, r: -1 }, { q: 3, r: -1 }, { q: 4, r: -1 }, { q: 4, r: 0 }];

  it('a mover whose group knows it takes it; any other mover walks straight', () => {
    road({}, BOW);
    const map = runtime.maps.get(mapId)!;
    const rt = runtime.requireMap(mapId);
    const knows = planRoute(runtime, map, rt.tokens.get(mover('cult'))!, [{ q: 4, r: 0 }]);
    expect(knows).toHaveLength(5);
    expect(knows).toContainEqual({ q: 2, r: -1 });
    const stranger = planRoute(runtime, map, rt.tokens.get(mover('traders'))!, [{ q: 4, r: 0 }]);
    expect(stranger).toHaveLength(4);
    expect(stranger).not.toContainEqual({ q: 2, r: -1 });
  });

  it('the party never routes on it, on explored ground included', () => {
    road({}, BOW);
    const all = [];
    for (let q = -1; q <= 5; q++) for (let r = -2; r <= 2; r++) all.push({ q, r });
    runtime.setFog(mapId, all, 'explored');
    const path = exploredRoute(runtime, mapId, { q: 0, r: 0 }, { q: 4, r: 0 })!;
    expect(path).toHaveLength(5); // start + 4 straight steps
    expect(path).not.toContainEqual({ q: 2, r: -1 });
    // The same road made public is cheaper than open ground, and is taken.
    const id = [...runtime.requireMap(mapId).trails.keys()][0]!;
    dm({ kind: 'trail.upsert', trail: { id, mapId, name: 'The quiet way', glyph: '🛤', dmNotes: '', gate: { kind: 'auto' }, cells: BOW, kind: 'road', secret: false } } as never);
    expect(exploredRoute(runtime, mapId, { q: 0, r: 0 }, { q: 4, r: 0 })).toContainEqual({ q: 2, r: -1 });
  });

  it('players are not told which groups know the secret roads', () => {
    const { seat } = party();
    dm({
      kind: 'campaign.update',
      settings: { retinues: [{ id: 'cult', name: 'Caravans', kind: 'retinue', color: '#553355', icon: '', glyph: '', controllers: [], secretRoads: true }] },
    } as never);
    dm({ kind: 'token.create', mapId, q: 3, r: 3, tokenKind: 'npc', characterId: null, label: 'Seen', color: '#553355', glyph: '', playerVisible: true, retinueId: 'cult' } as never);
    const group = viewFor(seat).campaign.settings.retinues.find((g) => g.id === 'cult');
    expect(group).toBeDefined();
    expect(group!.secretRoads).toBe(false);
    expect(viewFor(dmSeat).campaign.settings.retinues.find((g) => g.id === 'cult')!.secretRoads).toBe(true);
  });
});

describe('what players see of a secret road', () => {
  it('is never sent as a road, even over ground they have explored', () => {
    const { seat } = party(-3, 3);
    road();
    runtime.setFog(mapId, CROSSING, 'explored');
    expect(viewFor(seat).mapState!.trails).toEqual([]);
    expect(viewFor(seat).mapState!.trailSigns).toEqual([]);
    expect(viewFor(dmSeat).mapState!.trails).toHaveLength(1);
  });

  it('clearing the flag makes it an ordinary road on known ground', () => {
    const { seat } = party(-3, 3);
    const id = road();
    runtime.setFog(mapId, CROSSING.slice(0, 3), 'explored');
    dm({ kind: 'trail.upsert', trail: { id, mapId, name: 'The quiet way', glyph: '🛤', dmNotes: '', gate: { kind: 'auto' }, cells: CROSSING, kind: 'road', secret: false } } as never);
    const trails = viewFor(seat).mapState!.trails;
    expect(trails).toHaveLength(1);
    expect(trails[0]!.cells).toHaveLength(3);
  });

  it('a road made public does not hand out the notes it carried', () => {
    const { seat } = party(-3, 3);
    const id = road({ notes: [{ text: 'Whose road this is.', gate: { kind: 'skill', skill: 'survival', dc: 25, maxDistance: 0, mode: 'passive' } }] });
    runtime.setFog(mapId, CROSSING, 'explored');
    // `notes` omitted: the trail keeps them, the players' copy must not.
    dm({ kind: 'trail.upsert', trail: { id, mapId, name: 'The quiet way', glyph: '🛤', dmNotes: '', gate: { kind: 'auto' }, cells: CROSSING, kind: 'road', secret: false } } as never);
    expect(runtime.findTrail(id)!.notes).toHaveLength(1);
    expect(viewFor(seat).mapState!.trails[0]!.notes).toEqual([]);
    expect(JSON.stringify(viewFor(seat))).not.toContain('Whose road this is.');
  });

  it('a party that crosses it mid-journey finds the stretch it crossed', () => {
    const { tokenId, seat, charId } = party();
    const id = road();
    // One move, four hexes: the road is crossed at (2,0), not where they stop.
    dm({ kind: 'token.move', tokenId, q: 4, r: 0, teleport: false } as never);
    const finds = [...runtime.trailDiscoveries.values()];
    expect(finds).toHaveLength(1);
    expect(finds[0]).toMatchObject({ trailId: id, cellIndex: 2, characterId: charId });
    const view = viewFor(seat).mapState!;
    expect(view.trails).toEqual([]);
    expect(view.trailSigns).toHaveLength(1);
    expect(view.trailSigns[0]).toMatchObject({ q: 2, r: 0, route: true });
    expect(view.trailSigns[0]!.forward).toBeTruthy();
    expect(view.trailSigns[0]!.backward).toBeTruthy();
    // Undo takes the find back with the move.
    dm({ kind: 'undo' } as never);
    expect(runtime.trailDiscoveries.size).toBe(0);
  });

  it('a teleport over it finds nothing', () => {
    const { tokenId } = party();
    road();
    dm({ kind: 'token.move', tokenId, q: 4, r: 0, teleport: true } as never);
    expect(runtime.trailDiscoveries.size).toBe(0);
  });

  it('a skill-gated road is found only by a character whose passive score reaches it', () => {
    const { tokenId } = party();
    road({ gate: { kind: 'skill', skill: 'survival', dc: 13, maxDistance: 0, mode: 'passive' } });
    dm({ kind: 'token.move', tokenId, q: 4, r: 0, teleport: false } as never);
    expect(runtime.trailDiscoveries.size).toBe(0); // passive 12 < 13
    road({ gate: { kind: 'skill', skill: 'survival', dc: 12, maxDistance: 0, mode: 'passive' } }, [{ q: 6, r: -1 }, { q: 6, r: 0 }, { q: 6, r: 1 }]);
    // Two roads share a name here; only the second can be found.
    dm({ kind: 'token.move', tokenId, q: 8, r: 0, teleport: false } as never);
    expect([...runtime.trailDiscoveries.values()].map((d) => d.cellIndex)).toEqual([1]);
  });
});

describe('notes: what a finder can tell, tier by tier', () => {
  const NOTES = [
    { text: 'An unmarked travel route crosses your path.', gate: { kind: 'auto' } },
    { text: 'Wagon ruts, heavily laden.', gate: { kind: 'skill', skill: 'survival', dc: 12, maxDistance: 0, mode: 'passive' } },
    { text: 'The wheel rims are stamped with a claw.', gate: { kind: 'skill', skill: 'survival', dc: 30, maxDistance: 0, mode: 'passive' } },
    { text: 'Boot nails set in a five-point pattern.', gate: { kind: 'skill', skill: 'investigation', dc: 2, maxDistance: 0, mode: 'active' } },
  ];

  it('passive senses read the tiers they reach; the rest stay unread', () => {
    const { tokenId, seat } = party();
    road({ notes: NOTES });
    dm({ kind: 'token.move', tokenId, q: 4, r: 0, teleport: false } as never);
    const sign = viewFor(seat).mapState!.trailSigns[0]!;
    expect(sign.notes).toEqual([NOTES[0]!.text, NOTES[1]!.text]);
    // The owner's seat and the DM each get a line per note; nobody else does.
    const lines = runtime.log.filter((e) => e.kind === 'discovery');
    expect(lines.filter((e) => e.visibility === 'dm')).toHaveLength(2);
    expect(lines.filter((e) => e.visibility === seat.id)).toHaveLength(2);
    expect(lines.filter((e) => e.visibility === 'all')).toHaveLength(0);
  });

  it('a search on the hex reads a note the roll beats, without a new cell', () => {
    const { tokenId, seat, charId } = party();
    road({ notes: NOTES });
    dm({ kind: 'token.move', tokenId, q: 2, r: 0, teleport: false } as never);
    expect(runtime.trailDiscoveries.size).toBe(1);
    dm({ kind: 'check.roll', skill: 'investigation', dc: null, characterIds: [charId], mapId, hex: { q: 2, r: 0 } } as never);
    expect(runtime.trailDiscoveries.size).toBe(1);
    expect(viewFor(seat).mapState!.trailSigns[0]!.notes).toEqual([NOTES[0]!.text, NOTES[1]!.text, NOTES[3]!.text]);
  });

  it('a stretch first found by a search also gives up what passive senses reach', () => {
    const { tokenId, seat, charId } = party();
    // Only a rolled investigation finds the road at all.
    road({ gate: { kind: 'skill', skill: 'investigation', dc: 2, maxDistance: 0, mode: 'active' }, notes: NOTES });
    dm({ kind: 'token.move', tokenId, q: 2, r: 0, teleport: false } as never);
    expect(runtime.trailDiscoveries.size).toBe(0);
    dm({ kind: 'check.roll', skill: 'investigation', dc: null, characterIds: [charId], mapId, hex: { q: 2, r: 0 } } as never);
    expect(runtime.trailDiscoveries.size).toBe(1);
    // The "anyone" note, the passive survival one, and the investigation one.
    expect(viewFor(seat).mapState!.trailSigns[0]!.notes).toEqual([NOTES[0]!.text, NOTES[1]!.text, NOTES[3]!.text]);
  });

  it('notes written later are read on the next visit, and undo unreads them', () => {
    const { tokenId, seat } = party();
    const id = road();
    dm({ kind: 'token.move', tokenId, q: 2, r: 0, teleport: false } as never);
    dm({ kind: 'token.move', tokenId, q: 0, r: 0, teleport: false } as never);
    dm({ kind: 'trail.upsert', trail: { id, mapId, name: 'The quiet way', glyph: '🛤', dmNotes: '', gate: { kind: 'auto' }, cells: CROSSING, kind: 'road', notes: NOTES } } as never);
    // Still secret: an omitted flag keeps what the trail had.
    expect(runtime.findTrail(id)!.secret).toBe(true);
    expect(viewFor(seat).mapState!.trailSigns[0]!.notes).toEqual([]);
    dm({ kind: 'token.move', tokenId, q: 2, r: 0, teleport: false } as never);
    expect(runtime.trailDiscoveries.size).toBe(1);
    expect(viewFor(seat).mapState!.trailSigns[0]!.notes).toHaveLength(2);
    dm({ kind: 'undo' } as never);
    expect(runtime.trailDiscoveries.size).toBe(1);
    expect(viewFor(seat).mapState!.trailSigns[0]!.notes).toEqual([]);
  });

  it('notes are known of the whole trail, and survive a restart', async () => {
    const { tokenId, seat } = party();
    const id = road({ notes: NOTES });
    dm({ kind: 'token.move', tokenId, q: 2, r: 0, teleport: false } as never);
    dm({ kind: 'token.move', tokenId, q: 2, r: 1, teleport: false } as never);
    const signs = viewFor(seat).mapState!.trailSigns;
    expect(signs).toHaveLength(2);
    for (const s of signs) expect(s.notes).toHaveLength(2);

    const reloaded = (await new Store(store.db).loadCampaign(runtime.id))!;
    const trail = reloaded.findTrail(id)!;
    expect(trail.secret).toBe(true);
    expect(trail.notes.map((x) => x.text)).toEqual(NOTES.map((x) => x.text));
    expect([...reloaded.trailDiscoveries.values()].flatMap((d) => d.notes)).toHaveLength(2);
  });

  it('tracks can carry notes too', () => {
    const { tokenId, seat } = party();
    dm({
      kind: 'trail.upsert',
      trail: { id: null, mapId, name: 'Footprints', glyph: '👣', dmNotes: '', gate: { kind: 'auto' }, cells: CROSSING, notes: [NOTES[0]] },
    } as never);
    dm({ kind: 'token.move', tokenId, q: 2, r: 0, teleport: false } as never);
    const sign = viewFor(seat).mapState!.trailSigns[0]!;
    expect(sign.route).toBe(false);
    expect(sign.notes).toEqual([NOTES[0]!.text]);
  });
});
