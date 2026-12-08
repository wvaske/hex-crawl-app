import { beforeEach, describe, expect, it } from 'vitest';
import { RetinueSchema, filterStateForViewer, seededRng } from '@hexcrawl/shared';
import type { ClientCommand, GroupController, Retinue } from '@hexcrawl/shared';
import { createTestDb } from './db/index.js';
import { Store } from './state/store.js';
import { CampaignRuntime, type SeatRecord } from './state/runtime.js';
import { Hub } from './ws/hub.js';
import { dispatchCommand } from './ws/handlers.js';

/**
 * Group visibility and player command of movers: a group says where players
 * see its members (always / only on a shared hex / per token), and which
 * characters may route it, send it to one place, or change its pace.
 */

let store: Store;
let runtime: CampaignRuntime;
let dmSeat: SeatRecord;
let hub: Hub;
let mapId: string;
let cmdCounter = 0;

function asSeat(seat: SeatRecord, cmd: Omit<ClientCommand, 'id'>): void {
  dispatchCommand({ ...cmd, id: `g${cmdCounter++}` } as ClientCommand, {
    runtime,
    seat,
    hub,
    rng: seededRng(1),
  });
}
const dm = (cmd: Omit<ClientCommand, 'id'>) => asSeat(dmSeat, cmd);

const ANVIL = {
  id: 'anvil',
  name: 'The Anvil',
  kind: 'retinue',
  holder: 'Xanphina',
  faction: '',
  color: '#b3b3b3',
  icon: '',
  glyph: '⚒',
  travelMode: 'horse',
  pace: null,
  wikiPage: '',
};

function setGroup(patch: Partial<Retinue>): void {
  // The socket parses commands (filling schema defaults); dispatch does not.
  const group = RetinueSchema.parse({ ...ANVIL, ...patch });
  dm({ kind: 'campaign.update', settings: { retinues: [group] } } as never);
}

function character(name: string): string {
  dm({
    kind: 'character.create',
    character: { name, color: '#00aa00', glyph: '', speed: 30, skills: {}, extra: { bio: '', appearance: '', goals: '', inventory: '', notes: '' } },
  } as never);
  return [...runtime.characters.values()].find((c) => c.name === name)!.id;
}

function player(characterId: string): SeatRecord {
  const seat = runtime.createSeat('player', 'P');
  runtime.claimCharacter(seat.id, characterId);
  return runtime.seats.get(seat.id)!;
}

function npc(q: number, r: number, extra: Record<string, unknown> = {}): string {
  dm({
    kind: 'token.create',
    mapId,
    q,
    r,
    tokenKind: 'npc',
    characterId: null,
    label: `npc${q}`,
    color: '#b3b3b3',
    glyph: '',
    playerVisible: true,
    retinueId: 'anvil',
    visibleThroughFog: false,
    ...extra,
  } as never);
  return [...runtime.requireMap(mapId).tokens.values()].find((t) => t.label === `npc${q}`)!.id;
}

function view(seat: SeatRecord) {
  return filterStateForViewer(runtime.buildFullState(mapId), {
    role: 'player',
    seatId: seat.id,
    characterId: seat.characterId,
  });
}

let scout: string;
let bard: string;

beforeEach(() => {
  store = new Store(createTestDb());
  const created = store.createCampaign('Groups', 'The DM');
  runtime = created.runtime;
  dmSeat = created.dmSeat;
  hub = new Hub();
  cmdCounter = 0;
  mapId = runtime.campaign.activeMapId!;
  dm({ kind: 'map.update', mapId, patch: { fogMode: 'manual', sightRadius: 0, milesPerHex: 6, routeExplored: false } } as never);
  dm({ kind: 'campaign.update', settings: { npcTravelHoursPerDay: 24 } } as never);
  setGroup({});
  scout = character('Scout');
  bard = character('Bard');
  dm({ kind: 'token.create', mapId, q: 0, r: 0, tokenKind: 'pc', characterId: scout, label: '', color: '#00aa00', glyph: '', playerVisible: true } as never);
});

describe('group visibility', () => {
  it('a retinue is seen by players everywhere by default, in the map and in Movers', () => {
    const far = npc(10, 0);
    const v = view(player(scout));
    expect(v.mapState!.tokens.some((t) => t.id === far)).toBe(true);
    const row = v.movers.find((m) => m.tokenId === far)!;
    expect(row).toBeDefined();
    // Player rows carry none of the DM's machinery or its orders.
    expect(row.note).toBe('');
    expect(row.where).toBeNull();
    expect(row.routeLeft).toBe(0);
    expect(v.campaign.settings.retinues.map((g) => g.id)).toEqual(['anvil']);
  });

  it('a per-token group (an army, by default) keeps the fog rules', () => {
    setGroup({ kind: 'army' });
    const far = npc(10, 0);
    const v = view(player(scout));
    expect(v.mapState!.tokens.some((t) => t.id === far)).toBe(false);
    expect(v.movers).toEqual([]);
    // …and players are not even told the group exists.
    expect(v.campaign.settings.retinues).toEqual([]);
  });

  it('"only on a shared hex" shows members standing with a PC and hides the rest', () => {
    setGroup({ playerVisibility: 'shared' });
    const far = npc(10, 0, { visibleThroughFog: true });
    const near = npc(0, 0);
    const v = view(player(scout));
    const ids = v.mapState!.tokens.map((t) => t.id);
    expect(ids).toContain(near);
    expect(ids).not.toContain(far);
    expect(v.movers.map((m) => m.tokenId)).toEqual([near]);
  });

  it('a member the DM hid stays hidden whatever the group says', () => {
    setGroup({ playerVisibility: 'always', controllers: [{ characterId: scout, route: true, send: true, pace: true }] });
    const hidden = npc(10, 0, { playerVisible: false });
    const v = view(player(scout));
    expect(v.mapState!.tokens.some((t) => t.id === hidden)).toBe(false);
    expect(v.movers).toEqual([]);
  });

  it('a commander sees their members on any hex, with the journey they gave', () => {
    setGroup({ playerVisibility: 'shared', controllers: [{ characterId: scout, route: true, send: false, pace: false }] });
    const far = npc(10, 0);
    dm({ kind: 'token.route', tokenId: far, waypoints: [{ q: 13, r: 0 }] } as never);
    const mine = view(player(scout));
    const tok = mine.mapState!.tokens.find((t) => t.id === far)!;
    expect(tok.route.length).toBe(3);
    expect(tok.note).toBe('');
    expect(mine.movers.find((m) => m.tokenId === far)!.routeLeft).toBe(3);
    // Another player sees nothing of it.
    const other = view(player(bard));
    expect(other.mapState!.tokens.some((t) => t.id === far)).toBe(false);
  });
});

describe('player orders', () => {
  const ctl = (c: Partial<GroupController>) =>
    setGroup({ controllers: [{ characterId: scout, route: false, send: false, pace: false, ...c }] });

  it('without orders a player cannot route, halt or pace a mover', () => {
    const t = npc(10, 0);
    const p = player(scout);
    expect(() => asSeat(p, { kind: 'token.route', tokenId: t, waypoints: [{ q: 12, r: 0 }] } as never)).toThrow();
    expect(() => asSeat(p, { kind: 'token.route', tokenId: t, waypoints: [] } as never)).toThrow();
    expect(() => asSeat(p, { kind: 'token.update', tokenId: t, patch: { pace: 'fast' } } as never)).toThrow();
  });

  it('send: one destination, never a patrol; may halt', () => {
    ctl({ send: true });
    const t = npc(10, 0);
    const p = player(scout);
    asSeat(p, { kind: 'token.route', tokenId: t, waypoints: [{ q: 12, r: 0 }] } as never);
    const tok = () => runtime.requireMap(mapId).tokens.get(t)!;
    expect(tok().route.map((h) => h.q)).toEqual([11, 12]);
    expect(tok().loop).toBe(false);
    expect(() =>
      asSeat(p, { kind: 'token.route', tokenId: t, waypoints: [{ q: 12, r: 0 }, { q: 12, r: 2 }] } as never),
    ).toThrow(/one place/);
    expect(() =>
      asSeat(p, { kind: 'token.route', tokenId: t, waypoints: [{ q: 12, r: 0 }], loop: true } as never),
    ).toThrow();
    expect(() => asSeat(p, { kind: 'token.update', tokenId: t, patch: { loop: true } } as never)).toThrow();
    asSeat(p, { kind: 'token.route', tokenId: t, waypoints: [] } as never);
    expect(tok().route).toEqual([]);
    // The DM learns who gave the order.
    expect(runtime.log.some((e) => e.visibility === 'dm' && /Scout orders npc10: travel to 12,0/.test(e.text))).toBe(true);
  });

  it('route: waypoints and patrols; pace: pace only', () => {
    ctl({ route: true, pace: true });
    const t = npc(10, 0);
    const p = player(scout);
    asSeat(p, { kind: 'token.route', tokenId: t, waypoints: [{ q: 12, r: 0 }, { q: 12, r: 2 }], loop: true } as never);
    const tok = () => runtime.requireMap(mapId).tokens.get(t)!;
    expect(tok().loop).toBe(true);
    expect(tok().route.length).toBeGreaterThan(2);
    asSeat(p, { kind: 'token.update', tokenId: t, patch: { pace: 'fast' } } as never);
    expect(tok().pace).toBe('fast');
    // Nothing else about the token is theirs.
    expect(() => asSeat(p, { kind: 'token.update', tokenId: t, patch: { note: 'mine now' } } as never)).toThrow();
    expect(() => asSeat(p, { kind: 'token.update', tokenId: t, patch: { travelMode: 'foot' } } as never)).toThrow();
    // Another character holds no orders.
    expect(() => asSeat(player(bard), { kind: 'token.update', tokenId: t, patch: { pace: 'careful' } } as never)).toThrow();
  });

  it('a hidden member takes no orders from players', () => {
    ctl({ route: true, send: true, pace: true });
    const t = npc(10, 0, { playerVisible: false });
    expect(() =>
      asSeat(player(scout), { kind: 'token.route', tokenId: t, waypoints: [{ q: 12, r: 0 }] } as never),
    ).toThrow();
  });
});
