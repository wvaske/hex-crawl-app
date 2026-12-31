import { beforeEach, describe, expect, it } from 'vitest';
import { MEETING_COOLDOWN_MINUTES, filterStateForViewer, seededRng } from '@hexcrawl/shared';
import type { ClientCommand, Token } from '@hexcrawl/shared';
import { createTestDb } from './db/index.js';
import { Store } from './state/store.js';
import { CampaignRuntime, type SeatRecord } from './state/runtime.js';
import { Hub } from './ws/hub.js';
import { dispatchCommand } from './ws/handlers.js';
import { rollSurprise } from './engine/meetings.js';
import { clockAfterWindow } from './engine/travellers.js';

/**
 * The party crossing paths with a mover (#199). Same hex at the same moment
 * is a meeting, with no chance roll; the dice only decide surprise. The map
 * is 6 miles a hex: the party walks a hex in 120 minutes, a caravan on
 * horseback rides one in 60, and movers travel round the clock.
 */

let store: Store;
let runtime: CampaignRuntime;
let dmSeat: SeatRecord;
let hub: Hub;
let mapId: string;
let n = 0;

function dm(cmd: Omit<ClientCommand, 'id'>): void {
  dispatchCommand({ ...cmd, id: `c${n++}` } as ClientCommand, { runtime, seat: dmSeat, hub, rng: seededRng(1) });
}
function group(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { id: 'caravans', name: 'Caravan', kind: 'caravan', holder: '', faction: '', color: '#553355', icon: '', glyph: '', travelMode: 'horse', pace: null, wikiPage: '', playerVisibility: null, controllers: [], secretRoads: false, journey: null, onArrival: 'stay', tally: { delivered: 0, deliveredCount: 0, lost: 0, lostCount: 0 }, meetsParty: true, stealth: 0, passivePerception: 10, ...extra };
}
function tokens(): Token[] {
  return [...runtime.requireMap(mapId).tokens.values()];
}
function mover(label: string, q: number, r: number, to: { q: number; r: number } | null, extra: Record<string, unknown> = {}): Token {
  dm({ kind: 'token.create', mapId, q, r, tokenKind: 'npc', characterId: null, label, color: '#553355', glyph: '', playerVisible: false, retinueId: 'caravans', ...extra } as never);
  const t = tokens().find((x) => x.label === label)!;
  if (to) dm({ kind: 'token.route', tokenId: t.id, waypoints: [to] } as never);
  return runtime.findToken(t.id)!;
}
/** A watchful scout (Perception +3, Stealth +1) with a token and a claimed seat. */
function party(q = 0, r = 0): { charId: string; tokenId: string; seat: SeatRecord } {
  dm({
    kind: 'character.create',
    character: { name: 'Scout', color: '#00aa00', glyph: '', speed: 30, skills: { perception: 3, stealth: 1 }, extra: { bio: '', appearance: '', goals: '', inventory: '', notes: '' } },
  } as never);
  const charId = [...runtime.characters.keys()][0]!;
  const seat = runtime.createSeat('player', 'Player');
  dispatchCommand({ kind: 'seat.claimCharacter', characterId: charId, id: `s${n++}` } as ClientCommand, { runtime, seat, hub, rng: seededRng(1) });
  seat.characterId = runtime.seats.get(seat.id)!.characterId;
  dm({ kind: 'token.create', mapId, q, r, tokenKind: 'pc', characterId: charId, label: 'Scout', color: '#00aa00', glyph: '', playerVisible: true } as never);
  const tokenId = tokens().find((t) => t.kind === 'pc')!.id;
  return { charId, tokenId, seat };
}
function meetings() {
  return runtime.log.filter((e) => e.data?.meeting);
}
function clock(): number {
  return runtime.campaign.time.minutes;
}

beforeEach(() => {
  store = new Store(createTestDb());
  const created = store.createCampaign('Meetings', 'The DM');
  runtime = created.runtime;
  dmSeat = created.dmSeat;
  hub = new Hub();
  n = 0;
  mapId = runtime.campaign.activeMapId!;
  dm({ kind: 'map.update', mapId, patch: { fogMode: 'manual', sightRadius: 0, milesPerHex: 6, routeExplored: false } } as never);
  dm({ kind: 'campaign.update', settings: { npcTravelHoursPerDay: 24, retinues: [group()] } } as never);
});

describe('a mover passing a party that is not moving', () => {
  it('is reported with the minute it came through, to the DM only', () => {
    const p = party(2, 0);
    const t = mover('Caravan 1', 0, 0, { q: 4, r: 0 });
    const start = clock();
    dm({ kind: 'time.advance', minutes: 300 } as never);
    expect(meetings()).toHaveLength(1);
    const line = meetings()[0]!;
    expect(line.kind).toBe('encounter');
    expect(line.visibility).toBe('dm');
    expect(line.text).toContain('Caravan 1');
    // Two hexes at 60 minutes each: inside the rest, not at its end.
    expect(line.data).toMatchObject({ tokenId: t.id, mapId, q: 2, r: 0, at: start + 120, groupId: 'caravans' });
    expect(['neither', 'party', 'mover', 'both']).toContain(line.data!.surprise);
    expect(runtime.findToken(t.id)!.lastMet).toMatchObject({ at: start + 120, q: 2, r: 0 });
    // The mover kept going: it is not held at the meeting hex.
    expect(runtime.findToken(t.id)).toMatchObject({ q: 4, r: 0 });
    // Nothing reaches the players.
    const view = filterStateForViewer(runtime.buildFullState(), { seatId: p.seat.id, role: 'player', characterId: p.charId });
    expect(JSON.stringify(view)).not.toContain('lastMet":{');
    expect(view.log.some((e) => e.data?.meeting)).toBe(false);
    expect(view.campaign.settings.retinues.every((g) => !g.meetsParty)).toBe(true);
  });

  it('says nothing for a group that does not report meetings', () => {
    dm({ kind: 'campaign.update', settings: { retinues: [group({ meetsParty: false })] } } as never);
    party(2, 0);
    mover('Caravan 1', 0, 0, { q: 4, r: 0 });
    dm({ kind: 'time.advance', minutes: 300 } as never);
    expect(meetings()).toHaveLength(0);
  });

  it('says nothing about a mover that was already in the hex when the clock started', () => {
    party(2, 0);
    mover('Camp', 2, 0, null);
    dm({ kind: 'time.advance', minutes: 300 } as never);
    expect(meetings()).toHaveLength(0);
  });

  it('undo takes back the clock, the mover, its stamp and the log line', () => {
    party(2, 0);
    const t = mover('Caravan 1', 0, 0, { q: 4, r: 0 });
    const start = clock();
    dm({ kind: 'time.advance', minutes: 300 } as never);
    expect(meetings()).toHaveLength(1);
    dm({ kind: 'undo' } as never);
    expect(clock()).toBe(start);
    expect(runtime.findToken(t.id)).toMatchObject({ q: 0, r: 0, lastMet: null });
    expect(meetings()).toHaveLength(0);
  });
});

describe('a travelling party', () => {
  it('halts at a camped mover and is charged only that far', () => {
    const p = party(0, 0);
    const t = mover('Camp', 3, 0, null);
    const start = clock();
    dm({ kind: 'token.move', tokenId: p.tokenId, q: 6, r: 0, teleport: false } as never);
    expect(runtime.findToken(p.tokenId)).toMatchObject({ q: 3, r: 0 });
    expect(clock()).toBe(start + 360);
    expect(meetings()).toHaveLength(1);
    expect(meetings()[0]!.data).toMatchObject({ tokenId: t.id, q: 3, r: 0, at: start + 360 });
    const travel = runtime.log.find((e) => e.kind === 'travel' && e.data?.tokenId === p.tokenId)!;
    expect(travel.data).toMatchObject({ stoppedBy: 'encounter', hexes: 3 });
    // The travel line everyone reads does not name the mover.
    expect(travel.text).not.toContain('Camp');
  });

  it('meets a mover coming the other way where their times overlap', () => {
    const p = party(0, 0);
    const t = mover('Caravan 1', 6, 0, { q: 0, r: 0 });
    const start = clock();
    dm({ kind: 'token.move', tokenId: p.tokenId, q: 6, r: 0, teleport: false } as never);
    // The party enters (2,0) at 240; the caravan, a hex an hour, at 240 too.
    expect(runtime.findToken(p.tokenId)).toMatchObject({ q: 2, r: 0 });
    expect(runtime.findToken(t.id)).toMatchObject({ q: 2, r: 0 });
    expect(clock()).toBe(start + 240);
    expect(meetings()).toHaveLength(1);
  });

  it('waits in the hex for a mover that arrives while the party is still crossing it', () => {
    const p = party(0, 0);
    const t = mover('Caravan 1', 4, 0, { q: 0, r: 0 });
    const start = clock();
    dm({ kind: 'token.move', tokenId: p.tokenId, q: 4, r: 0, teleport: false } as never);
    // The party is in (1,0) from 120 to 240; the caravan gets there at 180.
    expect(runtime.findToken(p.tokenId)).toMatchObject({ q: 1, r: 0 });
    expect(runtime.findToken(t.id)).toMatchObject({ q: 1, r: 0 });
    expect(clock()).toBe(start + 180);
    expect(meetings()[0]!.data).toMatchObject({ q: 1, r: 0, at: start + 180 });
  });

  it('is not stopped by a mover that reaches a hex after the party has left it', () => {
    const p = party(2, 0);
    // On foot like the party, two hexes behind: it never catches up.
    mover('Straggler', 0, 0, { q: 5, r: 0 }, { travelMode: 'foot' });
    const start = clock();
    dm({ kind: 'token.move', tokenId: p.tokenId, q: 5, r: 0, teleport: false } as never);
    expect(runtime.findToken(p.tokenId)).toMatchObject({ q: 5, r: 0 });
    expect(clock()).toBe(start + 360);
    expect(meetings()).toHaveLength(0);
  });

  it('undo puts the party, the mover and the clock back and drops the line', () => {
    const p = party(0, 0);
    const t = mover('Caravan 1', 6, 0, { q: 0, r: 0 });
    const start = clock();
    dm({ kind: 'token.move', tokenId: p.tokenId, q: 6, r: 0, teleport: false } as never);
    expect(meetings()).toHaveLength(1);
    dm({ kind: 'undo' } as never);
    expect(runtime.findToken(p.tokenId)).toMatchObject({ q: 0, r: 0 });
    expect(runtime.findToken(t.id)).toMatchObject({ q: 6, r: 0, lastMet: null });
    expect(runtime.findToken(t.id)!.route).toHaveLength(6);
    expect(clock()).toBe(start);
    expect(meetings()).toHaveLength(0);
  });

  it('is not stopped again by the same mover inside a day, and is after it', () => {
    const p = party(0, 0);
    const t = mover('Camp', 1, 0, null);
    dm({ kind: 'token.move', tokenId: p.tokenId, q: 1, r: 0, teleport: false } as never);
    expect(meetings()).toHaveLength(1);
    // The DM moves the camp up the road; the party walks into it again.
    dm({ kind: 'token.update', tokenId: t.id, patch: {} } as never);
    runtime.updateToken(mapId, t.id, { q: 3, r: 0 });
    dm({ kind: 'token.move', tokenId: p.tokenId, q: 4, r: 0, teleport: false } as never);
    expect(runtime.findToken(p.tokenId)).toMatchObject({ q: 4, r: 0 });
    expect(meetings()).toHaveLength(1);
    dm({ kind: 'time.advance', minutes: MEETING_COOLDOWN_MINUTES } as never);
    runtime.updateToken(mapId, t.id, { q: 6, r: 0 });
    dm({ kind: 'token.move', tokenId: p.tokenId, q: 8, r: 0, teleport: false } as never);
    expect(runtime.findToken(p.tokenId)).toMatchObject({ q: 6, r: 0 });
    expect(meetings()).toHaveLength(2);
  });
});

describe('who counts as meeting', () => {
  it('a mover that set out with the party and keeps pace with it never stops it', () => {
    const p = party(0, 0);
    mover('Escort', 0, 0, { q: 3, r: 0 }, { travelMode: 'foot' });
    dm({ kind: 'token.move', tokenId: p.tokenId, q: 3, r: 0, teleport: false } as never);
    expect(runtime.findToken(p.tokenId)).toMatchObject({ q: 3, r: 0 });
    expect(meetings()).toHaveLength(0);
  });

  it('a random encounter on entering the hex comes first: the clock does not run on to the mover', () => {
    const p = party(0, 0);
    const t = mover('Caravan 1', 4, 0, { q: 0, r: 0 });
    dm({
      kind: 'encounterTable.upsert',
      table: { id: null, name: 'Anywhere', terrains: [], die: '1d6', entries: [{ min: 1, max: 6, text: 'Wolves', quantity: '' }] },
    } as never);
    // Every hex is a check and every check triggers.
    dm({ kind: 'map.update', mapId, patch: { encounterCheck: { autoEvery: 1, threshold: 1 } } } as never);
    const start = clock();
    dm({ kind: 'token.move', tokenId: p.tokenId, q: 4, r: 0, teleport: false } as never);
    // The wolves are at 120, on arrival in (1,0); the caravan would be there at 180.
    expect(runtime.findToken(p.tokenId)).toMatchObject({ q: 1, r: 0 });
    expect(clock()).toBe(start + 120);
    expect(runtime.findToken(t.id)).toMatchObject({ q: 2, r: 0 });
    expect(meetings()).toHaveLength(0);
  });

  it('party members in different hexes each walk their own line, and only those in the hex roll', () => {
    const a = party(0, 0);
    dm({
      kind: 'character.create',
      character: { name: 'Rearguard', color: '#0000aa', glyph: '', speed: 30, skills: { stealth: 4 }, extra: { bio: '', appearance: '', goals: '', inventory: '', notes: '' } },
    } as never);
    const rearId = [...runtime.characters.values()].find((c) => c.name === 'Rearguard')!.id;
    dm({ kind: 'token.create', mapId, q: 0, r: 1, tokenKind: 'pc', characterId: rearId, label: 'Rearguard', color: '#0000aa', glyph: '', playerVisible: true } as never);
    const rear = tokens().find((t) => t.label === 'Rearguard')!;
    runtime.updateToken(mapId, a.tokenId, { partyId: 'p1' });
    runtime.updateToken(mapId, rear.id, { partyId: 'p1' });
    // On the rearguard's line, not the scout's.
    mover('Camp', 3, 1, null);
    dm({ kind: 'token.move', tokenId: a.tokenId, q: 6, r: 0, teleport: false } as never);
    expect(runtime.findToken(a.tokenId)).toMatchObject({ q: 3, r: 0 });
    expect(runtime.findToken(rear.id)).toMatchObject({ q: 3, r: 1 });
    expect(meetings()).toHaveLength(1);
    const data = meetings()[0]!.data as { q: number; r: number; rolls: { partyStealth: { name: string }[] } };
    expect(data).toMatchObject({ q: 3, r: 1 });
    expect(data.rolls.partyStealth.map((x) => x.name)).toEqual(['Rearguard']);
  });
});

describe('the dry run before a party move', () => {
  it('leaves the movers exactly as a plain tick would', () => {
    const run = (meetsParty: boolean) => {
      dm({ kind: 'campaign.update', settings: { retinues: [group({ meetsParty, onArrival: 'deliver' })] } } as never);
      const p = party(0, 5);
      const far = mover('Far', 0, 0, { q: 9, r: 0 });
      // Slower than a hex in two hours: over a two-hour move it banks minutes and never steps.
      const slow = mover('Slow', 0, 2, { q: 9, r: 2 }, { travelMode: 'foot', pace: 'careful' });
      const done = mover('Done', 0, 1, { q: 1, r: 1 }, { cargo: { label: 'Silver', value: 100 } });
      dm({ kind: 'token.move', tokenId: p.tokenId, q: 0, r: 6, teleport: false } as never);
      const pick = (id: string) => {
        const t = runtime.findToken(id);
        return t ? { q: t.q, r: t.r, credit: t.travelCredit, route: t.route.length } : null;
      };
      return {
        far: pick(far.id),
        slow: pick(slow.id),
        done: pick(done.id),
        tally: runtime.campaign.settings.retinues[0]!.tally,
        clock: clock(),
      };
    };
    const withCheck = run(true);
    expect(withCheck.done).toBeNull();
    expect(withCheck.tally).toMatchObject({ delivered: 100, deliveredCount: 1 });
    expect(withCheck.slow!.credit).toBeGreaterThan(0);
    // The same move in a fresh campaign with the check off.
    store = new Store(createTestDb());
    const created = store.createCampaign('Plain', 'The DM');
    runtime = created.runtime;
    dmSeat = created.dmSeat;
    mapId = runtime.campaign.activeMapId!;
    dm({ kind: 'map.update', mapId, patch: { fogMode: 'manual', sightRadius: 0, milesPerHex: 6, routeExplored: false } } as never);
    dm({ kind: 'campaign.update', settings: { npcTravelHoursPerDay: 24 } } as never);
    const plain = run(false);
    expect(withCheck).toEqual(plain);
  });
});

describe('surprise', () => {
  const always = (face: number) => () => (face - 0.5) / 20;
  it('a Stealth roll that reaches the other side’s passive Perception surprises it', () => {
    const p = party();
    // The scout: passive Perception 13, Stealth +1.
    const high = rollSurprise(runtime, [p.charId], { stealth: 0, passivePerception: 10 }, always(20));
    expect(high).toMatchObject({ surprise: 'both', partyPassive: 13, partyStealthTotal: 21 });
    const low = rollSurprise(runtime, [p.charId], { stealth: 0, passivePerception: 10 }, always(1));
    expect(low).toMatchObject({ surprise: 'neither', partyStealthTotal: 2 });
    // 13 exactly reaches passive 13.
    expect(rollSurprise(runtime, [p.charId], { stealth: 3, passivePerception: 40 }, always(10)).surprise).toBe('party');
    expect(rollSurprise(runtime, [p.charId], { stealth: 2, passivePerception: 11 }, always(10)).surprise).toBe('mover');
  });

  it('a party with no character sheets rolls flat against passive 10', () => {
    const r = rollSurprise(runtime, [], { stealth: 0, passivePerception: 10 }, always(9));
    expect(r).toMatchObject({ surprise: 'neither', partyPassive: 10, partyStealthTotal: 9 });
  });
});

describe('step times', () => {
  it('land inside the travel window, not spread across the whole advance', () => {
    const settings = { npcTravelHoursPerDay: 8, sunriseHour: 6 };
    // From midnight: the window opens at 06:00, so 60 window-minutes are up at 07:00.
    expect(clockAfterWindow(0, 24 * 60, 60, settings)).toBe(7 * 60);
    expect(clockAfterWindow(0, 24 * 60, 0, settings)).toBe(0);
    // More than the advance holds: capped at its end.
    expect(clockAfterWindow(0, 6 * 60, 60, settings)).toBe(6 * 60);
  });
});
