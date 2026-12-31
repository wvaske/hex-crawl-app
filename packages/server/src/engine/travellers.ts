import type {
  Cargo,
  Character,
  GroupTally,
  Content,
  HexCoord,
  JournalEntry,
  MeetingRecord,
  MapInfo,
  Retinue,
  Token,
  Trail,
  TrailDiscovery,
  TravelPace,
} from '@hexcrawl/shared';
import { nanoid } from 'nanoid';
import {
  CORE_SKILLS,
  EMPTY_TALLY,
  MINUTES_PER_DAY,
  clueInRange,
  compassDirection,
  convertHex,
  crossingAt,
  distanceToContent,
  gateOpensPassively,
  hexKey,
  nearestContentCell,
  journeyMph,
  minutesPerHex,
  planJourney,
  remainingWaypoints,
  resolveTravelMode,
  roadIndex,
  stepCost,
  travelWindowMinutes,
  type TravelMode,
} from '@hexcrawl/shared';
import type { Rng } from '@hexcrawl/shared';
import type { CampaignRuntime } from '../state/runtime.js';
import { rollEncounter, type EncounterResult } from './encounters.js';

/**
 * NPC travellers (retinue markers): tokens with a planned `route` advance
 * along it as the campaign clock runs. The party's own moves are the usual
 * tick — every time the players travel, the clock moves and so do the NPCs —
 * but any clock advance counts, so a "camp till dawn" moves a courier too.
 *
 * Distance is banked in clock minutes: `travelCredit` accumulates the minutes
 * inside the daily travel window (`travelWindowMinutes`), and each hex of the
 * route is bought at `minutesPerHex(map.milesPerHex, speed)` times the edge
 * step cost. Speed is the token's own `mph`, else the retinue's, else on foot.
 */

export interface TravellerMove {
  tokenId: string;
  mapId: string;
  label: string;
  from: HexCoord;
  to: HexCoord;
  /** Route and credit as they stood before the advance — what undo restores. */
  routeBefore: HexCoord[];
  creditBefore: number;
  encounterMilesBefore: number;
  /** The route is finished: the token stands at its destination. */
  arrived: boolean;
  /** A looping route reached its end and was planned again through its waypoints. */
  looped: boolean;
  /** Encounter rolls made along the way (every `encounterEveryMiles`). */
  encounters: { q: number; r: number; result: EncounterResult }[];
  /** Its tracks trail before this tick (null: none existed — undo deletes it). */
  trailBefore: Trail | null;
  /** Whether tracks were laid this tick (so undo knows to touch the trail). */
  laidTracks: boolean;
  /** The attached presence content before it followed the mover. */
  contentBefore: Content | null;
  /** The journal before this tick (observation appends to it). */
  journalBefore: JournalEntry[];
  /** The tracks trail this tick wrote to (one per map the mover has walked). */
  trailId: string;
  /** Waypoints before the tick: a border crossing rewrites them in the new map's hexes. */
  waypointsBefore: HexCoord[];
  /**
   * The mover walked off this map's outline onto a neighbouring map and now
   * stands there, with the rest of its journey planned on that map.
   */
  crossed: { mapId: string; q: number; r: number } | null;
  /**
   * The mover finished its route in a group that delivers on arrival (#200):
   * it was taken off the map and its cargo added to the group's tally.
   */
  delivered: { groupId: string; groupName: string; cargo: Cargo | null; tally: GroupTally; removed: RemovedMover } | null;
  /** The group it belonged to when it walked (a delivered mover is gone by the time anyone asks). */
  retinueId: string | null;
  /** Every hex entered this tick, in order, with the clock minute it was entered (#199). */
  steps: { q: number; r: number; at: number }[];
  /** Its last meeting with the party before this tick (#199). */
  lastMetBefore: MeetingRecord | null;
}

/** A mover taken off the map (delivered or intercepted), with what undo needs to put it back. */
export interface RemovedMover {
  token: Token;
  /** Its presence content as it was: removal switches the content off. */
  content: Content | null;
}

/**
 * Take a mover off the map (#200). Its tracks stay and fade as usual; its
 * presence content is switched off rather than deleted, so the discoveries
 * players already made of it survive an undo.
 */
export function removeMover(runtime: CampaignRuntime, token: Token): RemovedMover {
  const rt = runtime.requireMap(token.mapId);
  const content = token.contentId ? structuredClone(rt.contents.get(token.contentId) ?? null) : null;
  if (content?.enabled) runtime.upsertContent({ ...content, enabled: false });
  runtime.deleteToken(token.mapId, token.id);
  return { token, content };
}

/** Put a removed mover back where it stood. */
export function restoreMover(runtime: CampaignRuntime, removed: RemovedMover): void {
  if (!runtime.mapStates.has(removed.token.mapId)) return;
  if (!runtime.findToken(removed.token.id)) runtime.createToken(removed.token);
  const c = removed.content;
  if (c && runtime.mapStates.get(c.mapId)?.contents.has(c.id)) runtime.upsertContent(c);
}

/**
 * Add (or, with a negative `sign`, take back) one member's cargo on a group's
 * tally. Arithmetic rather than a saved snapshot, so several deliveries in
 * one tick undo cleanly in any order.
 */
export function creditTally(
  runtime: CampaignRuntime,
  groupId: string,
  kind: 'delivered' | 'lost',
  cargo: Cargo | null,
  sign: 1 | -1 = 1,
): GroupTally | null {
  let result: GroupTally | null = null;
  const value = (cargo?.value ?? 0) * sign;
  const retinues = runtime.campaign.settings.retinues.map((g) => {
    if (g.id !== groupId) return g;
    const t = { ...EMPTY_TALLY, ...g.tally };
    result =
      kind === 'delivered'
        ? { ...t, delivered: Math.max(0, t.delivered + value), deliveredCount: Math.max(0, t.deliveredCount + sign) }
        : { ...t, lost: Math.max(0, t.lost + value), lostCount: Math.max(0, t.lostCount + sign) };
    return { ...g, tally: result };
  });
  if (result) runtime.updateCampaign({ settings: { retinues } });
  return result;
}

/** A stand-in character whose every passive score is the mover's observation. */
function observer(observation: number): Character {
  return {
    id: 'observer',
    name: 'observer',
    color: '#000000',
    glyph: '',
    speed: 30,
    skills: Object.fromEntries(CORE_SKILLS.map((sk) => [sk, observation - 10])),
    proficiencies: [],
    ddbId: null,
    extra: { bio: '', appearance: '', goals: '', inventory: '', notes: '' },
  };
}

/**
 * What a mover standing on `pos` would notice: every enabled content clue
 * its observation score opens from there, less what its journal already
 * holds. Mirrors `evaluateKnowledge` for a character, without recording a
 * discovery — the party learns it only when the report is delivered.
 */
export function observeFrom(
  runtime: CampaignRuntime,
  mapId: string,
  token: Token,
  pos: HexCoord,
  at: number,
  known: Set<string>,
): JournalEntry[] {
  const rt = runtime.mapStates.get(mapId);
  const map = runtime.maps.get(mapId);
  if (!rt || !map) return [];
  const who = observer(token.observation);
  const out: JournalEntry[] = [];
  for (const content of rt.contents.values()) {
    if (!content.enabled || content.id === token.contentId) continue;
    const distance = distanceToContent(content, pos);
    for (const clue of content.clues) {
      if (known.has(clue.id)) continue;
      if (!gateOpensPassively(clue.gate, who, distance, clueInRange(clue, content, pos)).opens) continue;
      known.add(clue.id);
      out.push({
        at,
        q: pos.q,
        r: pos.r,
        kind: 'clue',
        clueId: clue.id,
        contentId: content.id,
        contentTitle: content.title,
        text: clue.text,
        direction: clue.indicatesDirection
          ? compassDirection(pos, nearestContentCell(content, pos), map.orientation)
          : null,
        distance: clue.indicatesDistance ? distance : null,
        locates: distance === 0 && clue.revealsLocation,
      });
    }
  }
  return out;
}

/** A tracks trail before expired cells were pruned, with the finds on it. */
export interface TrackPrune {
  trail: Trail;
  discoveries: TrailDiscovery[];
}

/** Everything one clock advance did to movers, for one undo entry. */
export interface TravellerTick {
  moves: TravellerMove[];
  prunes: TrackPrune[];
  /** Movers whose `lastMet` this tick rewrote (#199), with what it was before. */
  meetings?: { tokenId: string; lastMetBefore: MeetingRecord | null }[];
}

/**
 * The clock minute by which `need` minutes of travel window have passed since
 * `from`. Movers only walk inside the daily window, so this is not a straight
 * proportion of the span: a step bought with the first minutes after sunrise
 * lands at sunrise, however long the night before it was.
 */
export function clockAfterWindow(
  from: number,
  to: number,
  need: number,
  settings: Parameters<typeof travelWindowMinutes>[2],
): number {
  if (need <= 0) return from;
  let lo = Math.floor(from);
  let hi = Math.ceil(to);
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (travelWindowMinutes(from, mid, settings) >= need) hi = mid;
    else lo = mid + 1;
  }
  return Math.min(to, Math.max(from, lo));
}

/** The id of the first tracks trail a mover lays (later maps get their own). */
export function tracksTrailId(tokenId: string): string {
  return `tracks:${tokenId}`;
}

/**
 * A mover's tracks trail on one map, and the id a new one should take. Trail
 * ids are campaign-wide, so a mover that has crossed a border lays a second
 * trail on the new map rather than dragging the first one along.
 */
function tracksOn(
  runtime: CampaignRuntime,
  mapId: string,
  tokenId: string,
): { existing: Trail | null; id: string } {
  const rt = runtime.mapStates.get(mapId);
  const base = tracksTrailId(tokenId);
  const existing =
    rt?.trails.get(base) ??
    [...(rt?.trails.values() ?? [])].find((t) => t.kind === 'tracks' && t.moverId === tokenId) ??
    null;
  if (existing) return { existing, id: existing.id };
  return { existing: null, id: runtime.findTrail(base) ? `${base}:${mapId}` : base };
}

export function retinueOf(runtime: CampaignRuntime, token: Token): Retinue | null {
  if (!token.retinueId) return null;
  return runtime.campaign.settings.retinues.find((r) => r.id === token.retinueId) ?? null;
}

/** The mode and pace an NPC travels at: its own, else its retinue's, else on foot at normal. */
export function travellerMode(
  runtime: CampaignRuntime,
  token: Token,
): { mode: TravelMode; pace: TravelPace } {
  const retinue = retinueOf(runtime, token);
  const custom = runtime.campaign.settings.customTravelModes;
  const modeId = token.travelMode ?? retinue?.travelMode ?? 'foot';
  return {
    mode: resolveTravelMode(modeId, custom),
    pace: token.pace ?? retinue?.pace ?? 'normal',
  };
}

/** Travel speed in miles per hour for an NPC token. */
export function travellerSpeed(runtime: CampaignRuntime, token: Token): number {
  const { mode, pace } = travellerMode(runtime, token);
  return journeyMph(mode, pace);
}

/** How a DM pays for routing an NPC over an impassable edge: same as a party. */
const WALKED = { impassableAs: 3 };

/**
 * Advance every routed token for a clock move from `fromMinutes` to
 * `toMinutes`. Mutates the runtime (write-through) and returns one record per
 * token that moved, for the caller's log line and undo entry. Tokens whose
 * route is empty are untouched; a token that reaches the end of its route has
 * its credit zeroed so idle time never banks toward a journey not yet planned.
 */
export function advanceTravellers(
  runtime: CampaignRuntime,
  fromMinutes: number,
  toMinutes: number,
  rng: Rng | null = null,
): TravellerMove[] {
  const settings = runtime.campaign.settings;
  const banked = travelWindowMinutes(fromMinutes, toMinutes, settings);
  const moves: TravellerMove[] = [];
  if (banked <= 0) return moves;
  // A mover that crosses onto a map later in this loop must not walk twice.
  const crossedThisTick = new Set<string>();
  for (const [mapId, rt] of runtime.mapStates) {
    const map = runtime.maps.get(mapId);
    if (!map) continue;
    for (const token of [...rt.tokens.values()]) {
      if (token.kind !== 'npc' || token.route.length === 0) continue;
      if (crossedThisTick.has(token.id)) continue;
      const perHex = minutesPerHex(map.milesPerHex, travellerSpeed(runtime, token));
      if (!(perHex > 0)) continue;
      const routeBefore = token.route.map((h) => ({ q: h.q, r: h.r }));
      const creditBefore = token.travelCredit;
      const encounterMilesBefore = token.encounterMiles;
      const { existing: existingTrail, id: trailId } = tracksOn(runtime, mapId, token.id);
      const trailBefore = existingTrail ? structuredClone(existingTrail) : null;
      const contentBefore = token.contentId
        ? structuredClone(rt.contents.get(token.contentId) ?? null)
        : null;
      const laid: { q: number; r: number; at: number }[] = [];
      const journalBefore = token.journal;
      const journal = [...token.journal];
      const knownClues = new Set(journal.filter((j) => j.kind === 'clue').map((j) => j.clueId!));
      const seenHexes = new Set(journal.filter((j) => j.kind === 'hex').map((j) => hexKey(j.q, j.r)));
      // Clock minute a step lands on: the moment this tick's travel window
      // has paid for it. Credit carried in from before pays first, so a step
      // it covers lands at the start of the tick.
      const stamp = (left: number) => clockAfterWindow(fromMinutes, toMinutes, banked - left, settings);
      const steps: TravellerMove['steps'] = [];
      let credit = creditBefore + banked;
      let cur: HexCoord = { q: token.q, r: token.r };
      let remaining = [...routeBefore];
      let stepped = 0;
      let looped = false;
      let miles = token.encounterMiles;
      const encounters: TravellerMove['encounters'] = [];
      let crossed: TravellerMove['crossed'] = null;
      while (remaining.length) {
        const next = remaining[0]!;
        const cost = perHex * stepCost(rt.edges, cur, next, WALKED);
        // The hair of slack keeps a re-run that ends exactly on a step's
        // stamp (a party halted by a meeting, #199) from losing that step to
        // float rounding.
        if (credit + 1e-6 < cost) break;
        credit = Math.max(0, credit - cost);
        cur = next;
        remaining.shift();
        stepped++;
        const at = stamp(credit);
        steps.push({ q: cur.q, r: cur.r, at });
        if (token.layTracks) laid.push({ q: cur.q, r: cur.r, at });
        if (token.observe) {
          if (!seenHexes.has(hexKey(cur.q, cur.r))) {
            seenHexes.add(hexKey(cur.q, cur.r));
            journal.push({ at, mapId, q: cur.q, r: cur.r, kind: 'hex' });
          }
          journal.push(
            ...observeFrom(runtime, mapId, token, cur, at, knownClues).map((j) => ({ ...j, mapId })),
          );
        }
        // Wandering-encounter cadence by distance: roll on the terrain table
        // of the hex entered every N miles. The mover is not halted — the DM
        // reads the log and decides what, if anything, it meets.
        if (token.encounterEveryMiles && rng) {
          miles += map.milesPerHex;
          if (miles >= token.encounterEveryMiles) {
            miles = 0;
            encounters.push({
              q: cur.q,
              r: cur.r,
              result: rollEncounter(
                runtime,
                { mapId, q: cur.q, r: cur.r, tableId: null, skipCheck: false },
                rng,
              ),
            });
          }
        }
        // Off the edge of this map and onto a neighbour's ground (nested
        // maps): the walk stops here for this tick and carries on over there.
        crossed = crossingAt(runtime.maps, mapId, cur);
        if (crossed) break;
        // A patrol: at the end of its route it plans the same waypoints again
        // from where it stands and keeps walking on this very tick.
        if (remaining.length === 0 && token.loop && token.waypoints.length && !looped) {
          const again = planRoute(runtime, map, { ...token, q: cur.q, r: cur.r }, token.waypoints);
          if (again.length) {
            remaining = again;
            looped = true;
          }
        }
      }
      const arrived = remaining.length === 0 && !crossed;
      let endedAcross = false;
      if (stepped === 0 && !arrived) {
        // Nothing crossed yet: just bank the minutes toward the next hex.
        runtime.updateToken(mapId, token.id, { travelCredit: credit });
        continue;
      }
      runtime.updateToken(mapId, token.id, {
        q: cur.q,
        r: cur.r,
        route: remaining,
        travelCredit: arrived ? 0 : credit,
        encounterMiles: miles,
        journal: journal.slice(-5000),
      });
      // Tracks: the trail grows by the hexes walked this tick. A new trail
      // starts from where the mover stood, so the first sign already points
      // onward. The gate and fade follow the token's current settings.
      if (laid.length) {
        const cells = existingTrail
          ? [...existingTrail.cells, ...laid]
          : [{ q: token.q, r: token.r, at: fromMinutes }, ...laid];
        runtime.upsertTrail({
          id: trailId,
          mapId,
          name: `${token.label || 'A traveller'}'s tracks`,
          glyph: existingTrail?.glyph ?? '👣',
          dmNotes: existingTrail?.dmNotes ?? '',
          gate: token.tracksGate,
          cells,
          kind: 'tracks',
          fade: { dcPerDay: token.tracksDcPerDay, expireDays: token.tracksExpireDays },
          moverId: token.id,
          secret: false,
          // Notes the DM wrote on these tracks stay as the trail grows (#197).
          notes: existingTrail?.notes ?? [],
        });
      }
      // Presence: the attached content (and its footprint) rides along.
      if (contentBefore && stepped > 0) {
        const dq = cur.q - token.q;
        const dr = cur.r - token.r;
        runtime.upsertContent({
          ...contentBefore,
          q: cur.q,
          r: cur.r,
          area: contentBefore.area.map((h) => ({ q: h.q + dq, r: h.r + dr })),
        });
      }
      // Crossing: the token (and its presence) changes maps at the matching
      // hex, its waypoints are restated in that map's hexes, and what is
      // left of the journey is planned there. Banked minutes carry over.
      if (crossed) {
        const target = runtime.maps.get(crossed.mapId);
        const over = (h: HexCoord) => convertHex(runtime.maps, mapId, crossed!.mapId, h);
        const convert = (hs: HexCoord[]) => hs.map(over).filter((h): h is HexCoord => h !== null);
        const ahead = token.waypoints.filter((w) => remaining.some((h) => h.q === w.q && h.r === w.r));
        const goals = ahead.length ? ahead : remaining.slice(-1);
        const moved = runtime.moveTokenToMap(token.id, crossed.mapId, {
          q: crossed.q,
          r: crossed.r,
          waypoints: convert(token.waypoints),
          route: [],
        });
        const route = target ? planRoute(runtime, target, moved, convert(goals)) : [];
        runtime.updateToken(crossed.mapId, token.id, { route, travelCredit: route.length ? credit : 0 });
        // The journey ended on the very hex it crossed at: nothing was left
        // to walk, and a token with an empty route is never looked at again,
        // so this tick is its arrival. (An empty route with hexes still to go
        // is a goal that cannot be reached over there, not an arrival.)
        endedAcross = remaining.length === 0;
        if (token.contentId) {
          runtime.moveContentToMap(token.contentId, crossed.mapId, crossed.q, crossed.r);
        }
        crossedThisTick.add(token.id);
      }
      // Delivery (#200): a member of a group that delivers on arrival is done
      // when its route is. A patrol never arrives, and a mover that only
      // changed maps this tick is still on its way.
      let delivered: TravellerMove['delivered'] = null;
      const group = retinueOf(runtime, token);
      if ((arrived || endedAcross) && !looped && !token.loop && group?.onArrival === 'deliver') {
        const final = runtime.findToken(token.id);
        const tally = final ? creditTally(runtime, group.id, 'delivered', final.cargo) : null;
        if (final && tally) {
          delivered = {
            groupId: group.id,
            groupName: group.name,
            cargo: final.cargo,
            tally,
            removed: removeMover(runtime, final),
          };
        }
      }
      if (stepped > 0) {
        moves.push({
          tokenId: token.id,
          mapId,
          label: token.label || 'traveller',
          from: { q: token.q, r: token.r },
          to: cur,
          routeBefore,
          creditBefore,
          encounterMilesBefore,
          arrived,
          looped,
          encounters,
          trailBefore,
          laidTracks: laid.length > 0,
          contentBefore,
          journalBefore,
          trailId,
          waypointsBefore: token.waypoints,
          crossed,
          delivered,
          retinueId: token.retinueId,
          steps,
          lastMetBefore: token.lastMet,
        });
      }
    }
  }
  return moves;
}

/**
 * Drop tracks older than their trail's `expireDays`. Tracks are appended in
 * walking order, so the expired cells are a prefix; the finds on the trail
 * are re-indexed to match (and finds on dropped cells are gone with them).
 * Returns what was pruned, for undo.
 */
export function pruneTracks(runtime: CampaignRuntime, nowMinutes: number): TrackPrune[] {
  const prunes: TrackPrune[] = [];
  for (const [mapId, rt] of runtime.mapStates) {
    for (const trail of [...rt.trails.values()]) {
      if (!trail.fade || trail.kind !== 'tracks') continue;
      const horizon = nowMinutes - trail.fade.expireDays * MINUTES_PER_DAY;
      let drop = 0;
      while (drop < trail.cells.length) {
        const at = trail.cells[drop]!.at;
        if (at !== undefined && at < horizon) drop++;
        else break;
      }
      if (drop === 0) continue;
      const discoveries = [...runtime.trailDiscoveries.values()].filter((d) => d.trailId === trail.id);
      prunes.push({ trail: structuredClone(trail), discoveries: structuredClone(discoveries) });
      for (const d of discoveries) runtime.deleteTrailDiscovery(d.id);
      if (drop >= trail.cells.length) {
        runtime.deleteTrail(mapId, trail.id);
        continue;
      }
      runtime.upsertTrail({ ...trail, cells: trail.cells.slice(drop) });
      for (const d of discoveries) {
        if (d.cellIndex < drop) continue;
        runtime.addTrailDiscovery({ ...d, id: nanoid(12), cellIndex: d.cellIndex - drop });
      }
    }
  }
  return prunes;
}

/** Put travellers, their tracks and their presence back where an advance found them (undo). */
export function restoreTravellers(runtime: CampaignRuntime, tick: TravellerTick): void {
  for (const m of tick.moves) {
    // A delivered mover comes back first (and its cargo off the tally); the
    // rest of the undo then finds it like any other.
    if (m.delivered) {
      restoreMover(runtime, m.delivered.removed);
      creditTally(runtime, m.delivered.groupId, 'delivered', m.delivered.cargo, -1);
    }
    if (runtime.findToken(m.tokenId)) {
      // moveTokenToMap is a plain update when the mover never left the map.
      runtime.moveTokenToMap(m.tokenId, m.mapId, {
        q: m.from.q,
        r: m.from.r,
        route: m.routeBefore,
        waypoints: m.waypointsBefore,
        travelCredit: m.creditBefore,
        encounterMiles: m.encounterMilesBefore,
        journal: m.journalBefore,
      });
    }
    if (m.laidTracks) {
      if (m.trailBefore) runtime.upsertTrail(m.trailBefore);
      else if (runtime.findTrail(m.trailId)) runtime.deleteTrail(m.mapId, m.trailId);
    }
    if (m.contentBefore) {
      // Presence that crossed with its mover comes back first; the upsert
      // then restores its footprint.
      if (m.crossed) runtime.moveContentToMap(m.contentBefore.id, m.mapId, m.contentBefore.q, m.contentBefore.r);
      if (runtime.mapStates.get(m.mapId)?.contents.has(m.contentBefore.id)) {
        runtime.upsertContent(m.contentBefore);
      }
    }
  }
  for (const m of tick.meetings ?? []) {
    const token = runtime.findToken(m.tokenId);
    if (token) runtime.updateToken(token.mapId, token.id, { lastMet: m.lastMetBefore });
  }
  for (const p of tick.prunes) {
    runtime.upsertTrail(p.trail);
    for (const d of [...runtime.trailDiscoveries.values()]) {
      if (d.trailId === p.trail.id) runtime.deleteTrailDiscovery(d.id);
    }
    for (const d of p.discoveries) runtime.addTrailDiscovery(d);
  }
}

/**
 * Minutes of travel-window time still needed for a token to finish its route
 * (for the ETA shown to the DM). Null when the token has no route.
 */
export function routeMinutesLeft(
  runtime: CampaignRuntime,
  token: Token,
): number | null {
  if (token.route.length === 0) return null;
  const rt = runtime.mapStates.get(token.mapId);
  const map = runtime.maps.get(token.mapId);
  if (!rt || !map) return null;
  const perHex = minutesPerHex(map.milesPerHex, travellerSpeed(runtime, token));
  let cur: HexCoord = { q: token.q, r: token.r };
  let total = 0;
  for (const next of token.route) {
    total += perHex * stepCost(rt.edges, cur, next, WALKED);
    cur = next;
  }
  return Math.max(0, total - token.travelCredit);
}

/**
 * String waypoints into the hexes an NPC will walk: the cheapest legal route
 * for its travel mode, preferring roads and then known ground (see shared
 * `rules/journey.ts`). The token's current hex is not part of the result.
 */
export function planRoute(
  runtime: CampaignRuntime,
  map: MapInfo,
  token: Token,
  waypoints: HexCoord[],
): HexCoord[] {
  const rt = runtime.mapStates.get(map.id);
  if (!rt) return [];
  // Secret roads (#197) are roads only to a group that knows them.
  const roads = roadIndex(rt.trails.values(), { secret: Boolean(retinueOf(runtime, token)?.secretRoads) });
  const { mode } = travellerMode(runtime, token);
  return planJourney(
    {
      terrainAt: (h) => rt.hexes.get(hexKey(h.q, h.r)),
      fogAt: (h) => rt.fog.get(hexKey(h.q, h.r)),
      roadAt: (h) => roads.has(hexKey(h.q, h.r)),
      edges: rt.edges,
    },
    mode.medium,
    token,
    waypoints,
  );
}

/**
 * A group's standing journey as one member would walk it (#198): the
 * waypoints still ahead of the token, in its own map's grid, and the route
 * through them. Null when its group has no journey, or the journey's map is
 * gone or not connected to the one the token stands on.
 */
export function groupJourneyFor(
  runtime: CampaignRuntime,
  token: Token,
): { route: HexCoord[]; waypoints: HexCoord[]; loop: boolean } | null {
  const journey = retinueOf(runtime, token)?.journey;
  const map = runtime.maps.get(token.mapId);
  if (!journey || !map || !runtime.maps.has(journey.mapId)) return null;
  const restate = (h: HexCoord): HexCoord | null =>
    journey.mapId === token.mapId ? h : convertHex(runtime.maps, journey.mapId, token.mapId, h);
  const all: HexCoord[] = [];
  for (const w of journey.waypoints) {
    const hex = restate(w);
    if (!hex) return null;
    all.push(hex);
  }
  // A member standing at the start walks all of it; one dropped in part-way
  // along picks up the leg it stands on.
  const start = journey.start ? restate(journey.start) : null;
  const atStart = !!start && start.q === token.q && start.r === token.r;
  const ahead = atStart ? all : remainingWaypoints(token, all);
  // A patrol keeps the whole circuit as its waypoints (the loop re-plans
  // through them); a one-way member keeps only what is still ahead.
  let route = planRoute(runtime, map, token, ahead);
  // A patrol standing on its last waypoint has nothing ahead of it, and a
  // mover with an empty route is never looked at again: start the next lap.
  if (journey.loop && route.length === 0) route = planRoute(runtime, map, token, all);
  return { route, waypoints: journey.loop ? all : ahead, loop: journey.loop };
}

/** Put a token on its group's standing journey. False when there is none to follow. */
export function followGroupJourney(runtime: CampaignRuntime, token: Token): boolean {
  const plan = groupJourneyFor(runtime, token);
  if (!plan) return false;
  runtime.updateToken(token.mapId, token.id, {
    route: plan.route,
    waypoints: plan.waypoints,
    loop: plan.loop && plan.waypoints.length > 0,
    travelCredit: 0,
  });
  return true;
}
