import { describe, expect, it } from 'vitest';
import { MapInfoSchema, type Content, type MapInfo } from '../domain.js';
import {
  hexInsideOutline,
  placementWouldCycle,
  pointInOutline,
  projectContents,
  simplifyPath,
  simplifyPathTo,
  suggestedPlacementScale,
  transformToAncestor,
} from './nesting.js';

function map(id: string, extra: Partial<MapInfo> = {}): MapInfo {
  return {
    ...MapInfoSchema.parse({
      id,
      name: id,
      orientation: 'flat',
      hexSize: 10,
      originX: 0,
      originY: 0,
      gridStyle: { lineColor: '#000', lineOpacity: 1, lineWidth: 1, terrainOpacity: 1 },
      encounterCheck: {},
    }),
    ...extra,
  };
}

function content(id: string, mapId: string, q: number, r: number, showLabel = true): Content {
  return { id, mapId, q, r, showLabel, title: id } as Content;
}

const index = (...maps: MapInfo[]) => new Map(maps.map((m) => [m.id, m]));

describe('nested maps', () => {
  it('composes placements up the tree', () => {
    const maps = index(
      map('world'),
      map('region', { placement: { parentId: 'world', x: 100, y: 50, scale: 0.5 } }),
      map('local', { placement: { parentId: 'region', x: 20, y: 0, scale: 0.25 } }),
    );
    expect(transformToAncestor(maps, 'local', 'world')).toEqual({ scale: 0.125, x: 110, y: 50 });
    expect(transformToAncestor(maps, 'region', 'region')).toEqual({ scale: 1, x: 0, y: 0 });
    expect(transformToAncestor(maps, 'world', 'local')).toBeNull();
  });

  it('refuses cycles', () => {
    const maps = index(
      map('world'),
      map('region', { placement: { parentId: 'world', x: 0, y: 0, scale: 1 } }),
    );
    expect(placementWouldCycle(maps, 'world', 'region')).toBe(true);
    expect(placementWouldCycle(maps, 'world', 'world')).toBe(true);
    expect(placementWouldCycle(maps, 'region', 'world')).toBe(false);
  });

  it('treats a missing outline as the whole map', () => {
    const square = [
      { x: 0, y: 0 },
      { x: 100, y: 0 },
      { x: 100, y: 100 },
      { x: 0, y: 100 },
    ];
    expect(pointInOutline([], { x: 5000, y: 5000 })).toBe(true);
    expect(pointInOutline(square, { x: 50, y: 50 })).toBe(true);
    expect(pointInOutline(square, { x: 150, y: 50 })).toBe(false);
    const m = map('m', { outline: square });
    expect(hexInsideOutline(m, { q: 2, r: 2 })).toBe(true);
    expect(hexInsideOutline(m, { q: -3, r: 0 })).toBe(false);
  });

  it('projects labelled child content onto every ancestor as the same record', () => {
    // The region is drawn at 4x the world's detail: 4 region hexes per world hex.
    const maps = index(
      map('world'),
      map('region', { placement: { parentId: 'world', x: 300, y: 0, scale: 0.25 } }),
      map('local', { placement: { parentId: 'region', x: 0, y: 0, scale: 0.5 } }),
    );
    const contents: Record<string, Content[]> = {
      world: [content('own', 'world', 0, 0)],
      region: [content('city', 'region', 8, -4), content('hamlet', 'region', 4, 0, false)],
      local: [content('grove', 'local', 16, -8)],
    };
    const onWorld = projectContents(maps, 'world', (id) => contents[id] ?? []);
    expect(onWorld.map((p) => p.content.id).sort()).toEqual(['city', 'grove']);
    const city = onWorld.find((p) => p.content.id === 'city')!;
    // Due east on a flat-top grid is (q, -q/2): 8 region hexes east is 2 world
    // hexes, and the placement shifts it 300px (20 more) along the same line.
    expect({ q: city.q, r: city.r }).toEqual({ q: 22, r: -11 });
    // The record is untouched: its home map and hex are what an edit writes.
    expect(city.content).toBe(contents.region![0]);
    expect(city.mapName).toBe('region');

    const onRegion = projectContents(maps, 'region', (id) => contents[id] ?? []);
    expect(onRegion.map((p) => p.content.id)).toEqual(['grove']);
    expect(projectContents(maps, 'local', (id) => contents[id] ?? [])).toEqual([]);
  });

  it('leaves out content in the margin outside the child outline', () => {
    const maps = index(
      map('world'),
      map('region', {
        placement: { parentId: 'world', x: 0, y: 0, scale: 1 },
        outline: [
          { x: -5, y: -50 },
          { x: 50, y: -50 },
          { x: 50, y: 50 },
          { x: -5, y: 50 },
        ],
      }),
    );
    const contents = [content('in', 'region', 1, 0), content('out', 'region', 10, 0)];
    const shown = projectContents(maps, 'world', (id) => (id === 'region' ? contents : []));
    expect(shown.map((p) => p.content.id)).toEqual(['in']);
  });

  it('suggests a scale from miles per hex', () => {
    const world = map('world', { milesPerHex: 24, hexSize: 12 });
    const region = map('region', { milesPerHex: 6, hexSize: 12 });
    expect(suggestedPlacementScale(region, world)).toBeCloseTo(0.25);
  });

  it('thins a freehand stroke to its corners', () => {
    // An L drawn with a sample every pixel and a little hand wobble.
    const stroke = [
      ...Array.from({ length: 200 }, (_, i) => ({ x: i, y: Math.sin(i) * 0.4 })),
      ...Array.from({ length: 200 }, (_, i) => ({ x: 200 + Math.sin(i) * 0.4, y: i })),
    ];
    const thin = simplifyPath(stroke, 2);
    expect(thin.length).toBeLessThanOrEqual(4);
    expect(thin[0]).toEqual(stroke[0]);
    expect(thin[thin.length - 1]).toEqual(stroke[stroke.length - 1]);
    expect(thin.some((p) => Math.abs(p.x - 200) < 3 && Math.abs(p.y) < 3)).toBe(true);
    // A wiggly line is forced under a point budget by loosening the tolerance.
    const wiggle = Array.from({ length: 5000 }, (_, i) => ({ x: i, y: (i % 2) * 50 }));
    expect(simplifyPathTo(wiggle, 1, 100).length).toBeLessThanOrEqual(100);
  });
});
