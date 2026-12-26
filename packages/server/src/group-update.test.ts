import { beforeEach, describe, expect, it } from 'vitest';
import { RetinueSchema, filterStateForViewer, seededRng } from '@hexcrawl/shared';
import type { ClientCommand } from '@hexcrawl/shared';
import { createTestDb } from './db/index.js';
import { Store } from './state/store.js';
import { CampaignRuntime, type SeatRecord } from './state/runtime.js';
import { Hub } from './ws/hub.js';
import { dispatchCommand } from './ws/handlers.js';

/** The token manager: group-wide edits, and tokens from maps not on screen. */

let runtime: CampaignRuntime;
let dmSeat: SeatRecord;
let hub: Hub;
let mapA: string;
let mapB: string;
let n = 0;

function asSeat(seat: SeatRecord, cmd: Record<string, unknown>): void {
  dispatchCommand({ ...cmd, id: `u${n++}` } as unknown as ClientCommand, {
    runtime,
    seat,
    hub,
    rng: seededRng(1),
  });
}
const dm = (cmd: Record<string, unknown>) => asSeat(dmSeat, cmd);

function npc(mapId: string, label: string, extra: Record<string, unknown> = {}): string {
  dm({
    kind: 'token.create', mapId, q: 1, r: 1, tokenKind: 'npc', characterId: null,
    label, color: '#111111', glyph: '', playerVisible: true, ...extra,
  });
  return [...runtime.requireMap(mapId).tokens.values()].find((t) => t.label === label)!.id;
}
const tok = (id: string) => runtime.findToken(id)!;

let here: string;
let there: string;
let other: string;

beforeEach(() => {
  const created = new Store(createTestDb()).createCampaign('Groups', 'The DM');
  runtime = created.runtime;
  dmSeat = created.dmSeat;
  hub = new Hub();
  mapA = runtime.campaign.activeMapId!;
  dm({ kind: 'map.create', name: 'North', orientation: 'flat', hexSize: 48 });
  mapB = [...runtime.maps.keys()].find((id) => id !== mapA)!;
  dm({
    kind: 'campaign.update',
    settings: {
      retinues: ['anvil', 'wolves'].map((id) =>
        RetinueSchema.parse({ id, name: id, color: '#222222', icon: 'crests/eagle' }),
      ),
    },
  });
  here = npc(mapA, 'here', { retinueId: 'anvil', travelMode: 'horse', pace: 'fast' });
  there = npc(mapB, 'there', { retinueId: 'anvil' });
  other = npc(mapA, 'other', { retinueId: 'wolves' });
});

describe('group.update', () => {
  it('brings every member into line, on every map, and no other token', () => {
    dm({ kind: 'group.update', groupId: 'anvil', group: { color: '#abcdef', travelMode: 'foot' } });
    expect(runtime.campaign.settings.retinues.find((g) => g.id === 'anvil')).toMatchObject({
      color: '#abcdef', travelMode: 'foot', icon: 'crests/eagle',
    });
    for (const id of [here, there]) expect(tok(id)).toMatchObject({ color: '#abcdef', travelMode: null });
    expect(tok(here).pace).toBe('fast'); // not part of this edit
    expect(tok(other).color).toBe('#111111');
  });

  it('patches the members, and one undo restores each to its own value', () => {
    dm({ kind: 'token.update', tokenId: there, patch: { note: 'Hold the bridge' } });
    dm({
      kind: 'group.update', groupId: 'anvil',
      group: { travelMode: null }, members: { playerVisible: false, note: 'Fall back' },
    });
    for (const id of [here, there]) expect(tok(id)).toMatchObject({ playerVisible: false, note: 'Fall back' });
    dm({ kind: 'undo' });
    expect(tok(here)).toMatchObject({ playerVisible: true, note: '', travelMode: 'horse' });
    expect(tok(there)).toMatchObject({ playerVisible: true, note: 'Hold the bridge' });
  });

  it('is the DM\'s alone', () => {
    const seat = runtime.createSeat('player', 'P');
    expect(() => asSeat(seat, { kind: 'group.update', groupId: 'anvil', members: { note: 'x' } })).toThrow();
  });
});

describe('off-map tokens', () => {
  it('reach the DM, never a player', () => {
    const full = runtime.buildFullState(mapA);
    expect(full.offMapTokens.map((t) => t.id)).toEqual([there]);
    const seat = runtime.createSeat('player', 'P');
    expect(
      filterStateForViewer(full, { role: 'player', seatId: seat.id, characterId: null }).offMapTokens,
    ).toEqual([]);
  });
});
