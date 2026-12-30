import { nanoid } from 'nanoid';
import type { Character, Gate, HexCoord, Trail } from '@hexcrawl/shared';
import {
  MINUTES_PER_DAY,
  compassDirection,
  gateOpensPassively,
  hexDistance,
  isPublicRoad,
  isSecretRoad,
} from '@hexcrawl/shared';
import type { CampaignRuntime } from '../state/runtime.js';

export interface TrailFind {
  trailId: string;
  characterId: string;
  characterName: string;
  q: number;
  r: number;
  forward: string | null;
  backward: string | null;
  /** A secret road rather than tracks (#197). */
  route: boolean;
  /** False when the cell was already known and only `notes` is new. */
  newCell: boolean;
  /** Texts of the notes the character made out here, new with this find. */
  notes: string[];
}

/** Compass bearings onward/back from a trail cell. */
export function trailBearings(
  trail: Trail,
  cellIndex: number,
  orientation: 'flat' | 'pointy',
): { forward: string | null; backward: string | null } {
  const cell = trail.cells[cellIndex]!;
  const next = trail.cells[cellIndex + 1];
  const prev = trail.cells[cellIndex - 1];
  return {
    forward: next ? compassDirection(cell, next, orientation) : null,
    backward: prev ? compassDirection(cell, prev, orientation) : null,
  };
}

/**
 * Tracks fade: a skill gate's DC climbs by `fade.dcPerDay` for every full
 * day since the cell was made. Hand-drawn trails (no fade) and obvious
 * tracks (auto gates) are unchanged.
 */
export function agedGate(trail: Trail, cell: Trail['cells'][number], nowMinutes: number): Gate {
  if (!trail.fade || cell.at === undefined || trail.gate.kind !== 'skill') return trail.gate;
  const days = Math.max(0, Math.floor((nowMinutes - cell.at) / MINUTES_PER_DAY));
  if (days === 0) return trail.gate;
  return { ...trail.gate, dc: Math.min(40, trail.gate.dc + days * trail.fade.dcPerDay) };
}

/**
 * Which of a trail's notes does this character not know yet? Notes are known
 * per trail (made out at one cell, known of all of it), so the set is the
 * union over the character's discoveries on the trail.
 */
function knownNotes(runtime: CampaignRuntime, trailId: string, characterId: string): Set<string> {
  const known = new Set<string>();
  for (const d of runtime.trailDiscoveries.values()) {
    if (d.trailId !== trailId || d.characterId !== characterId) continue;
    for (const id of d.notes ?? []) known.add(id);
  }
  return known;
}

/**
 * Record notes a character made out at a cell they have found. `opens` says
 * whether a note's gate opens for them there. Returns the new notes' texts.
 */
export function noteTrailCell(
  runtime: CampaignRuntime,
  trail: Trail,
  cellIndex: number,
  characterId: string,
  known: Set<string>,
  opens: (gate: Gate) => boolean,
): string[] {
  if (!trail.notes?.length) return [];
  const fresh = trail.notes.filter((n) => !known.has(n.id) && opens(n.gate));
  if (!fresh.length) return [];
  const disc = runtime.trailDiscoveryAt(trail.id, cellIndex, characterId);
  if (!disc) return [];
  runtime.setTrailDiscoveryNotes(disc.id, [...(disc.notes ?? []), ...fresh.map((n) => n.id)]);
  for (const n of fresh) known.add(n.id);
  return fresh.map((n) => n.text);
}

/**
 * Evaluate trail gates for characters on a map: any trail cell within the
 * gate's reach of a PC becomes known to that character (passive/auto gates
 * only — active gates open via hex searches). Returns the new finds.
 *
 * Public roads are terrain and are skipped; a secret road (#197) is found
 * like tracks. `walked` gives a character the hexes they just travelled
 * through, so a trail crossed in the middle of a long move is noticed where
 * it was crossed, not only where the party stopped.
 */
export function evaluateTrails(
  runtime: CampaignRuntime,
  mapId: string,
  characterIds: string[] | null = null,
  walked: Map<string, HexCoord[]> | null = null,
): TrailFind[] {
  const rt = runtime.mapStates.get(mapId);
  const map = runtime.maps.get(mapId);
  if (!rt || !map) return [];

  const positions = new Map<string, HexCoord[]>();
  for (const token of rt.tokens.values()) {
    if (token.kind === 'pc' && token.characterId) {
      const here = { q: token.q, r: token.r };
      positions.set(token.characterId, [...(walked?.get(token.characterId) ?? []), here]);
    }
  }

  const now = runtime.campaign.time.minutes;
  const finds: TrailFind[] = [];
  for (const [characterId, spots] of positions) {
    if (characterIds && !characterIds.includes(characterId)) continue;
    const character = runtime.characters.get(characterId);
    if (!character) continue;
    for (const trail of rt.trails.values()) {
      if (isPublicRoad(trail)) continue;
      const hasNotes = (trail.notes?.length ?? 0) > 0;
      const known = hasNotes ? knownNotes(runtime, trail.id, characterId) : new Set<string>();
      const allKnown = !hasNotes || trail.notes.every((n) => known.has(n.id));
      for (let i = 0; i < trail.cells.length; i++) {
        const had = runtime.hasTrailDiscovery(trail.id, i, characterId);
        if (had && allKnown) continue;
        const cell = trail.cells[i]!;
        let distance = Infinity;
        for (const p of spots) distance = Math.min(distance, hexDistance(p, cell));
        let newCell = false;
        if (!had) {
          if (!gateOpensPassively(agedGate(trail, cell, now), character, distance).opens) continue;
          newCell = runtime.addTrailDiscovery({
            id: nanoid(12),
            trailId: trail.id,
            cellIndex: i,
            characterId,
            at: Date.now(),
            notes: [],
          });
          if (!newCell) continue;
        }
        const notes = noteTrailCell(runtime, trail, i, characterId, known, (gate) =>
          passes(gate, character, distance),
        );
        if (!newCell && !notes.length) continue;
        finds.push({
          trailId: trail.id,
          characterId,
          characterName: character.name,
          q: cell.q,
          r: cell.r,
          ...trailBearings(trail, i, map.orientation),
          route: isSecretRoad(trail),
          newCell,
          notes,
        });
      }
    }
  }
  return finds;
}

function passes(gate: Gate, character: Character, distance: number): boolean {
  return gateOpensPassively(gate, character, distance).opens;
}
