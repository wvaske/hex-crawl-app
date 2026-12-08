import { beforeEach, describe, expect, it } from 'vitest';
import { filterStateForViewer, seededRng } from '@hexcrawl/shared';
import type { ClientCommand } from '@hexcrawl/shared';
import { createTestDb } from './db/index.js';
import { Store } from './state/store.js';
import { CampaignRuntime, type SeatRecord } from './state/runtime.js';
import { Hub } from './ws/hub.js';
import { dispatchCommand } from './ws/handlers.js';

/**
 * Nested maps: a region map placed on an overview. The overview shows the
 * region's always-labelled content as the region's own record, so there is
 * one item to edit; players see it there only when they could see it on the
 * region map; and the nesting survives the storage round trip.
 */

let store: Store;
let db: ReturnType<typeof createTestDb>;
let runtime: CampaignRuntime;
let dmSeat: SeatRecord;
let hub: Hub;
let n = 0;
let world: string;
let region: string;

function asSeat(seat: SeatRecord, cmd: object): void {
  dispatchCommand({ ...cmd, id: `n${n++}` } as ClientCommand, {
    runtime,
    seat,
    hub,
    rng: seededRng(1),
  });
}
const dm = (cmd: object) => asSeat(dmSeat, cmd);

function addContent(mapId: string, title: string, extra: object = {}): string {
  dm({
    kind: 'content.upsert',
    content: {
      id: null,
      mapId,
      q: 8,
      r: -4,
      type: 'settlement',
      title,
      dmNotes: '',
      glyph: '',
      showLabel: true,
      clues: [],
      ...extra,
    },
  });
  return [...runtime.mapStates.get(mapId)!.contents.values()].find((c) => c.title === title)!.id;
}

beforeEach(() => {
  db = createTestDb();
  store = new Store(db);
  const created = store.createCampaign('Nested', 'The DM');
  runtime = created.runtime;
  dmSeat = created.dmSeat;
  hub = new Hub();
  world = runtime.campaign.activeMapId!;
  dm({ kind: 'map.create', name: 'Sword Coast', orientation: 'flat', hexSize: 48 });
  region = [...runtime.maps.keys()].find((id) => id !== world)!;
  // The region is drawn at four times the overview's detail.
  dm({ kind: 'map.nest', mapId: region, placement: { parentId: world, x: 1440, y: 0, scale: 0.25 } });
});

describe('nested maps', () => {
  it('shows a region item on the overview as the same record', () => {
    const id = addContent(region, "Baldur's Gate", { dmNotes: 'Grand Dukes' });
    addContent(region, 'Hamlet', { showLabel: false });

    const overview = runtime.buildFullState(world).mapState!;
    expect(overview.contents).toEqual([]);
    expect(overview.projected).toHaveLength(1);
    const shown = overview.projected[0]!;
    expect(shown.content.id).toBe(id);
    expect(shown.mapName).toBe('Sword Coast');
    // Home hex and map are untouched; the overview hex is the projection.
    expect(shown.content).toMatchObject({ mapId: region, q: 8, r: -4 });
    expect({ q: shown.q, r: shown.r }).toEqual({ q: 22, r: -11 });

    // An edit of the one record shows on both maps.
    dm({
      kind: 'content.upsert',
      content: { ...shown.content, dmNotes: 'Edited from the overview' },
    });
    expect(runtime.mapStates.get(region)!.contents.get(id)!.dmNotes).toBe('Edited from the overview');
    expect(runtime.buildFullState(world).mapState!.projected[0]!.content).toMatchObject({
      dmNotes: 'Edited from the overview',
    });
    // The region map itself projects nothing.
    expect(runtime.buildFullState(region).mapState!.projected).toEqual([]);
  });

  it('shows players only what they could see on the home map', () => {
    addContent(region, 'Secret Keep');
    addContent(region, 'Waterdeep', { knownLocation: true });
    dm({
      kind: 'character.create',
      character: {
        name: 'Scout',
        color: '#00aa00',
        glyph: '🏹',
        speed: 30,
        skills: {},
        extra: { bio: '', appearance: '', goals: '', inventory: '', notes: '' },
      },
    });
    const characterId = [...runtime.characters.keys()][0]!;
    const view = filterStateForViewer(runtime.buildFullState(world), {
      seatId: 'p',
      role: 'player',
      characterId,
    });
    expect(view.mapState!.projected.map((p) => p.content.title)).toEqual(['Waterdeep']);
    expect(view.mapState!.projected[0]!.content).not.toHaveProperty('dmNotes');
  });

  it('leaves out items in the margin outside the region outline', () => {
    addContent(region, 'Inside');
    dm({
      kind: 'map.nest',
      mapId: region,
      outline: [
        { x: -5000, y: -5000 },
        { x: -4000, y: -5000 },
        { x: -4000, y: -4000 },
      ],
    });
    expect(runtime.buildFullState(world).mapState!.projected).toEqual([]);
    dm({ kind: 'map.nest', mapId: region, outline: [] });
    expect(runtime.buildFullState(world).mapState!.projected).toHaveLength(1);
    // Clearing the outline left the placement alone.
    expect(runtime.maps.get(region)!.placement).toMatchObject({ parentId: world });
  });

  it('refuses cycles, non-DMs and unknown parents', () => {
    expect(() =>
      dm({ kind: 'map.nest', mapId: world, placement: { parentId: region, x: 0, y: 0, scale: 1 } }),
    ).toThrow(/nested inside itself/);
    expect(() =>
      dm({ kind: 'map.nest', mapId: region, placement: { parentId: 'nope', x: 0, y: 0, scale: 1 } }),
    ).toThrow(/Parent map not found/);
    const player = runtime.createSeat('player', 'Alice');
    expect(() => asSeat(player, { kind: 'map.nest', mapId: region, placement: null })).toThrow();
  });

  it('persists nesting and detaches children when the parent is deleted', () => {
    dm({
      kind: 'map.nest',
      mapId: region,
      outline: [
        { x: 0, y: 0 },
        { x: 10, y: 0 },
        { x: 10, y: 10 },
      ],
    });
    const reloaded = new Store(db).getCampaign(runtime.id)!;
    expect(reloaded.maps.get(region)).toMatchObject({
      placement: { parentId: world, x: 1440, y: 0, scale: 0.25 },
      outline: [
        { x: 0, y: 0 },
        { x: 10, y: 0 },
        { x: 10, y: 10 },
      ],
    });

    dm({ kind: 'map.delete', mapId: world });
    expect(runtime.maps.get(region)!.placement).toBeNull();
  });
});
