import { beforeEach, describe, expect, it } from 'vitest';
import { filterStateForViewer, seededRng } from '@hexcrawl/shared';
import type { ClientCommand, CommandInput } from '@hexcrawl/shared';
import { createTestDb } from './db/index.js';
import { Store } from './state/store.js';
import { CampaignRuntime, type SeatRecord } from './state/runtime.js';
import { Hub } from './ws/hub.js';
import { dispatchCommand } from './ws/handlers.js';

/**
 * Per-connection map views: a snapshot shows the map its connection asked
 * for and still says which map the party is on, so a tab can browse another
 * map without losing track of (or moving) everyone else.
 */

let runtime: CampaignRuntime;
let dmSeat: SeatRecord;
let hub: Hub;
let n = 0;

function dm(cmd: CommandInput): void {
  dispatchCommand({ ...cmd, id: `v${n++}` } as ClientCommand, {
    runtime,
    seat: dmSeat,
    hub,
    rng: seededRng(1),
  });
}

beforeEach(() => {
  const store = new Store(createTestDb());
  const created = store.createCampaign('Views', 'The DM');
  runtime = created.runtime;
  dmSeat = created.dmSeat;
  hub = new Hub();
  dm({ kind: 'map.create', name: 'North', orientation: 'flat', hexSize: 48 });
  dm({ kind: 'map.create', name: 'South', orientation: 'flat', hexSize: 48 });
});

describe('per-connection map views', () => {
  it('reports the party map separately from the viewed map', () => {
    const [north, south] = [...runtime.maps.values()];
    expect(runtime.campaign.activeMapId).toBe(north!.id);

    const following = runtime.buildFullState(null);
    expect(following.campaign.activeMapId).toBe(north!.id);
    expect(following.partyMapId).toBe(north!.id);

    const browsing = runtime.buildFullState(south!.id);
    expect(browsing.campaign.activeMapId).toBe(south!.id);
    expect(browsing.partyMapId).toBe(north!.id);
  });

  it('keeps a pinned view when the DM moves the party, and tells players too', () => {
    const [north, south] = [...runtime.maps.values()];
    dm({ kind: 'map.setActive', mapId: south!.id });

    const pinned = runtime.buildFullState(north!.id);
    expect(pinned.campaign.activeMapId).toBe(north!.id);
    expect(pinned.partyMapId).toBe(south!.id);

    const player = filterStateForViewer(pinned, { role: 'player', seatId: 'p', characterId: null });
    expect(player.campaign.activeMapId).toBe(north!.id);
    expect(player.partyMapId).toBe(south!.id);
  });

  it('falls back to the party map when the viewed map is gone', () => {
    const [north, south] = [...runtime.maps.values()];
    dm({ kind: 'map.delete', mapId: south!.id });
    const state = runtime.buildFullState(south!.id);
    expect(state.campaign.activeMapId).toBe(north!.id);
    expect(state.partyMapId).toBe(north!.id);
  });
});
