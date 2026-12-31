import type { HexCoord, MeetingRecord, Retinue, Rng, Surprise } from '@hexcrawl/shared';
import { MEETING_COOLDOWN_MINUTES, hexKey, passiveScore, rollCheck } from '@hexcrawl/shared';
import type { CampaignRuntime } from '../state/runtime.js';
import type { TravellerMove } from './travellers.js';

/**
 * The party crossing paths with a mover (#199).
 *
 * Both sides are laid out as spans: "in this hex from this clock minute to
 * that one". A meeting is two spans on the same hex that overlap. There is no
 * chance roll for the meeting itself: if both were in the hex at the same
 * moment, they met. The dice only decide who is surprised.
 *
 * Only groups with `meetsParty` on are looked at, so a town full of NPC
 * tokens does not report a meeting every time the clock moves.
 */

/** One side standing in one hex from `start` to `end` (both inclusive). */
export interface Span {
  mapId: string;
  q: number;
  r: number;
  start: number;
  end: number;
}

/** A party (or part of one) over a tick: who is in it and where they were. */
export interface PartyTrack {
  characterIds: string[];
  spans: Span[];
}

export interface Meeting {
  tokenId: string;
  label: string;
  group: Retinue;
  mapId: string;
  q: number;
  r: number;
  /** The clock minute both were first in the hex. */
  at: number;
  /** Which party track met it, and which of that track's spans. */
  track: number;
  span: number;
}

/** Groups whose members report a meeting with the party, by id. */
export function meetingGroups(runtime: CampaignRuntime): Map<string, Retinue> {
  return new Map(runtime.campaign.settings.retinues.filter((g) => g.meetsParty).map((g) => [g.id, g]));
}

/**
 * A walking party as spans: it stands on `from` until the first arrival, on
 * each step until the next, and on the last one until `end`.
 */
export function walkingTrack(
  mapId: string,
  from: HexCoord,
  steps: HexCoord[],
  arrivals: number[],
  start: number,
  end: number,
  characterIds: string[],
): PartyTrack {
  const hexes = [from, ...steps];
  const times = [start, ...arrivals.slice(0, steps.length)];
  return {
    characterIds,
    spans: hexes.map((h, i) => ({
      mapId,
      q: h.q,
      r: h.r,
      start: Math.min(times[i]!, end),
      end: i + 1 < hexes.length ? Math.min(times[i + 1]!, end) : end,
    })),
  };
}

/** Every PC token that stays put for the tick, one track per hex they share. */
export function standingTracks(
  runtime: CampaignRuntime,
  start: number,
  end: number,
  exclude: ReadonlySet<string> = new Set(),
): PartyTrack[] {
  const byHex = new Map<string, PartyTrack>();
  for (const [mapId, rt] of runtime.mapStates) {
    for (const t of rt.tokens.values()) {
      if (t.kind !== 'pc' || exclude.has(t.id)) continue;
      const key = `${mapId}:${hexKey(t.q, t.r)}`;
      const track = byHex.get(key) ?? { characterIds: [], spans: [{ mapId, q: t.q, r: t.r, start, end }] };
      if (t.characterId) track.characterIds.push(t.characterId);
      byHex.set(key, track);
    }
  }
  return [...byHex.values()];
}

interface MoverTrack {
  tokenId: string;
  label: string;
  group: Retinue;
  lastMet: MeetingRecord | null;
  spans: Span[];
}

/**
 * Where every member of a meeting group was over the tick. A mover that
 * walked comes from its move record (it may have delivered and left the map
 * since); one that stood still is read off the map.
 */
function moverTracks(
  runtime: CampaignRuntime,
  moves: TravellerMove[],
  start: number,
  end: number,
): MoverTrack[] {
  const groups = meetingGroups(runtime);
  const out: MoverTrack[] = [];
  if (!groups.size) return out;
  const walked = new Set<string>();
  for (const m of moves) {
    walked.add(m.tokenId);
    const group = m.retinueId ? groups.get(m.retinueId) : undefined;
    if (!group) continue;
    const spans: Span[] = [
      { mapId: m.mapId, q: m.from.q, r: m.from.r, start, end: m.steps[0]?.at ?? end },
    ];
    m.steps.forEach((s, i) => {
      const last = i === m.steps.length - 1;
      // A mover that crossed a border or delivered is on this hex only for
      // the moment it arrives.
      const gone = last && (m.crossed || m.delivered);
      spans.push({ mapId: m.mapId, q: s.q, r: s.r, start: s.at, end: last ? (gone ? s.at : end) : m.steps[i + 1]!.at });
    });
    const lastAt = m.steps[m.steps.length - 1]?.at ?? end;
    // Across the border it stands there for the rest of the tick, unless it
    // delivered on arrival and left the map.
    if (m.crossed) {
      spans.push({ mapId: m.crossed.mapId, q: m.crossed.q, r: m.crossed.r, start: lastAt, end: m.delivered ? lastAt : end });
    }
    out.push({ tokenId: m.tokenId, label: m.label, group, lastMet: m.lastMetBefore, spans });
  }
  for (const [mapId, rt] of runtime.mapStates) {
    for (const t of rt.tokens.values()) {
      if (t.kind !== 'npc' || walked.has(t.id) || !t.retinueId) continue;
      const group = groups.get(t.retinueId);
      if (!group) continue;
      out.push({
        tokenId: t.id,
        label: t.label || 'traveller',
        group,
        lastMet: t.lastMet,
        spans: [{ mapId, q: t.q, r: t.r, start, end }],
      });
    }
  }
  return out;
}

/**
 * The meetings of one tick, earliest first: at most one per mover. Two that
 * already shared a hex when the tick began are not meeting for that whole
 * tick: they are travelling together. A mover that met the party within the last day is left alone, so
 * a party walking the same road as a caravan is not stopped at every hex.
 */
export function findMeetings(
  runtime: CampaignRuntime,
  tracks: PartyTrack[],
  moves: TravellerMove[],
  start: number,
  end: number,
): Meeting[] {
  const out: Meeting[] = [];
  for (const mover of moverTracks(runtime, moves, start, end)) {
    let best: Meeting | null = null;
    tracks.forEach((track, ti) => {
      // Together when the tick began: travelling in company, not meeting.
      // That holds for the whole tick, not just the hex they started in.
      const p0 = track.spans[0];
      const s0 = mover.spans[0];
      if (p0 && s0 && p0.mapId === s0.mapId && p0.q === s0.q && p0.r === s0.r) return;
      track.spans.forEach((p, si) => {
        for (const s of mover.spans) {
          if (s.mapId !== p.mapId || s.q !== p.q || s.r !== p.r) continue;
          const at = Math.max(s.start, p.start);
          if (at > Math.min(s.end, p.end)) continue;
          if (at <= start) continue;
          if (mover.lastMet && at - mover.lastMet.at < MEETING_COOLDOWN_MINUTES) continue;
          if (!best || at < best.at) {
            best = {
              tokenId: mover.tokenId,
              label: mover.label,
              group: mover.group,
              mapId: p.mapId,
              q: p.q,
              r: p.r,
              at,
              track: ti,
              span: si,
            };
          }
        }
      });
    });
    if (best) out.push(best);
  }
  return out.sort((a, b) => a.at - b.at);
}

export interface SurpriseRoll {
  surprise: Surprise;
  /** The mover's Stealth roll, against the party's best passive Perception. */
  moverStealth: { roll: number; modifier: number; total: number };
  partyPassive: number;
  /** Each character's Stealth roll; the lowest is the party's. */
  partyStealth: { characterId: string | null; name: string; roll: number; modifier: number; total: number }[];
  partyStealthTotal: number;
  moverPassive: number;
}

/**
 * Who is caught off guard. Each side's Stealth is rolled against the other
 * side's passive Perception, and a roll that reaches the passive score goes
 * unnoticed. The party is as quiet as its loudest member and as watchful as
 * its sharpest.
 */
export function rollSurprise(
  runtime: CampaignRuntime,
  characterIds: string[],
  group: Pick<Retinue, 'stealth' | 'passivePerception'>,
  rng: Rng,
): SurpriseRoll {
  const characters = characterIds
    .map((id) => runtime.characters.get(id))
    .filter((c): c is NonNullable<typeof c> => !!c);
  const partyPassive = characters.length
    ? Math.max(...characters.map((c) => passiveScore(c.skills, 'perception')))
    : 10;
  const ms = rollCheck({ modifier: group.stealth }, rng);
  const moverStealth = { roll: ms.roll, modifier: ms.modifier, total: ms.total };
  const sneakers = characters.length
    ? characters.map((c) => ({ characterId: c.id as string | null, name: c.name, modifier: c.skills.stealth ?? 0 }))
    : [{ characterId: null, name: 'The party', modifier: 0 }];
  const partyStealth = sneakers.map((s) => {
    const r = rollCheck({ modifier: s.modifier }, rng);
    return { characterId: s.characterId, name: s.name, roll: r.roll, modifier: r.modifier, total: r.total };
  });
  const partyStealthTotal = Math.min(...partyStealth.map((r) => r.total));
  const partySurprised = moverStealth.total >= partyPassive;
  const moverSurprised = partyStealthTotal >= group.passivePerception;
  const surprise: Surprise =
    partySurprised && moverSurprised ? 'both' : partySurprised ? 'party' : moverSurprised ? 'mover' : 'neither';
  return {
    surprise,
    moverStealth,
    partyPassive,
    partyStealth,
    partyStealthTotal,
    moverPassive: group.passivePerception,
  };
}
