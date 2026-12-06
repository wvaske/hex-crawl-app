import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ClientCommandSchema,
  ContentSchema,
  contentPlayerView,
  seededRng,
  type CampaignState,
} from '@hexcrawl/shared';
import { createTestDb } from './db/index.js';
import { Store } from './state/store.js';
import { Hub } from './ws/hub.js';
import { dispatchCommand } from './ws/handlers.js';

let store: Store;
let campaign: ReturnType<Store['createCampaign']>;
let sequence = 0;

beforeEach(() => {
  store = new Store(createTestDb());
  campaign = store.createCampaign('Completed', 'DM');
  campaign.runtime.upsertContent(ContentSchema.parse({
    id: 'barrow', mapId: campaign.runtime.campaign.activeMapId!, q: 0, r: 0,
    type: 'dungeon', title: 'Sunken Barrow', knownLocation: true, clues: [],
  }));
});

afterEach(() => store.db.close());

function run(command: Record<string, unknown>, seat = campaign.dmSeat) {
  dispatchCommand(ClientCommandSchema.parse({ id: `done-${sequence++}`, ...command }), {
    runtime: campaign.runtime, seat, hub: new Hub(), rng: seededRng(1),
  });
}

const barrow = () =>
  campaign.runtime.requireMap(campaign.runtime.campaign.activeMapId!).contents.get('barrow')!;

describe('content completed flag', () => {
  it('defaults to not completed', () => {
    expect(barrow().completed).toBe(false);
  });

  it('content.setCompleted marks, persists across a reload, clears and undoes', () => {
    run({ kind: 'content.setCompleted', contentIds: ['barrow', 'no-such-id'], completed: true });
    expect(barrow().completed).toBe(true);
    const reloaded = new Store(store.db).getCampaign(campaign.runtime.id)!;
    expect(reloaded.requireMap(reloaded.campaign.activeMapId!).contents.get('barrow')?.completed).toBe(true);

    run({ kind: 'content.setCompleted', contentIds: ['barrow'], completed: false });
    expect(barrow().completed).toBe(false);
    run({ kind: 'undo' });
    expect(barrow().completed).toBe(true);
  });

  it('survives an upsert that omits the flag, and an explicit false clears it', () => {
    run({ kind: 'content.setCompleted', contentIds: ['barrow'], completed: true });
    const { completed: _omitted, ...legacy } = barrow();
    run({ kind: 'content.upsert', content: { ...legacy, title: 'Renamed barrow' } });
    expect(barrow()).toMatchObject({ title: 'Renamed barrow', completed: true });
    run({ kind: 'content.upsert', content: { ...legacy, completed: false } });
    expect(barrow().completed).toBe(false);
  });

  it('is DM-only to set', () => {
    const player = campaign.runtime.createSeat('player', 'Player');
    expect(() =>
      run({ kind: 'content.setCompleted', contentIds: ['barrow'], completed: true }, player),
    ).toThrow();
    expect(barrow().completed).toBe(false);
  });

  it('shows on the player view of a pin the player can see', () => {
    run({ kind: 'content.setCompleted', contentIds: ['barrow'], completed: true });
    const view = contentPlayerView(barrow(), 'char', { discoveries: [] } as unknown as CampaignState);
    expect(view?.completed).toBe(true);
  });
});
