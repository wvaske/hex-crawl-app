import type { Content, ContentPlayerView, MapInfo, MapPlacement } from '../domain.js';
import type { HexCoord } from '../hex/coords.js';
import { hexToPixel, pixelToHex, type HexLayout, type Point } from '../hex/layout.js';

/**
 * Nested maps. A child map records where it sits on its parent
 * (`MapInfo.placement`: child world pixels × `scale` + (`x`, `y`) = parent
 * world pixels) and which part of its rectangle is really the map
 * (`MapInfo.outline`, a polygon in its own world pixels; empty = all of it).
 * Maps form a tree, so a regional map can sit on an overview and carry a
 * local map itself.
 *
 * Content is never copied between maps: it lives on one map and every
 * ancestor *displays* it at the projected hex (`projectContents`). The
 * record a parent shows is the child's own, with its own map id and hex, so
 * an edit made from the overview is an edit of the one item.
 */

/** child world pixels → ancestor world pixels: `p * scale + (x, y)`. */
export interface MapTransform {
  scale: number;
  x: number;
  y: number;
}

export const IDENTITY_TRANSFORM: MapTransform = { scale: 1, x: 0, y: 0 };

export function applyTransform(t: MapTransform, p: Point): Point {
  return { x: p.x * t.scale + t.x, y: p.y * t.scale + t.y };
}

/** `outer ∘ inner`: apply `inner` first, then `outer`. */
export function composeTransforms(outer: MapTransform, inner: MapTransform): MapTransform {
  return {
    scale: outer.scale * inner.scale,
    x: inner.x * outer.scale + outer.x,
    y: inner.y * outer.scale + outer.y,
  };
}

export function mapLayout(map: Pick<MapInfo, 'orientation' | 'hexSize' | 'originX' | 'originY'>): HexLayout {
  return { orientation: map.orientation, size: map.hexSize, origin: { x: map.originX, y: map.originY } };
}

/**
 * The transform from `fromId`'s world to `toId`'s, when `toId` is `fromId`
 * itself or one of its ancestors; null otherwise. Cycles (which the server
 * refuses to store) terminate rather than loop.
 */
export function transformToAncestor(
  maps: ReadonlyMap<string, MapInfo>,
  fromId: string,
  toId: string,
): MapTransform | null {
  let t = IDENTITY_TRANSFORM;
  let at = fromId;
  const seen = new Set<string>();
  while (at !== toId) {
    if (seen.has(at)) return null;
    seen.add(at);
    const placement: MapPlacement | null = maps.get(at)?.placement ?? null;
    if (!placement || !maps.has(placement.parentId)) return null;
    t = composeTransforms(placement, t);
    at = placement.parentId;
  }
  return t;
}

/** Would placing `mapId` on `parentId` make a map its own ancestor? */
export function placementWouldCycle(
  maps: ReadonlyMap<string, MapInfo>,
  mapId: string,
  parentId: string,
): boolean {
  return parentId === mapId || transformToAncestor(maps, parentId, mapId) !== null;
}

/** Even-odd point-in-polygon. Fewer than three points is "no outline": everything is inside. */
export function pointInOutline(outline: readonly Point[], p: Point): boolean {
  if (outline.length < 3) return true;
  let inside = false;
  for (let i = 0, j = outline.length - 1; i < outline.length; j = i++) {
    const a = outline[i]!;
    const b = outline[j]!;
    if (a.y > p.y !== b.y > p.y && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) {
      inside = !inside;
    }
  }
  return inside;
}

/** Is this hex part of the map, or in the margin outside its outline? */
export function hexInsideOutline(map: MapInfo, hex: HexCoord): boolean {
  if (map.outline.length < 3) return true;
  return pointInOutline(map.outline, hexToPixel(mapLayout(map), hex));
}

/** A child map's content as its ancestor shows it. */
export interface Projected<C> {
  /** The hex on the VIEWED map. `content.q/r` and `content.mapId` stay the home map's. */
  q: number;
  r: number;
  /** The home map's name, for "from the Sword Coast map" labels. */
  mapName: string;
  content: C;
}

/**
 * Everything a map shows on behalf of the maps beneath it: each descendant's
 * always-labelled content that lies inside that descendant's outline, at the
 * hex it lands on here.
 */
export function projectContents<C extends Content | ContentPlayerView>(
  maps: ReadonlyMap<string, MapInfo>,
  viewedId: string,
  contentsOf: (mapId: string) => Iterable<C>,
): Projected<C>[] {
  const viewed = maps.get(viewedId);
  if (!viewed) return [];
  const layout = mapLayout(viewed);
  const out: Projected<C>[] = [];
  for (const map of maps.values()) {
    if (map.id === viewedId || !map.placement) continue;
    const t = transformToAncestor(maps, map.id, viewedId);
    if (!t) continue;
    const from = mapLayout(map);
    for (const content of contentsOf(map.id)) {
      if (!content.showLabel) continue;
      const home = hexToPixel(from, { q: content.q, r: content.r });
      if (!pointInOutline(map.outline, home)) continue;
      const hex = pixelToHex(layout, applyTransform(t, home));
      out.push({ q: hex.q, r: hex.r, mapName: map.name, content });
    }
  }
  return out;
}

/** A descendant map's outline in the viewed map's world pixels; empty when it has none drawn. */
export function projectedOutline(
  maps: ReadonlyMap<string, MapInfo>,
  childId: string,
  viewedId: string,
): Point[] {
  const child = maps.get(childId);
  const t = child ? transformToAncestor(maps, childId, viewedId) : null;
  if (!child || !t) return [];
  return child.outline.map((p) => applyTransform(t, p));
}

/**
 * A first guess at a child's scale on its parent, from the two maps' miles
 * per hex: both grids measure the same ground, so pixels-per-mile converts.
 */
export function suggestedPlacementScale(child: MapInfo, parent: MapInfo): number {
  if (child.milesPerHex <= 0 || parent.milesPerHex <= 0) return 1;
  return (parent.hexSize / parent.milesPerHex) / (child.hexSize / child.milesPerHex);
}

/**
 * Thin a freehand stroke to the points that carry its shape
 * (Ramer–Douglas–Peucker, iterative): a dragged outline arrives as thousands
 * of pointer samples and is stored as a few dozen vertices.
 */
export function simplifyPath(points: readonly Point[], tolerance: number): Point[] {
  if (points.length <= 2 || !(tolerance > 0)) return [...points];
  const keep = new Uint8Array(points.length);
  keep[0] = 1;
  keep[points.length - 1] = 1;
  const stack: [number, number][] = [[0, points.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop()!;
    const pa = points[a]!;
    const pb = points[b]!;
    const dx = pb.x - pa.x;
    const dy = pb.y - pa.y;
    const len = Math.hypot(dx, dy);
    let worst = -1;
    let far = 0;
    for (let i = a + 1; i < b; i++) {
      const p = points[i]!;
      const d =
        len === 0
          ? Math.hypot(p.x - pa.x, p.y - pa.y)
          : Math.abs(dy * (p.x - pa.x) - dx * (p.y - pa.y)) / len;
      if (d > far) {
        far = d;
        worst = i;
      }
    }
    if (worst >= 0 && far > tolerance) {
      keep[worst] = 1;
      stack.push([a, worst], [worst, b]);
    }
  }
  return points.filter((_, i) => keep[i] === 1);
}

/** `simplifyPath`, loosening the tolerance until the result fits in `max` points. */
export function simplifyPathTo(points: readonly Point[], tolerance: number, max: number): Point[] {
  let out = simplifyPath(points, tolerance);
  for (let t = tolerance * 2; out.length > max && t < 1e9; t *= 2) out = simplifyPath(points, t);
  return out.slice(0, max);
}

// ---------------------------------------------------------------------------
// Neighbouring maps: borders and crossings
// ---------------------------------------------------------------------------

/** The top of a map's tree and the transform up to it; null on a broken chain. */
function toRoot(
  maps: ReadonlyMap<string, MapInfo>,
  mapId: string,
): { rootId: string; t: MapTransform } | null {
  let t = IDENTITY_TRANSFORM;
  let at = mapId;
  const seen = new Set<string>();
  for (;;) {
    if (seen.has(at)) return null;
    seen.add(at);
    const map = maps.get(at);
    if (!map) return null;
    if (!map.placement || !maps.has(map.placement.parentId)) return { rootId: at, t };
    t = composeTransforms(map.placement, t);
    at = map.placement.parentId;
  }
}

function invertTransform(t: MapTransform): MapTransform {
  return { scale: 1 / t.scale, x: -t.x / t.scale, y: -t.y / t.scale };
}

/**
 * The transform between ANY two maps of one tree (siblings, cousins, parent
 * and child either way), through their shared root; null when they are not
 * connected by placements.
 */
export function transformBetween(
  maps: ReadonlyMap<string, MapInfo>,
  fromId: string,
  toId: string,
): MapTransform | null {
  if (fromId === toId) return maps.has(fromId) ? IDENTITY_TRANSFORM : null;
  const a = toRoot(maps, fromId);
  const b = toRoot(maps, toId);
  if (!a || !b || a.rootId !== b.rootId) return null;
  return composeTransforms(invertTransform(b.t), a.t);
}

/** The hex of `toId` that lies under a hex of `fromId`; null when the maps are not connected. */
export function convertHex(
  maps: ReadonlyMap<string, MapInfo>,
  fromId: string,
  toId: string,
  hex: HexCoord,
): HexCoord | null {
  const from = maps.get(fromId);
  const to = maps.get(toId);
  const t = from && to ? transformBetween(maps, fromId, toId) : null;
  if (!from || !to || !t) return null;
  return pixelToHex(mapLayout(to), applyTransform(t, hexToPixel(mapLayout(from), hex)));
}

/** Another map's outline in the viewed map's world pixels (any map of the same tree). */
export function outlineOn(
  maps: ReadonlyMap<string, MapInfo>,
  otherId: string,
  viewedId: string,
): Point[] {
  const other = maps.get(otherId);
  const t = other ? transformBetween(maps, otherId, viewedId) : null;
  if (!other || !t) return [];
  return other.outline.map((p) => applyTransform(t, p));
}

/** Is `ancestorId` above `mapId` in the tree? */
export function isAncestor(
  maps: ReadonlyMap<string, MapInfo>,
  ancestorId: string,
  mapId: string,
): boolean {
  return ancestorId !== mapId && transformToAncestor(maps, mapId, ancestorId) !== null;
}

/**
 * Where a hex in a map's margin really is. A hex inside the map's own
 * outline (or on a map with none) belongs to that map: null. A hex outside
 * it belongs to whichever connected map's outline covers that ground: the
 * most detailed one wins (fewest miles per hex), so walking off the edge of
 * the Sword Coast lands on the North map where they meet, and on the
 * overview only where no regional map covers the ground.
 */
export function crossingAt(
  maps: ReadonlyMap<string, MapInfo>,
  mapId: string,
  hex: HexCoord,
): { mapId: string; q: number; r: number } | null {
  const map = maps.get(mapId);
  if (!map || map.outline.length < 3) return null;
  const here = hexToPixel(mapLayout(map), hex);
  if (pointInOutline(map.outline, here)) return null;
  let best: { map: MapInfo; p: Point } | null = null;
  for (const other of maps.values()) {
    if (other.id === mapId || other.outline.length < 3) continue;
    const t = transformBetween(maps, mapId, other.id);
    if (!t) continue;
    const p = applyTransform(t, here);
    if (!pointInOutline(other.outline, p)) continue;
    if (!best || other.milesPerHex < best.map.milesPerHex) best = { map: other, p };
  }
  if (!best) return null;
  const to = pixelToHex(mapLayout(best.map), best.p);
  return { mapId: best.map.id, q: to.q, r: to.r };
}
