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
