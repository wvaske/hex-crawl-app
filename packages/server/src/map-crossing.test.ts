import { beforeEach, describe, expect, it } from 'vitest';
import { convertHex, crossingAt, seededRng } from '@hexcrawl/shared';
import type { ClientCommand } from '@hexcrawl/shared';
import { createTestDb } from './db/index.js';
import { Store } from './state/store.js';
import { CampaignRuntime, type SeatRecord } from './state/runtime.js';
import { Hub } from './ws/hub.js';
import { dispatchCommand } from './ws/handlers.js';

/**
 * Movers crossing between neighbouring maps: two regional maps placed side
 * by side on an overview, each with an outline. A route ordered toward a hex
 * of the other map walks to the border, changes maps at the matching hex and
 * finishes there; undo puts the mover back on the map it left.
 */

let runtime: CampaignRuntime;
let dmSeat: SeatRecord;
let hub: Hub;
let n = 0;
let world: string;
let west: string;
let east: string;

function dm(cmd: object): void {
  dispatchCommand({ ...cmd, id: `x${n++}` } as ClientCommand, {
    runtime,
    seat: dmSeat,
    hub,
    rng: seededRng(1),
  });
}

const box = (x0: number, x1: number) => [
  { x: x0, y: -1000 },
  { x: x1, y: -1000 },
  { x: x1, y: 1000 },
  { x: x0, y: 1000 },
];

function newMap(name: string): string {
  const before = new Set(runtime.maps.keys());
  dm({ kind: 'map.create', name, orientation: 'flat', hexSize: 48 });
  return [...runtime.maps.keys()].find((id) => !before.has(id))!;
}

function mover(): string {
  dm({
    kind: 'token.create',
    mapId: west,
    q: 4,
    r: -2,
    tokenKind: 'npc',
    characterId: null,
    label: 'Courier',
    color: '#b3b3b3',
    glyph: '',
    playerVisible: true,
  });
  return [...runtime.requireMap(west).tokens.values()][0]!.id;
}

beforeEach(() => {
  const created = new Store(createTestDb()).createCampaign('Borders', 'The DM');
  runtime = created.runtime;
  dmSeat = created.dmSeat;
  hub = new Hub();
  world = runtime.campaign.activeMapId!;
  west = newMap('West');
  east = newMap('East');
  // Flat-top, 48px: hexes are 72px apart along a row. West owns x < 400 of
  // the shared ground, East everything from there on.
  dm({ kind: 'map.nest', mapId: west, placement: { parentId: world, x: 0, y: 0, scale: 1 }, outline: box(-1000, 400) });
  dm({ kind: 'map.nest', mapId: east, placement: { parentId: world, x: 400, y: 0, scale: 1 }, outline: box(0, 2000) });
});

describe('crossing between neighbouring maps', () => {
  it('resolves a margin hex to the neighbour that owns the ground', () => {
    expect(crossingAt(runtime.maps, west, { q: 4, r: -2 })).toBeNull();
    expect(crossingAt(runtime.maps, west, { q: 6, r: -3 })).toEqual({ mapId: east, q: 0, r: 0 });
    // Off every outline: nowhere to cross to.
    expect(crossingAt(runtime.maps, west, { q: 0, r: 40 })).toBeNull();
    expect(convertHex(runtime.maps, east, west, { q: 10, r: -5 })).toEqual({ q: 16, r: -8 });
  });

  it('walks a mover over the border and finishes the journey on the other map', () => {
    const tokenId = mover();
    // Ordered from the East map: the destination is one of ITS hexes.
    dm({ kind: 'token.route', tokenId, mapId: east, waypoints: [{ q: 10, r: -5 }] });
    const planned = runtime.findToken(tokenId)!;
    expect(planned.mapId).toBe(west);
    expect(planned.waypoints).toEqual([{ q: 16, r: -8 }]);
    expect(planned.route).toHaveLength(12);

    // The East map shows the stretch of that route it will see, in its own hexes.
    const incoming = runtime.buildFullState(east).mapState!.incoming;
    expect(incoming).toHaveLength(1);
    expect(incoming[0]).toMatchObject({ tokenId, label: 'Courier', fromMapName: 'West' });
    expect(incoming[0]!.cells[0]!.q).toBe(0);
    expect(incoming[0]!.cells[incoming[0]!.cells.length - 1]).toEqual({ q: 10, r: -5 });
    expect(runtime.buildFullState(west).mapState!.incoming).toEqual([]);

    // On foot, 6-mile hexes: two hours a hex. Four hours reaches the first
    // hex past West's outline, which is East's ground.
    dm({ kind: 'time.advance', minutes: 240 });
    const over = runtime.findToken(tokenId)!;
    expect(over.mapId).toBe(east);
    expect(runtime.requireMap(west).tokens.has(tokenId)).toBe(false);
    // The first column of East's grid (which row depends on the route taken).
    expect(over.q).toBe(0);
    expect(over.waypoints).toEqual([{ q: 10, r: -5 }]);
    expect(over.route[over.route.length - 1]).toEqual({ q: 10, r: -5 });
    expect(runtime.log.some((e) => /Courier crosses onto the East map/.test(e.text))).toBe(true);

    // Undo puts the mover back where the tick found it, on the map it left.
    dm({ kind: 'undo' });
    const back = runtime.findToken(tokenId)!;
    expect(back.mapId).toBe(west);
    expect({ q: back.q, r: back.r }).toEqual({ q: 4, r: -2 });
    expect(back.waypoints).toEqual([{ q: 16, r: -8 }]);
    expect(back.route).toHaveLength(12);

    // And the whole journey, given the time.
    for (let day = 0; day < 6; day++) dm({ kind: 'time.advance', minutes: 24 * 60 });
    const there = runtime.findToken(tokenId)!;
    expect(there.mapId).toBe(east);
    expect({ q: there.q, r: there.r }).toEqual({ q: 10, r: -5 });
    expect(there.route).toEqual([]);
  });

  it('refuses a destination on a map that is not connected', () => {
    const tokenId = mover();
    const island = newMap('Island');
    expect(() =>
      dm({ kind: 'token.route', tokenId, mapId: island, waypoints: [{ q: 1, r: 1 }] }),
    ).toThrow(/not connected/);
  });

  it('does not cross on a map without an outline', () => {
    dm({ kind: 'map.nest', mapId: west, outline: [] });
    const tokenId = mover();
    dm({ kind: 'token.route', tokenId, waypoints: [{ q: 8, r: -4 }] });
    dm({ kind: 'time.advance', minutes: 24 * 60 });
    expect(runtime.findToken(tokenId)!.mapId).toBe(west);
  });
});
