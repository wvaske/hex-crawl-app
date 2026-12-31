import { nanoid } from 'nanoid';
import type {
  ClientCommand,
  Clue,
  Gate,
  Content,
  HexCoord,
  RollDetail,
  InheritableMapField,
  LogEntry,
  MapInfo,
  Marker,
  Rng,
  Token,
} from '@hexcrawl/shared';
import {
  clueInRange,
  clueObserveSet,
  compassDirection,
  contentCells,
  contentCoversHex,
  distanceToContent,
  nearestContentCell,
  withDirection,
  withDistance,
  exploredPassable,
  findRoute,
  boundaryEdges,
  edgeKey,
  EDGE_DIFFICULTY_LABELS,
  parseEdgeKey,
  pathBlocked,
  pathEffort,
  reverseEdge,
  stepCost,
  formatCalendarClock,
  formatDuration,
  GridStyleSchema,
  hexDistance,
  gateOpensPassively,
  isPublicRoad,
  isSecretRoad,
  INHERITABLE_MAP_FIELDS,
  placementWouldCycle,
  convertHex,
  hexKey,
  hexLine,
  isNight,
  journeyStepCost,
  minutesPerHex,
  parseHexKey,
  resolveTravelMode,
  roadIndex,
  rollCheck,
  formatCheck,
  groupControlFor,
  PACE_LABEL,
} from '@hexcrawl/shared';
import type { EdgeDifficulty, GroupController, FogState, TerrainId } from '@hexcrawl/shared';
import type { CampaignRuntime, SeatRecord } from '../state/runtime.js';
import type { Hub } from './hub.js';
import { applyAutoReveal } from '../engine/fog.js';
import { evaluateKnowledge, type NewDiscovery } from '../engine/knowledge.js';
import { deliverDiscoveries as deliver } from '../engine/deliver.js';
import { evaluateTrails, noteTrailCell, trailBearings, type TrailFind } from '../engine/trails.js';
import { generateSettlementClues } from '../engine/settlements.js';
import { rollEncounter } from '../engine/encounters.js';
import {
  findMeetings,
  meetingGroups,
  rollSurprise,
  standingTracks,
  walkingTrack,
  type Meeting,
  type PartyTrack,
} from '../engine/meetings.js';
import { rerollWeatherForNewDay, setWeather, weatherLogText } from '../engine/weather.js';
import {
  advanceTravellers,
  planRoute,
  followGroupJourney,
  creditTally,
  removeMover,
  restoreMover,
  pruneTracks,
  restoreTravellers,
  retinueOf,
  type TravellerMove,
  type TravellerTick,
} from '../engine/travellers.js';
import { startConnector, stopConnector } from '../engine/ddbGameLog.js';
import { DDB_GAMELOG } from '../config.js';
import { sanitizePluginSettingsPatch } from '../plugins/host.js';
import { installedPlugins } from '../plugins/registry.js';

export interface Ctx {
  runtime: CampaignRuntime;
  seat: SeatRecord;
  hub: Hub;
  rng: Rng;
}

type Handler = (cmd: never, ctx: Ctx) => void;

/**
 * Undo for edge marks (terrain difficulty): the same merge-within-a-window
 * rule as `recordCellUndo`, keyed by directed edge, so a region-border apply
 * and the exception clicks that follow it fold into one entry.
 */
function recordEdgeUndo(
  ctx: Ctx,
  mapId: string,
  changed: { q: number; r: number; dir: number; prev: EdgeDifficulty | null }[],
): void {
  if (!changed.length) return;
  const kind = 'edge';
  const top = ctx.runtime.undoStack[ctx.runtime.undoStack.length - 1];
  const now = Date.now();
  if (top && top.kind === kind && top.mapId === mapId && now - top.at < 3000 && top.restore) {
    for (const c of changed) {
      const key = edgeKey(c.q, c.r, c.dir);
      if (!top.restore.has(key)) top.restore.set(key, c.prev);
    }
    top.at = now;
    top.description = `edge change (${top.restore.size} edges)`;
    return;
  }
  const restore = new Map<string, unknown>(
    changed.map((c) => [edgeKey(c.q, c.r, c.dir), c.prev]),
  );
  ctx.runtime.pushUndo({
    at: now,
    kind,
    mapId,
    description: `edge change (${restore.size} edges)`,
    restore,
    run: (runtime) => {
      if (!runtime.maps.has(mapId)) return;
      runtime.setEdges(
        mapId,
        [...restore].map(([key, prev]) => ({
          ...parseEdgeKey(key),
          difficulty: prev as EdgeDifficulty | null,
        })),
      );
    },
  });
}

/**
 * Record an undoable cell operation (fog/terrain). Consecutive strokes of the
 * same kind within a short window merge into one entry, keeping the EARLIEST
 * prior value per cell — so one undo reverts a whole brush stroke or an
 * apply-to-entire-map, not just its last chunk.
 */
function recordCellUndo(
  ctx: Ctx,
  kind: 'fog' | 'terrain',
  mapId: string,
  changed: { q: number; r: number; prev: unknown }[],
): void {
  if (!changed.length) return;
  const top = ctx.runtime.undoStack[ctx.runtime.undoStack.length - 1];
  const now = Date.now();
  if (top && top.kind === kind && top.mapId === mapId && now - top.at < 3000 && top.restore) {
    for (const c of changed) {
      const key = hexKey(c.q, c.r);
      if (!top.restore.has(key)) top.restore.set(key, c.prev);
    }
    top.at = now;
    top.description = `${kind} change (${top.restore.size} hexes)`;
    return;
  }
  const restore = new Map<string, unknown>(changed.map((c) => [hexKey(c.q, c.r), c.prev]));
  ctx.runtime.pushUndo({
    at: now,
    kind,
    mapId,
    description: `${kind} change (${restore.size} hexes)`,
    restore,
    run: (runtime) => {
      if (kind === 'fog') {
        const byState = new Map<FogState, { q: number; r: number }[]>();
        for (const [key, prev] of restore) {
          const cell = parseHexKey(key);
          const list = byState.get(prev as FogState) ?? [];
          list.push(cell);
          byState.set(prev as FogState, list);
        }
        for (const [state, cells] of byState) runtime.setFog(mapId, cells, state);
      } else {
        const byTerrain = new Map<TerrainId | null, { q: number; r: number }[]>();
        for (const [key, prev] of restore) {
          const cell = parseHexKey(key);
          const list = byTerrain.get(prev as TerrainId | null) ?? [];
          list.push(cell);
          byTerrain.set(prev as TerrainId | null, list);
        }
        for (const [terrain, cells] of byTerrain) runtime.paintTerrain(mapId, cells, terrain);
      }
    },
  });
}

function requireDm(ctx: Ctx): void {
  if (ctx.seat.role !== 'dm') throw new Error('Only the DM can do that');
}

/**
 * The orders a player's character may give this NPC: its group names the
 * character as a controller (route / send / pace). A member the DM has
 * hidden takes no orders from players, whatever the group says.
 */
function commanderOf(ctx: Ctx, token: Token): GroupController | null {
  if (ctx.seat.role === 'dm' || token.kind !== 'npc' || !token.playerVisible) return null;
  const group = ctx.runtime.campaign.settings.retinues.find((g) => g.id === token.retinueId);
  return groupControlFor(group, ctx.seat.characterId);
}

/** The part of `from` that a patch is about to overwrite. */
function pickKeys<T extends object>(from: T, patch: Partial<T>): Partial<T> {
  return Object.fromEntries(
    (Object.keys(patch) as (keyof T)[]).map((k) => [k, from[k]]),
  ) as Partial<T>;
}

/**
 * A token edit, completed. Looping a journey that was planned before
 * waypoints were kept (or sent over the integration API as a bare route)
 * makes it an out-and-back patrol between where it stands and where the
 * route ends.
 */
function tokenPatch(token: Token, edit: Partial<Token>): Partial<Token> {
  const patch: Partial<Token> = { ...edit };
  if (patch.loop && !token.waypoints.length && token.route.length) {
    const end = token.route[token.route.length - 1]!;
    patch.waypoints = [{ q: token.q, r: token.r }, { q: end.q, r: end.r }];
  }
  return patch;
}

/** A DM-only log line naming the character who gave a mover its orders. */
function logOrders(ctx: Ctx, token: Token, what: string): void {
  const who = ctx.seat.characterId ? ctx.runtime.characters.get(ctx.seat.characterId)?.name : null;
  const entry = ctx.runtime.appendLog(
    'note',
    `${who ?? 'A player'} orders ${token.label || 'a mover'}: ${what}`,
    'dm',
    { tokenId: token.id, characterId: ctx.seat.characterId },
  );
  notifyLog(ctx, entry);
}

/**
 * Marker edit/delete authority (issue #74): the DM moderates anything; a
 * player may only touch a party note their own seat placed. Returns the
 * marker, or null when it is already gone (the DM's edits stay idempotent).
 */
function requireMarkerAccess(ctx: Ctx, markerId: string): Marker | null {
  const marker = ctx.runtime.findMarker(markerId);
  if (ctx.seat.role === 'dm') return marker;
  if (!marker) throw new Error('Marker not found');
  if (!marker.playerPlaced || marker.ownerSeatId !== ctx.seat.id) {
    throw new Error('You can only edit your own notes');
  }
  return marker;
}

/** Handler-side shim over the shared delivery routine (engine/deliver.ts). */
function deliverDiscoveries(ctx: Ctx, discoveries: NewDiscovery[]): void {
  deliver(ctx.runtime, ctx.hub, discoveries);
}

function notifyLog(ctx: Ctx, entry: LogEntry): void {
  const opts =
    entry.visibility === 'all'
      ? { all: true }
      : entry.visibility === 'dm'
        ? { dm: true }
        : { dm: true, seatIds: [entry.visibility] };
  ctx.hub.sendTo(ctx.runtime, { type: 'event', kind: 'log.appended', entry }, opts);
}

export const handlers: Record<ClientCommand['kind'], Handler> = {
  // -- campaign --------------------------------------------------------------
  'campaign.update': ((cmd: Extract<ClientCommand, { kind: 'campaign.update' }>, ctx: Ctx) => {
    requireDm(ctx);
    const wasPaused = ctx.runtime.campaign.settings.pausePlayerMapSync;
    // Plugin settings are only ever stored in the shape the manifest declares.
    const settings = cmd.settings?.plugins
      ? {
          ...cmd.settings,
          plugins: sanitizePluginSettingsPatch(installedPlugins(), cmd.settings.plugins),
        }
      : cmd.settings;
    ctx.runtime.updateCampaign({ name: cmd.name, settings });
    // Changed map defaults flow straight into every map inheriting them.
    if (cmd.settings?.mapDefaults) {
      const changed = Object.keys(cmd.settings.mapDefaults).filter((f): f is InheritableMapField =>
        (INHERITABLE_MAP_FIELDS as readonly string[]).includes(f),
      );
      if (changed.length > 0) ctx.runtime.propagateMapDefaults(changed);
    }
    const nowPaused = ctx.runtime.campaign.settings.pausePlayerMapSync;
    // Entering prep mode freezes what players currently see; leaving it
    // releases the snapshot so the next sync shows everything at once.
    if (nowPaused && !wasPaused) ctx.runtime.capturePlayerFreeze();
    if (!nowPaused && wasPaused) ctx.runtime.clearPlayerFreeze();
  }) as Handler,

  /**
   * DM only: rotate an invite secret. Nothing player-visible changes, so the
   * Settings tab re-reads /api/campaigns/:id/keys after sending this.
   */
  'campaign.rotateKey': ((
    cmd: Extract<ClientCommand, { kind: 'campaign.rotateKey' }>,
    ctx: Ctx,
  ) => {
    requireDm(ctx);
    ctx.runtime.rotateSecret(cmd.which);
  }) as Handler,

  // -- maps ------------------------------------------------------------------
  'map.create': ((cmd: Extract<ClientCommand, { kind: 'map.create' }>, ctx: Ctx) => {
    requireDm(ctx);
    // New maps start out following every campaign default; the DM unlinks
    // whichever settings should be map-specific (or just edits them).
    const map: MapInfo = {
      id: nanoid(10),
      name: cmd.name,
      orientation: cmd.orientation,
      hexSize: cmd.hexSize,
      originX: 0,
      originY: 0,
      gridStyle: GridStyleSchema.parse({}),
      ...ctx.runtime.mapDefaultsForNewMap(),
      sortOrder: ctx.runtime.maps.size,
      inheritedFields: [...INHERITABLE_MAP_FIELDS],
      placement: null,
      outline: [],
    };
    ctx.runtime.createMap(map);
    if (!ctx.runtime.campaign.activeMapId) ctx.runtime.setActiveMap(map.id);
  }) as Handler,

  'map.update': ((cmd: Extract<ClientCommand, { kind: 'map.update' }>, ctx: Ctx) => {
    requireDm(ctx);
    const map = ctx.runtime.maps.get(cmd.mapId);
    if (!map) throw new Error('Map not found');
    // Editing a field explicitly means this map now owns it: drop it from the
    // fields following the campaign defaults.
    const overridden = Object.keys(cmd.patch).filter((f) => map.inheritedFields.includes(f));
    const patch = cmd.patch as Partial<MapInfo>;
    ctx.runtime.updateMap(
      cmd.mapId,
      overridden.length > 0
        ? { ...patch, inheritedFields: map.inheritedFields.filter((f) => !overridden.includes(f)) }
        : patch,
    );
  }) as Handler,

  'map.nest': ((cmd: Extract<ClientCommand, { kind: 'map.nest' }>, ctx: Ctx) => {
    requireDm(ctx);
    const map = ctx.runtime.maps.get(cmd.mapId);
    if (!map) throw new Error('Map not found');
    const patch: Partial<MapInfo> = {};
    if (cmd.placement !== undefined) {
      if (cmd.placement) {
        if (!ctx.runtime.maps.has(cmd.placement.parentId)) throw new Error('Parent map not found');
        if (placementWouldCycle(ctx.runtime.maps, map.id, cmd.placement.parentId)) {
          throw new Error('A map cannot be nested inside itself or one of its own child maps');
        }
      }
      patch.placement = cmd.placement;
    }
    if (cmd.outline !== undefined) patch.outline = cmd.outline.length >= 3 ? cmd.outline : [];
    ctx.runtime.updateMap(cmd.mapId, patch);
  }) as Handler,

  'map.setInherit': ((cmd: Extract<ClientCommand, { kind: 'map.setInherit' }>, ctx: Ctx) => {
    requireDm(ctx);
    ctx.runtime.setMapInherit(cmd.mapId, cmd.field, cmd.inherit);
  }) as Handler,

  'map.delete': ((cmd: Extract<ClientCommand, { kind: 'map.delete' }>, ctx: Ctx) => {
    requireDm(ctx);
    ctx.runtime.deleteMap(cmd.mapId);
  }) as Handler,

  'map.setActive': ((cmd: Extract<ClientCommand, { kind: 'map.setActive' }>, ctx: Ctx) => {
    requireDm(ctx);
    if (!ctx.runtime.maps.has(cmd.mapId)) throw new Error('Map not found');
    ctx.runtime.setActiveMap(cmd.mapId);
  }) as Handler,

  // -- image layers ----------------------------------------------------------
  'imageLayer.update': ((cmd: Extract<ClientCommand, { kind: 'imageLayer.update' }>, ctx: Ctx) => {
    requireDm(ctx);
    ctx.runtime.updateImageLayer(cmd.layerId, cmd.patch);
  }) as Handler,

  'imageLayer.delete': ((cmd: Extract<ClientCommand, { kind: 'imageLayer.delete' }>, ctx: Ctx) => {
    requireDm(ctx);
    ctx.runtime.deleteImageLayer(cmd.layerId);
  }) as Handler,

  // -- terrain & fog ---------------------------------------------------------
  'terrain.paint': ((cmd: Extract<ClientCommand, { kind: 'terrain.paint' }>, ctx: Ctx) => {
    requireDm(ctx);
    const changed = ctx.runtime.paintTerrain(cmd.mapId, cmd.cells, cmd.terrain);
    recordCellUndo(ctx, 'terrain', cmd.mapId, changed);
  }) as Handler,

  'fog.set': ((cmd: Extract<ClientCommand, { kind: 'fog.set' }>, ctx: Ctx) => {
    requireDm(ctx);
    const changed = ctx.runtime.setFog(cmd.mapId, cmd.cells, cmd.state);
    recordCellUndo(ctx, 'fog', cmd.mapId, changed);
  }) as Handler,

  /** Terrain difficulty on directed hex edges (see shared `rules/edges.ts`). */
  'edge.set': ((cmd: Extract<ClientCommand, { kind: 'edge.set' }>, ctx: Ctx) => {
    requireDm(ctx);
    const changed = ctx.runtime.setEdges(cmd.mapId, cmd.edges);
    recordEdgeUndo(ctx, cmd.mapId, changed);
  }) as Handler,

  // -- tokens ----------------------------------------------------------------
  'token.create': ((cmd: Extract<ClientCommand, { kind: 'token.create' }>, ctx: Ctx) => {
    requireDm(ctx);
    const token: Token = {
      id: nanoid(10),
      mapId: cmd.mapId,
      q: cmd.q,
      r: cmd.r,
      kind: cmd.tokenKind,
      characterId: cmd.characterId,
      label: cmd.label,
      color: cmd.color,
      glyph: cmd.glyph,
      playerVisible: cmd.playerVisible,
      partyId: null,
      retinueId: cmd.retinueId ?? null,
      icon: cmd.icon ?? '',
      travelMode: cmd.travelMode ?? null,
      pace: cmd.pace ?? null,
      visibleThroughFog: cmd.visibleThroughFog ?? false,
      note: cmd.note ?? '',
      route: [],
      travelCredit: 0,
      waypoints: [],
      loop: false,
      encounterEveryMiles: null,
      encounterMiles: 0,
      layTracks: false,
      tracksGate: { kind: 'auto' },
      tracksDcPerDay: 2,
      tracksExpireDays: 7,
      contentId: null,
      observe: false,
      observation: 10,
      journal: [],
      cargo: cmd.cargo ?? null,
      lastMet: null,
    };
    // A retinue member wears its cell's colours unless told otherwise.
    const retinue = retinueOf(ctx.runtime, token);
    if (retinue) {
      if (!cmd.icon) token.icon = retinue.icon;
      if (!token.glyph) token.glyph = retinue.glyph;
    }
    if (token.characterId) {
      const character = ctx.runtime.characters.get(token.characterId);
      if (!character) throw new Error('Character not found');
      if (!token.label) token.label = character.name;
      token.color = character.color;
      token.glyph = token.glyph || character.glyph;
    }
    ctx.runtime.createToken(token);
    // A new member can start on its group's standing journey (#198).
    if (cmd.journey && token.kind === 'npc') followGroupJourney(ctx.runtime, token);
    // The first PC on the board establishes where "the party" stands, so
    // lingering time is credited from the moment they exist.
    if (token.kind === 'pc' && !ctx.runtime.campaign.time.partyHex) {
      const now = ctx.runtime.campaign.time.minutes;
      ctx.runtime.recordHexArrival(token.mapId, token.q, token.r, now);
      ctx.runtime.updateTime({
        partyHex: { mapId: token.mapId, q: token.q, r: token.r, arrivedMinutes: now },
      });
    }
    afterPartyMoved(ctx, cmd.mapId, token);
  }) as Handler,

  'token.update': ((cmd: Extract<ClientCommand, { kind: 'token.update' }>, ctx: Ctx) => {
    const token = ctx.runtime.findToken(cmd.tokenId);
    if (!token) throw new Error('Token not found');
    const commander = commanderOf(ctx, token);
    if (ctx.seat.role !== 'dm') {
      // Splitting the party (issue #124): a player may take their own
      // character out of the travel group, or rejoin it. A character who
      // commands an NPC's group may set its pace, and patrol it if they may
      // route it. Nothing else about a token is theirs to edit.
      const keys = Object.keys(cmd.patch);
      const ownToken =
        token.kind === 'pc' && !!token.characterId && token.characterId === ctx.seat.characterId;
      const allowed = (k: string) =>
        (ownToken && k === 'partyId') ||
        (!!commander?.pace && k === 'pace') ||
        (!!commander?.route && k === 'loop');
      if (keys.length === 0 || !keys.every(allowed)) {
        throw new Error(
          commander
            ? 'You can only give this group the orders the DM allows'
            : 'You can only change whether your own character travels with the party',
        );
      }
    }
    const patch = tokenPatch(token, cmd.patch);
    ctx.runtime.updateToken(token.mapId, cmd.tokenId, patch);
    if (commander) {
      if (cmd.patch.pace !== undefined) {
        logOrders(ctx, token, `pace ${cmd.patch.pace ? PACE_LABEL[cmd.patch.pace].toLowerCase() : 'as the group'}`);
      }
      if (cmd.patch.loop !== undefined) logOrders(ctx, token, cmd.patch.loop ? 'patrol the route' : 'stop patrolling');
    }
  }) as Handler,

  'group.update': ((cmd: Extract<ClientCommand, { kind: 'group.update' }>, ctx: Ctx) => {
    requireDm(ctx);
    const rt = ctx.runtime;
    const group = rt.campaign.settings.retinues.find((g) => g.id === cmd.groupId);
    if (!group) throw new Error('Group not found');
    const g = cmd.group ?? {};
    if (g.journey && !rt.maps.has(g.journey.mapId)) throw new Error('Map not found');
    // What a member copies from its group follows the group; what it inherits
    // when unset (mode, pace) goes back to inheriting.
    const shared: Partial<Token> = { ...cmd.members };
    if (g.color !== undefined) shared.color = g.color;
    if (g.icon !== undefined) shared.icon = g.icon;
    if (g.glyph !== undefined) shared.glyph = g.glyph;
    if (g.travelMode !== undefined) shared.travelMode = null;
    if (g.pace !== undefined) shared.pace = null;

    if (cmd.group) {
      rt.updateCampaign({
        settings: {
          retinues: rt.campaign.settings.retinues.map((x) =>
            x.id === group.id ? { ...x, ...g } : x,
          ),
        },
      });
    }
    const before: { id: string; prev: Partial<Token> }[] = [];
    if (Object.keys(shared).length > 0) {
      for (const state of rt.mapStates.values()) {
        for (const token of [...state.tokens.values()]) {
          if (token.retinueId !== group.id) continue;
          const patch = tokenPatch(token, shared);
          before.push({ id: token.id, prev: pickKeys(token, patch) });
          rt.updateToken(token.mapId, token.id, patch);
        }
      }
    }
    const groupBefore = pickKeys(group, g);
    rt.pushUndo({
      at: Date.now(),
      kind: 'group.update',
      description: `edit to ${group.name}${before.length ? ` (${before.length} token${before.length === 1 ? '' : 's'})` : ''}`,
      run: (runtime) => {
        if (cmd.group) {
          runtime.updateCampaign({
            settings: {
              retinues: runtime.campaign.settings.retinues.map((x) =>
                x.id === group.id ? { ...x, ...groupBefore } : x,
              ),
            },
          });
        }
        for (const { id, prev } of before) {
          const now = runtime.findToken(id);
          if (now) runtime.updateToken(now.mapId, id, prev);
        }
      },
    });
  }) as Handler,

  /**
   * A mover was intercepted (#200): it leaves the map and its cargo is added
   * to its group's `lost` count. One undo entry puts all of it back.
   */
  'token.intercept': ((cmd: Extract<ClientCommand, { kind: 'token.intercept' }>, ctx: Ctx) => {
    requireDm(ctx);
    const token = ctx.runtime.findToken(cmd.tokenId);
    if (!token) throw new Error('Token not found');
    if (token.kind !== 'npc') throw new Error('Only an NPC can be intercepted');
    const group = retinueOf(ctx.runtime, token);
    const label = token.label || 'A mover';
    const where = hexLocationLabel(ctx.runtime, token);
    const tally = group ? creditTally(ctx.runtime, group.id, 'lost', token.cargo) : null;
    const removed = removeMover(ctx.runtime, token);
    const entry = ctx.runtime.appendLog(
      'note',
      `${label} is intercepted at ${where}, carrying ${describeCargo(token.cargo)}.` +
        (group && tally
          ? ` ${group.name} tally: ${formatAmount(tally.lost)} lost in ${tally.lostCount}, ${formatAmount(tally.delivered)} delivered in ${tally.deliveredCount}`
          : ''),
      'dm',
      { tokenId: token.id, mapId: token.mapId, q: token.q, r: token.r, intercepted: true, groupId: group?.id ?? null, cargo: token.cargo, tally },
    );
    notifyLog(ctx, entry);
    const groupId = group?.id ?? null;
    ctx.runtime.pushUndo({
      at: Date.now(),
      kind: 'token.intercept',
      mapId: token.mapId,
      description: `put ${label} back on the map`,
      run: (rt) => {
        restoreMover(rt, removed);
        if (groupId) creditTally(rt, groupId, 'lost', removed.token.cargo, -1);
        rt.deleteLogEntries([entry.id]);
      },
    });
  }) as Handler,

  'group.reroute': ((cmd: Extract<ClientCommand, { kind: 'group.reroute' }>, ctx: Ctx) => {
    requireDm(ctx);
    const rt = ctx.runtime;
    const group = rt.campaign.settings.retinues.find((g) => g.id === cmd.groupId);
    if (!group) throw new Error('Group not found');
    if (!group.journey) throw new Error('This group has no journey to follow');
    const before: { id: string; prev: Partial<Token> }[] = [];
    for (const state of rt.mapStates.values()) {
      for (const token of [...state.tokens.values()]) {
        if (token.retinueId !== group.id || token.kind !== 'npc') continue;
        const prev = {
          route: token.route,
          waypoints: token.waypoints,
          loop: token.loop,
          travelCredit: token.travelCredit,
        };
        if (followGroupJourney(rt, token)) before.push({ id: token.id, prev });
      }
    }
    const n = before.length;
    if (n === 0) throw new Error('No member can reach that journey from the map it is on');
    rt.pushUndo({
      at: Date.now(),
      kind: 'group.reroute',
      description: `put ${group.name} back on their old routes (${n} token${n === 1 ? '' : 's'})`,
      run: (runtime) => {
        for (const { id, prev } of before) {
          const now = runtime.findToken(id);
          if (now) runtime.updateToken(now.mapId, id, prev);
        }
      },
    });
  }) as Handler,

  'token.move': ((cmd: Extract<ClientCommand, { kind: 'token.move' }>, ctx: Ctx) => {
    const token = ctx.runtime.findToken(cmd.tokenId);
    if (!token) throw new Error('Token not found');
    const map = ctx.runtime.maps.get(token.mapId);
    if (!map) throw new Error('Map not found');
    if (ctx.seat.role !== 'dm') {
      if (token.kind !== 'pc' || !token.characterId || token.characterId !== ctx.seat.characterId) {
        throw new Error('You can only move your own character');
      }
    }
    if (ctx.seat.role !== 'dm' && map.moveApproval) {
      throw new Error('This map uses DM-approved movement — your move was sent as a request');
    }
    const teleport = cmd.teleport && ctx.seat.role === 'dm';
    const travel = travelPath(
      ctx,
      map,
      { q: token.q, r: token.r },
      { q: cmd.q, r: cmd.r },
      teleport,
    );
    if (ctx.seat.role !== 'dm' && map.moveMode === 'step' && !travel.routed) {
      // One hex into the unknown; any distance across known ground (#130).
      const dist = hexDistance({ q: token.q, r: token.r }, { q: cmd.q, r: cmd.r });
      if (dist > 1) {
        throw new Error(
          map.routeExplored
            ? 'No explored route there — you can step one hex at a time into unexplored land'
            : 'You can only move one hex at a time',
        );
      }
    }
    // A cliff is a cliff: players cannot walk an impassable edge (a routed
    // path never crosses one; a step or straight line might). The DM can,
    // and pays for it in `performTravel`.
    if (
      ctx.seat.role !== 'dm' &&
      pathBlocked(ctx.runtime.requireMap(token.mapId).edges, travel.path)
    ) {
      throw new Error('That way is impassable');
    }
    performTravel(ctx, map, token, travel.path, { teleport, routed: travel.routed });
  }) as Handler,

  'move.request': ((cmd: Extract<ClientCommand, { kind: 'move.request' }>, ctx: Ctx) => {
    const token = ctx.runtime.findToken(cmd.tokenId);
    if (!token) throw new Error('Token not found');
    if (
      ctx.seat.role !== 'dm' &&
      (token.kind !== 'pc' || !token.characterId || token.characterId !== ctx.seat.characterId)
    ) {
      throw new Error('You can only move your own character');
    }
    const rt = ctx.runtime.requireMap(token.mapId);
    const map = ctx.runtime.maps.get(token.mapId);
    const teleport = cmd.teleport ?? false;
    const travel = map
      ? travelPath(ctx, map, { q: token.q, r: token.r }, { q: cmd.q, r: cmd.r }, teleport)
      : null;
    if (!teleport && ctx.seat.role !== 'dm' && travel && pathBlocked(rt.edges, travel.path)) {
      throw new Error('That way is impassable');
    }
    rt.pendingMoves.set(token.id, {
      tokenId: token.id,
      fromQ: token.q,
      fromR: token.r,
      toQ: cmd.q,
      toR: cmd.r,
      seatId: ctx.seat.id,
      label: token.label || 'token',
      color: token.color,
      at: Date.now(),
      routeHexes: travel?.routed ? travel.path.length - 1 : null,
      teleport,
    });
    ctx.hub.sendTo(
      ctx.runtime,
      {
        type: 'event',
        kind: 'move.requested',
        tokenId: token.id,
        label: token.label || 'token',
        q: cmd.q,
        r: cmd.r,
        teleport,
      },
      { dm: true },
    );
  }) as Handler,

  'move.resolve': ((cmd: Extract<ClientCommand, { kind: 'move.resolve' }>, ctx: Ctx) => {
    requireDm(ctx);
    const token = ctx.runtime.findToken(cmd.tokenId);
    if (!token) throw new Error('Token not found');
    const rt = ctx.runtime.requireMap(token.mapId);
    const pending = rt.pendingMoves.get(cmd.tokenId);
    if (!pending) throw new Error('No pending move for that token');
    rt.pendingMoves.delete(cmd.tokenId);
    if (cmd.approve) {
      const map = ctx.runtime.maps.get(token.mapId);
      if (!map) throw new Error('Map not found');
      const to = { q: pending.toQ, r: pending.toR };
      // The DM picks how the approved move is walked: along the explored
      // route (default), as the straight line, or as a teleport.
      const travel = travelPath(ctx, map, { q: token.q, r: token.r }, to, cmd.teleport, {
        route: cmd.route ?? true,
      });
      performTravel(ctx, map, token, travel.path, {
        teleport: cmd.teleport,
        approved: true,
        routed: travel.routed,
      });
    }
    ctx.hub.sendTo(
      ctx.runtime,
      {
        type: 'event',
        kind: 'move.resolved',
        tokenId: token.id,
        label: pending.label,
        approved: cmd.approve,
      },
      { all: true },
    );
  }) as Handler,

  /**
   * Plan an NPC's journey (retinue markers): waypoints are strung together
   * with the party's own routing — the explored route when the map has one,
   * the straight line otherwise — and stored as the hexes still to walk. The
   * token then moves as the clock runs (`runTravellers`). Empty waypoints
   * cancel the journey where the token stands.
   */
  'token.route': ((cmd: Extract<ClientCommand, { kind: 'token.route' }>, ctx: Ctx) => {
    const token = ctx.runtime.findToken(cmd.tokenId);
    if (!token) throw new Error('Token not found');
    const map = ctx.runtime.maps.get(token.mapId);
    if (!map) throw new Error('Map not found');
    // A commander with `route` plans any journey; with `send`, one
    // destination (no patrol). Either may halt it.
    const commander = commanderOf(ctx, token);
    if (ctx.seat.role !== 'dm') {
      if (!commander) throw new Error('Only the DM can do that');
      const n = cmd.waypoints.length;
      const ok =
        n === 0 || (n === 1 && !cmd.loop)
          ? commander.route || commander.send
          : commander.route;
      if (!ok) throw new Error('You can send them to one place, not plan a route');
    }
    const canLoop = ctx.seat.role === 'dm' || !!commander?.route;
    const before = {
      route: token.route,
      travelCredit: token.travelCredit,
      waypoints: token.waypoints,
      loop: token.loop,
    };
    // Waypoints clicked on another map (nested maps) are restated in the
    // token's own map: they land in its margin, and the mover changes maps
    // when it walks off the outline (`advanceTravellers`).
    const waypoints =
      cmd.mapId && cmd.mapId !== token.mapId
        ? cmd.waypoints.map((w) => {
            const hex = convertHex(ctx.runtime.maps, cmd.mapId!, token.mapId, w);
            if (!hex) throw new Error('That map is not connected to the one they are on');
            return hex;
          })
        : cmd.waypoints;
    const route = planRoute(ctx.runtime, map, token, waypoints);
    ctx.runtime.updateToken(token.mapId, token.id, {
      route,
      travelCredit: 0,
      waypoints,
      loop: cmd.waypoints.length && canLoop ? (cmd.loop ?? token.loop) : false,
    });
    if (commander) {
      const n = waypoints.length;
      const last = waypoints[n - 1];
      logOrders(
        ctx,
        token,
        n === 0
          ? 'halt'
          : `travel to ${
              [...ctx.runtime.requireMap(token.mapId).contents.values()].find((c) =>
                contentCoversHex(c, last!),
              )?.title ?? `${last!.q},${last!.r}`
            }` +
              (n > 1 ? ` via ${n - 1} waypoint${n === 2 ? '' : 's'}` : '') +
              (cmd.loop ? ' and patrol' : ''),
      );
    }
    const label = token.label || 'token';
    const mapId = token.mapId;
    const tokenId = token.id;
    ctx.runtime.pushUndo({
      at: Date.now(),
      kind: 'token.route',
      mapId,
      description: route.length ? `cancel ${label}'s planned route` : `restore ${label}'s route`,
      run: (rt) => {
        // It may have crossed onto another map since the order was given.
        const now = rt.findToken(tokenId);
        if (now) rt.updateToken(now.mapId, tokenId, before);
      },
    });
  }) as Handler,

  /**
   * A mover's report reaches the party (or does not). Delivering turns the
   * hexes it passed into explored fog and the clues it noticed into
   * discoveries for the target characters — attributed to the mover in the
   * log, `manual` in the record, as a DM reveal would be. Discarding clears
   * the journal: the courier never arrived. One undo entry puts it all back.
   */
  'token.report': ((cmd: Extract<ClientCommand, { kind: 'token.report' }>, ctx: Ctx) => {
    requireDm(ctx);
    const token = ctx.runtime.findToken(cmd.tokenId);
    if (!token) throw new Error('Token not found');
    const journal = token.journal;
    if (journal.length === 0) throw new Error('Nothing to report');
    const label = token.label || 'The traveller';
    const mapId = token.mapId;
    const tokenId = token.id;
    const logBefore = new Set(ctx.runtime.log.map((e) => e.id));
    // A mover that crossed borders scouted more than one map.
    const fogDeltas: { mapId: string; delta: FogDelta }[] = [];
    let scouted = 0;
    const created: NewDiscovery[] = [];
    if (cmd.discard) {
      const entry = ctx.runtime.appendLog('note', `${label}'s report is lost: ${summarizeJournal(journal)}`, 'dm', {
        tokenId,
        discarded: true,
      });
      notifyLog(ctx, entry);
    } else {
      const rt = ctx.runtime.requireMap(mapId);
      const byMap = new Map<string, { q: number; r: number }[]>();
      for (const j of journal) {
        if (j.kind !== 'hex') continue;
        const on = j.mapId ?? mapId;
        const fog = ctx.runtime.mapStates.get(on)?.fog;
        if (!fog || (fog.get(hexKey(j.q, j.r)) ?? 'hidden') !== 'hidden') continue;
        byMap.set(on, [...(byMap.get(on) ?? []), { q: j.q, r: j.r }]);
      }
      for (const [on, cells] of byMap) {
        fogDeltas.push({ mapId: on, delta: ctx.runtime.setFog(on, cells, 'explored') });
        scouted += cells.length;
      }
      const hexes = { length: scouted };
      const onMap = [...rt.tokens.values()]
        .filter((t) => t.kind === 'pc' && t.characterId)
        .map((t) => t.characterId!);
      const targets = cmd.characterIds?.length
        ? cmd.characterIds
        : onMap.length
          ? onMap
          : [...ctx.runtime.characters.keys()];
      for (const j of journal) {
        if (j.kind !== 'clue' || !j.clueId) continue;
        const content = ctx.runtime.findContentByClue(j.clueId);
        const clue = content?.clues.find((c) => c.id === j.clueId);
        if (!content || !clue) continue; // the thing it saw is gone
        for (const characterId of targets) {
          const character = ctx.runtime.characters.get(characterId);
          if (!character || ctx.runtime.hasDiscovery(j.clueId, characterId)) continue;
          const discovery = {
            id: nanoid(12),
            clueId: j.clueId,
            characterId,
            at: Date.now(),
            how: { kind: 'manual' as const },
            direction: j.direction ?? null,
            distance: j.distance ?? null,
            locates: j.locates ?? false,
          };
          if (ctx.runtime.addDiscovery(discovery)) {
            created.push({
              discovery,
              contentId: content.id,
              contentTitle: content.title,
              clueText: `${clue.text} (reported by ${label})`,
              characterName: character.name,
            });
          }
        }
      }
      deliverDiscoveries(ctx, created);
      const entry = ctx.runtime.appendLog(
        'note',
        `${label} reports: ${summarizeJournal(journal)}`,
        'all',
        { tokenId, hexes: hexes.length, discoveries: created.length },
      );
      notifyLog(ctx, entry);
    }
    ctx.runtime.updateToken(mapId, tokenId, { journal: [] });
    const newLog = ctx.runtime.log.filter((e) => !logBefore.has(e.id)).map((e) => e.id);
    const createdIds = created.map((d) => d.discovery.id);
    ctx.runtime.pushUndo({
      at: Date.now(),
      kind: 'token.report',
      mapId,
      description: cmd.discard ? `restore ${label}'s report` : `take back ${label}'s report`,
      run: (rt) => {
        if (rt.findToken(tokenId)) rt.updateToken(mapId, tokenId, { journal });
        for (const f of fogDeltas) if (rt.mapStates.has(f.mapId)) restoreFogDelta(rt, f.mapId, f.delta);
        for (const id of createdIds) rt.revokeDiscovery(id);
        rt.deleteLogEntries(newLog);
      },
    });
  }) as Handler,

  'token.delete': ((cmd: Extract<ClientCommand, { kind: 'token.delete' }>, ctx: Ctx) => {
    requireDm(ctx);
    const token = ctx.runtime.findToken(cmd.tokenId);
    if (!token) return;
    ctx.runtime.requireMap(token.mapId).pendingMoves.delete(cmd.tokenId);
    ctx.runtime.deleteToken(token.mapId, cmd.tokenId);
    const map = ctx.runtime.maps.get(token.mapId);
    if (map) applyAutoReveal(ctx.runtime, map);
  }) as Handler,

  // -- markers ---------------------------------------------------------------
  // Players may drop party notes (issue #74): always party-visible, owned by
  // the placing seat. Only the DM can place DM-only / unowned markers.
  'marker.place': ((cmd: Extract<ClientCommand, { kind: 'marker.place' }>, ctx: Ctx) => {
    const isDm = ctx.seat.role === 'dm';
    const marker = {
      ...cmd.marker,
      id: nanoid(10),
      playerPlaced: isDm ? (cmd.marker.playerPlaced ?? false) : true,
      ownerSeatId: isDm ? (cmd.marker.ownerSeatId ?? null) : ctx.seat.id,
      dmOnly: isDm ? cmd.marker.dmOnly : false,
      // Sticker fields are optional on the wire (CommandInput gotcha).
      icon: cmd.marker.icon ?? '',
      scale: cmd.marker.scale ?? 1,
    };
    ctx.runtime.placeMarker(marker);
  }) as Handler,

  'marker.update': ((cmd: Extract<ClientCommand, { kind: 'marker.update' }>, ctx: Ctx) => {
    if (!requireMarkerAccess(ctx, cmd.markerId)) return;
    // A player editing their own note cannot hide it from the party.
    const patch = ctx.seat.role === 'dm' ? cmd.patch : { ...cmd.patch, dmOnly: false };
    ctx.runtime.updateMarker(cmd.markerId, patch);
  }) as Handler,

  'marker.delete': ((cmd: Extract<ClientCommand, { kind: 'marker.delete' }>, ctx: Ctx) => {
    if (!requireMarkerAccess(ctx, cmd.markerId)) return;
    const removed = ctx.runtime.deleteMarker(cmd.markerId);
    if (removed) {
      ctx.runtime.pushUndo({
        at: Date.now(),
        kind: 'marker.delete',
        description: `restore ${removed.glyph} marker`,
        run: (runtime) => runtime.placeMarker(removed),
      });
    }
  }) as Handler,

  // -- characters & seats ----------------------------------------------------
  'character.create': ((cmd: Extract<ClientCommand, { kind: 'character.create' }>, ctx: Ctx) => {
    ctx.runtime.upsertCharacter({ ...cmd.character, id: nanoid(10) });
  }) as Handler,

  'character.update': ((cmd: Extract<ClientCommand, { kind: 'character.update' }>, ctx: Ctx) => {
    const existing = ctx.runtime.characters.get(cmd.characterId);
    if (!existing) throw new Error('Character not found');
    if (ctx.seat.role !== 'dm' && ctx.seat.characterId !== cmd.characterId) {
      throw new Error('You can only edit your own character');
    }
    // `extra` is a sub-object: merge over the existing value so a one-field
    // patch (e.g. just `notes`) doesn't blank out its siblings.
    const extra = cmd.patch.extra ? { ...existing.extra, ...cmd.patch.extra } : existing.extra;
    ctx.runtime.upsertCharacter({ ...existing, ...cmd.patch, id: existing.id, extra });
    // Skill changes can open passive gates anywhere the character stands.
    const discoveries = ctx.runtime.campaign.activeMapId
      ? evaluateKnowledge(ctx.runtime, ctx.runtime.campaign.activeMapId, [cmd.characterId])
      : [];
    deliverDiscoveries(ctx, discoveries);
  }) as Handler,

  'character.delete': ((cmd: Extract<ClientCommand, { kind: 'character.delete' }>, ctx: Ctx) => {
    requireDm(ctx);
    ctx.runtime.deleteCharacter(cmd.characterId);
  }) as Handler,

  'seat.claimCharacter': ((
    cmd: Extract<ClientCommand, { kind: 'seat.claimCharacter' }>,
    ctx: Ctx,
  ) => {
    ctx.runtime.claimCharacter(ctx.seat.id, cmd.characterId);
  }) as Handler,

  'seat.rename': ((cmd: Extract<ClientCommand, { kind: 'seat.rename' }>, ctx: Ctx) => {
    ctx.runtime.renameSeat(ctx.seat.id, cmd.name);
  }) as Handler,

  'seat.releaseCharacter': ((
    cmd: Extract<ClientCommand, { kind: 'seat.releaseCharacter' }>,
    ctx: Ctx,
  ) => {
    requireDm(ctx);
    ctx.runtime.claimCharacter(cmd.seatId, null);
  }) as Handler,

  'seat.viewAs': ((cmd: Extract<ClientCommand, { kind: 'seat.viewAs' }>, ctx: Ctx) => {
    requireDm(ctx);
    ctx.runtime.setViewAs(ctx.seat.id, cmd.characterId);
  }) as Handler,

  'seat.delete': ((cmd: Extract<ClientCommand, { kind: 'seat.delete' }>, ctx: Ctx) => {
    requireDm(ctx);
    if (cmd.seatId === ctx.seat.id) throw new Error('You cannot remove your own seat');
    ctx.runtime.deleteSeat(cmd.seatId);
    ctx.hub.dropSeat(ctx.runtime, cmd.seatId);
  }) as Handler,

  // -- content & clues -------------------------------------------------------
  'content.upsert': ((cmd: Extract<ClientCommand, { kind: 'content.upsert' }>, ctx: Ctx) => {
    requireDm(ctx);
    const id = cmd.content.id ?? nanoid(10);
    // An omitted area MERGES with what's stored: senders that predate
    // footprints (the pin popup's quick toggles) must not wipe a painted
    // region. Clearing an area sends an explicit empty list.
    const prior = ctx.runtime.mapStates.get(cmd.content.mapId)?.contents.get(id);
    const content: Content = {
      id,
      mapId: cmd.content.mapId,
      q: cmd.content.q,
      r: cmd.content.r,
      area: cmd.content.area ?? prior?.area ?? [],
      observeFrom: cmd.content.observeFrom ?? prior?.observeFrom ?? [],
      type: cmd.content.type,
      title: cmd.content.title,
      dmNotes: cmd.content.dmNotes,
      glyph: cmd.content.glyph,
      showLabel: cmd.content.showLabel ?? false,
      scaleVisibility: cmd.content.scaleVisibility ?? 1,
      wikiPage: cmd.content.wikiPage ?? '',
      enabled: cmd.content.enabled ?? true,
      knownLocation: cmd.content.knownLocation ?? false,
      // Omitted MERGES, like the area: the pin popup's quick toggles and the
      // region manager resend a whole item without knowing about this flag.
      completed: cmd.content.completed ?? prior?.completed ?? false,
      quest: cmd.content.quest ?? '',
      clues: cmd.content.clues.map((c, i) => ({
        id: c.id ?? nanoid(10),
        contentId: id,
        text: c.text,
        gate: c.gate,
        sortOrder: i,
        indicatesDirection: c.indicatesDirection ?? false,
        indicatesDistance: c.indicatesDistance ?? prior?.clues.find((old) => old.id === c.id)?.indicatesDistance ?? false,
        revealsLocation: c.revealsLocation ?? true,
        observeFrom: c.observeFrom ?? prior?.clues.find((old) => old.id === c.id)?.observeFrom ?? [],
      })),
    };
    ctx.runtime.upsertContent(content);
    deliverDiscoveries(ctx, evaluateKnowledge(ctx.runtime, content.mapId));
  }) as Handler,

  'content.setEnabled': ((
    cmd: Extract<ClientCommand, { kind: 'content.setEnabled' }>,
    ctx: Ctx,
  ) => {
    requireDm(ctx);
    const prior: { content: Content; enabled: boolean }[] = [];
    const touchedMaps = new Set<string>();
    for (const id of cmd.contentIds) {
      let found: Content | null = null;
      for (const rt of ctx.runtime.mapStates.values()) {
        const c = rt.contents.get(id);
        if (c) {
          found = c;
          break;
        }
      }
      if (!found || found.enabled === cmd.enabled) continue;
      prior.push({ content: found, enabled: found.enabled });
      ctx.runtime.upsertContent({ ...found, enabled: cmd.enabled });
      touchedMaps.add(found.mapId);
    }
    if (prior.length) {
      ctx.runtime.pushUndo({
        at: Date.now(),
        kind: 'content.setEnabled',
        description: `${cmd.enabled ? 'disable' : 'enable'} ${prior.length} item(s) again`,
        run: (runtime) => {
          for (const p of prior) {
            const current = runtime.mapStates.get(p.content.mapId)?.contents.get(p.content.id);
            if (current) runtime.upsertContent({ ...current, enabled: p.enabled });
          }
        },
      });
      // Newly-enabled content may open clues immediately.
      if (cmd.enabled) {
        for (const mapId of touchedMaps) {
          deliverDiscoveries(ctx, evaluateKnowledge(ctx.runtime, mapId));
        }
      }
    }
  }) as Handler,

  'content.setCompleted': ((
    cmd: Extract<ClientCommand, { kind: 'content.setCompleted' }>,
    ctx: Ctx,
  ) => {
    requireDm(ctx);
    const prior: { mapId: string; id: string; completed: boolean }[] = [];
    for (const id of cmd.contentIds) {
      for (const rt of ctx.runtime.mapStates.values()) {
        const c = rt.contents.get(id);
        if (!c) continue;
        if (c.completed !== cmd.completed) {
          prior.push({ mapId: c.mapId, id: c.id, completed: c.completed });
          ctx.runtime.upsertContent({ ...c, completed: cmd.completed });
        }
        break;
      }
    }
    if (prior.length) {
      ctx.runtime.pushUndo({
        at: Date.now(),
        kind: 'content.setCompleted',
        description: `${cmd.completed ? 'unmark' : 'mark'} ${prior.length} item(s) complete again`,
        run: (runtime) => {
          for (const p of prior) {
            const current = runtime.mapStates.get(p.mapId)?.contents.get(p.id);
            if (current) runtime.upsertContent({ ...current, completed: p.completed });
          }
        },
      });
    }
  }) as Handler,

  'content.setQuest': ((cmd: Extract<ClientCommand, { kind: 'content.setQuest' }>, ctx: Ctx) => {
    requireDm(ctx);
    for (const id of cmd.contentIds) {
      for (const rt of ctx.runtime.mapStates.values()) {
        const c = rt.contents.get(id);
        if (c) {
          ctx.runtime.upsertContent({ ...c, quest: cmd.quest });
          break;
        }
      }
    }
  }) as Handler,

  'content.move': ((cmd: Extract<ClientCommand, { kind: 'content.move' }>, ctx: Ctx) => {
    requireDm(ctx);
    let found: Content | null = null;
    for (const rt of ctx.runtime.mapStates.values()) {
      const c = rt.contents.get(cmd.contentId);
      if (c) {
        found = c;
        break;
      }
    }
    if (!found) throw new Error('Content not found');
    const prev = { ...found };
    ctx.runtime.upsertContent({ ...found, q: cmd.q, r: cmd.r });
    ctx.runtime.pushUndo({
      at: Date.now(),
      kind: 'content.move',
      description: `move "${found.title}" back`,
      run: (runtime) => runtime.upsertContent(prev),
    });
    deliverDiscoveries(ctx, evaluateKnowledge(ctx.runtime, found.mapId));
  }) as Handler,

  /**
   * Region brush strokes (issue #108): a delta on one content item's
   * footprint. Add/remove merge into the stored area by hex key, the anchor
   * is never stored (it's an implicit member, and removing it is a no-op),
   * and growing a footprint re-runs the knowledge engine — a party standing
   * where the region just spread has now "entered" it.
   */
  'content.area': ((cmd: Extract<ClientCommand, { kind: 'content.area' }>, ctx: Ctx) => {
    requireDm(ctx);
    let found: Content | null = null;
    for (const rt of ctx.runtime.mapStates.values()) {
      const c = rt.contents.get(cmd.contentId);
      if (c) {
        found = c;
        break;
      }
    }
    if (!found) throw new Error('Content not found');
    const anchorKey = hexKey(found.q, found.r);
    const cells = new Map<string, { q: number; r: number }>();
    for (const cell of found.area) cells.set(hexKey(cell.q, cell.r), { q: cell.q, r: cell.r });
    for (const cell of cmd.add ?? []) {
      const key = hexKey(cell.q, cell.r);
      if (key === anchorKey) continue; // the anchor is always a member
      cells.set(key, { q: cell.q, r: cell.r });
    }
    for (const cell of cmd.remove ?? []) cells.delete(hexKey(cell.q, cell.r));
    const area = [...cells.values()];
    const priorArea = found.area;
    if (
      area.length === priorArea.length &&
      area.every((c, i) => {
        const p = priorArea[i];
        return p && p.q === c.q && p.r === c.r;
      })
    ) {
      return; // stroke changed nothing (repainting hexes already in the area)
    }
    const mapId = found.mapId;
    const title = found.title;
    ctx.runtime.upsertContent({ ...found, area });
    // One drag is one undo. A stroke flushes several times on its way across
    // the map, so consecutive deltas on the same region within a short window
    // merge — keeping the EARLIEST area, the one the drag started from.
    const now = Date.now();
    const top = ctx.runtime.undoStack[ctx.runtime.undoStack.length - 1];
    if (
      top &&
      top.kind === 'content.area' &&
      top.mapId === mapId &&
      now - top.at < 3000 &&
      top.restore?.has(cmd.contentId)
    ) {
      top.at = now;
    } else {
      const restore = new Map<string, unknown>([[cmd.contentId, priorArea]]);
      ctx.runtime.pushUndo({
        at: now,
        kind: 'content.area',
        mapId,
        description: `restore the area of "${title}"`,
        restore,
        run: (runtime) => {
          for (const [contentId, priorCells] of restore) {
            const current = runtime.mapStates.get(mapId)?.contents.get(contentId);
            if (current) {
              runtime.upsertContent({ ...current, area: priorCells as { q: number; r: number }[] });
            }
          }
        },
      });
    }
    // A grown footprint can open entering-the-region gates for whoever is
    // already standing there; a shrunk one costs nothing to re-evaluate.
    deliverDiscoveries(ctx, evaluateKnowledge(ctx.runtime, found.mapId));
  }) as Handler,

  /**
   * Terrain fill across a region's footprint (issue #113). The overlap policy
   * is the interesting part: with `skipOtherRegions` (the default) a hex that
   * also belongs to another region's footprint keeps its terrain, so filling
   * "The Greenwood" never repaints the villages inside it. Only real regions
   * block — a plain single-hex pin has no area, and a landmark sitting in the
   * woods should be painted with the woods.
   *
   * Undo rides the shared terrain mechanism, so a fill merges with adjacent
   * brush strokes exactly like another stroke would.
   */
  'content.applyTerrain': ((
    cmd: Extract<ClientCommand, { kind: 'content.applyTerrain' }>,
    ctx: Ctx,
  ) => {
    requireDm(ctx);
    let found: Content | null = null;
    for (const rt of ctx.runtime.mapStates.values()) {
      const c = rt.contents.get(cmd.contentId);
      if (c) {
        found = c;
        break;
      }
    }
    if (!found) throw new Error('Content not found');
    const skip = cmd.skipOtherRegions ?? true;
    const footprint = contentCells(found);
    const blocked = new Set<string>();
    if (skip) {
      for (const other of ctx.runtime.requireMap(found.mapId).contents.values()) {
        if (other.id === found.id || other.area.length === 0) continue;
        for (const cell of contentCells(other)) blocked.add(hexKey(cell.q, cell.r));
      }
    }
    const target = footprint.filter((c) => !blocked.has(hexKey(c.q, c.r)));
    const skipped = footprint.length - target.length;
    const changed = ctx.runtime.paintTerrain(found.mapId, target, cmd.terrain);
    recordCellUndo(ctx, 'terrain', found.mapId, changed);
    const what = cmd.terrain === null ? 'Erased terrain' : `Painted ${cmd.terrain}`;
    const entry = ctx.runtime.appendLog(
      'note',
      `${what} across ${found.title} — ${target.length} hex${target.length === 1 ? '' : 'es'}` +
        (skipped > 0 ? ` (${skipped} skipped in other regions)` : ''),
      'dm',
      { contentId: found.id },
    );
    notifyLog(ctx, entry);
  }) as Handler,

  /**
   * Mark every crossing of a region's border (terrain difficulty): the canyon
   * whose walls are hard to climb is one apply here, and the gentle slope
   * out of it one click with the edge tool afterwards. `side` picks the
   * outward edges (leaving), their reverses (entering), or both; the result
   * is plain edge data, so the region can be reshaped later without the
   * marks following it — rerun the apply, as with `content.applyTerrain`.
   */
  'content.applyEdges': ((
    cmd: Extract<ClientCommand, { kind: 'content.applyEdges' }>,
    ctx: Ctx,
  ) => {
    requireDm(ctx);
    let found: Content | null = null;
    for (const rt of ctx.runtime.mapStates.values()) {
      const c = rt.contents.get(cmd.contentId);
      if (c) {
        found = c;
        break;
      }
    }
    if (!found) throw new Error('Content not found');
    const outward = boundaryEdges(contentCells(found));
    const edges: { q: number; r: number; dir: number }[] = [];
    if (cmd.side !== 'entering') edges.push(...outward);
    if (cmd.side !== 'leaving') edges.push(...outward.map((e) => reverseEdge(e)));
    const changed = ctx.runtime.setEdges(
      found.mapId,
      edges.map((e) => ({ ...e, difficulty: cmd.difficulty })),
    );
    recordEdgeUndo(ctx, found.mapId, changed);
    const what =
      cmd.difficulty === null
        ? 'Cleared'
        : `Marked ${EDGE_DIFFICULTY_LABELS[cmd.difficulty].toLowerCase()}`;
    const which = cmd.side === 'both' ? 'the border of' : cmd.side;
    const entry = ctx.runtime.appendLog(
      'note',
      `${what} ${which} ${found.title} — ${edges.length} edge${edges.length === 1 ? '' : 's'}` +
        (changed.length !== edges.length ? ` (${changed.length} changed)` : ''),
      'dm',
      { contentId: found.id },
    );
    notifyLog(ctx, entry);
  }) as Handler,

  'view.map': ((_cmd: Extract<ClientCommand, { kind: 'view.map' }>, _ctx: Ctx) => {
    // Handled at the connection layer (per-connection state); never dispatched.
    throw new Error('view.map is connection-scoped');
  }) as Handler,

  'trail.upsert': ((cmd: Extract<ClientCommand, { kind: 'trail.upsert' }>, ctx: Ctx) => {
    requireDm(ctx);
    const prior = cmd.trail.id ? ctx.runtime.findTrail(cmd.trail.id) : null;
    const kind = cmd.trail.kind ?? 'tracks';
    const trail = {
      ...cmd.trail,
      id: cmd.trail.id ?? nanoid(10),
      kind,
      fade: prior?.fade ?? null,
      moverId: prior?.moverId ?? null,
      // Secret is a road's property (#197); tracks are hidden by nature.
      secret: kind === 'road' && (cmd.trail.secret ?? prior?.secret ?? false),
      // An omitted list keeps the notes; a note without an id is new.
      notes: cmd.trail.notes
        ? cmd.trail.notes.map((n) => ({ ...n, id: n.id ?? nanoid(8) }))
        : (prior?.notes ?? []),
    };
    if (!ctx.runtime.maps.has(trail.mapId)) throw new Error('Map not found');
    ctx.runtime.upsertTrail(trail);
    deliverTrailFinds(ctx, evaluateTrails(ctx.runtime, trail.mapId));
  }) as Handler,

  'trail.delete': ((cmd: Extract<ClientCommand, { kind: 'trail.delete' }>, ctx: Ctx) => {
    requireDm(ctx);
    const trail = ctx.runtime.findTrail(cmd.trailId);
    if (trail) ctx.runtime.deleteTrail(trail.mapId, cmd.trailId);
  }) as Handler,

  'clues.generateSettlements': ((
    cmd: Extract<ClientCommand, { kind: 'clues.generateSettlements' }>,
    ctx: Ctx,
  ) => {
    requireDm(ctx);
    const touched = generateSettlementClues(ctx.runtime, cmd.mapId);
    if (touched.length) {
      ctx.runtime.pushUndo({
        at: Date.now(),
        kind: 'clues.generate',
        description: `remove generated clues from ${touched.length} settlement(s)`,
        run: (runtime) => {
          for (const t of touched) {
            const current = runtime.mapStates.get(cmd.mapId)?.contents.get(t.content.id);
            if (current) runtime.upsertContent({ ...current, clues: t.priorClues });
          }
        },
      });
      deliverDiscoveries(ctx, evaluateKnowledge(ctx.runtime, cmd.mapId));
    }
    const entry = ctx.runtime.appendLog(
      'note',
      `Generated sensory clues for ${touched.length} settlement(s).`,
      'dm',
    );
    notifyLog(ctx, entry);
  }) as Handler,

  'content.delete': ((cmd: Extract<ClientCommand, { kind: 'content.delete' }>, ctx: Ctx) => {
    requireDm(ctx);
    const removed = ctx.runtime.deleteContent(cmd.contentId);
    if (removed) {
      ctx.runtime.pushUndo({
        at: Date.now(),
        kind: 'content.delete',
        description: `restore "${removed.title}"`,
        run: (runtime) => runtime.upsertContent(removed),
      });
    }
  }) as Handler,

  'clue.reveal': ((cmd: Extract<ClientCommand, { kind: 'clue.reveal' }>, ctx: Ctx) => {
    requireDm(ctx);
    const content = ctx.runtime.findContentByClue(cmd.clueId);
    if (!content) throw new Error('Clue not found');
    const clue = content.clues.find((c) => c.id === cmd.clueId)!;
    const targets = cmd.characterIds.length ? cmd.characterIds : [...ctx.runtime.characters.keys()];
    const created: NewDiscovery[] = [];
    for (const characterId of targets) {
      const character = ctx.runtime.characters.get(characterId);
      if (!character || ctx.runtime.hasDiscovery(cmd.clueId, characterId)) continue;
      const discovery = {
        id: nanoid(12),
        clueId: cmd.clueId,
        characterId,
        at: Date.now(),
        how: { kind: 'manual' as const },
        direction: clueDirectionFor(ctx, clue, content, characterId),
        distance: clueDistanceFor(ctx, clue, content, characterId),
        // A deliberate DM reveal locates unless the clue is info-only.
        locates: clue.revealsLocation,
      };
      if (ctx.runtime.addDiscovery(discovery)) {
        created.push({
          discovery,
          contentId: content.id,
          contentTitle: content.title,
          clueText: clue.text,
          characterName: character.name,
        });
      }
    }
    deliverDiscoveries(ctx, created);
  }) as Handler,

  'discovery.revoke': ((cmd: Extract<ClientCommand, { kind: 'discovery.revoke' }>, ctx: Ctx) => {
    requireDm(ctx);
    ctx.runtime.revokeDiscovery(cmd.discoveryId);
  }) as Handler,

  'clue.share': ((cmd: Extract<ClientCommand, { kind: 'clue.share' }>, ctx: Ctx) => {
    const characterId = ctx.seat.characterId;
    if (!characterId) throw new Error('Claim a character first');
    const content = ctx.runtime.findContentByClue(cmd.clueId);
    if (!content) throw new Error('Clue not found');
    const clue = content.clues.find((c) => c.id === cmd.clueId)!;
    const mine = [...ctx.runtime.discoveries.values()].find(
      (d) => d.clueId === cmd.clueId && d.characterId === characterId,
    );
    if (!mine) throw new Error('You can only share clues your character has discovered');
    const sharer = ctx.runtime.characters.get(characterId);
    let shared = 0;
    for (const other of ctx.runtime.characters.values()) {
      if (other.id === characterId) continue;
      const added = ctx.runtime.addDiscovery({
        id: nanoid(12),
        clueId: cmd.clueId,
        characterId: other.id,
        at: Date.now(),
        how: { kind: 'shared', fromCharacterId: characterId },
        // Passing on the knowledge passes on what the sharer knew of it.
        direction: mine.direction,
        distance: mine.distance ?? null,
        locates: mine.locates,
      });
      if (added) shared++;
    }
    const entry = ctx.runtime.appendLog(
      'share',
      `${sharer?.name ?? 'Someone'} shared with the party: ${withDistance(withDirection(clue.text, mine.direction), mine.distance)}`,
      'all',
      {
        clueId: cmd.clueId,
        contentId: content.id,
        fromCharacterId: characterId,
        newlyShared: shared,
      },
    );
    notifyLog(ctx, entry);
  }) as Handler,

  // -- checks ----------------------------------------------------------------
  'check.roll': ((cmd: Extract<ClientCommand, { kind: 'check.roll' }>, ctx: Ctx) => {
    const settings = ctx.runtime.campaign.settings;
    const dmRoll = ctx.seat.role === 'dm';
    let targets = cmd.characterIds;
    if (!dmRoll) {
      // Players roll for their own character only.
      if (!ctx.seat.characterId) throw new Error('Claim a character first');
      targets = [ctx.seat.characterId];
    }
    const mapId = cmd.mapId ?? ctx.runtime.campaign.activeMapId;
    const rt = mapId ? ctx.runtime.mapStates.get(mapId) : null;
    const map = mapId ? ctx.runtime.maps.get(mapId) : null;
    if (!targets.length) {
      targets = rt
        ? [...rt.tokens.values()]
            .filter((t) => t.kind === 'pc' && t.characterId)
            .map((t) => t.characterId!)
        : [];
    }
    // "Proficient only" (issue #129): a DM group roll can skip the
    // characters who never trained the skill.
    if (cmd.proficientOnly) {
      targets = targets.filter((id) =>
        ctx.runtime.characters.get(id)?.proficiencies.includes(cmd.skill),
      );
      if (!targets.length) throw new Error(`Nobody here is proficient in ${cmd.skill}`);
    }
    const extras = cmd.extras ?? [];
    const advantage = cmd.advantage ?? 'none';
    // Where each character stands, so a sheet roll is still "a roll made
    // here" in the hex's history (issue #129).
    const positions = new Map<string, { q: number; r: number }>();
    if (rt) {
      for (const t of rt.tokens.values()) {
        if (t.kind === 'pc' && t.characterId) positions.set(t.characterId, { q: t.q, r: t.r });
      }
    }
    // A character's FIRST roll of a skill on a hex is the one that counts for
    // clues (issue #107). Rolling again is allowed (issue #129) — the table
    // often just needs dice — but a re-roll is dice only: no attempt row, no
    // gate evaluation, and the log says so. The DM's rolls always count.
    const counting = new Set<string>();
    if (cmd.hex && cmd.mapId) {
      for (const characterId of targets) {
        const prior = ctx.runtime.findSearchAttempt(
          cmd.mapId,
          cmd.hex.q,
          cmd.hex.r,
          characterId,
          cmd.skill,
        );
        if (!prior || dmRoll) counting.add(characterId);
      }
    }
    const results = targets
      .map((characterId) => {
        const character = ctx.runtime.characters.get(characterId);
        if (!character) return null;
        const modifier = character.skills[cmd.skill] ?? 0;
        const r = rollCheck({ modifier, extras, advantage }, ctx.rng);
        return {
          characterId,
          name: character.name,
          roll: r.roll,
          modifier,
          total: r.total,
          detail: r.detail,
          success: cmd.dc !== null ? r.total >= cmd.dc : null,
          hex: positions.get(characterId) ?? null,
          counts: cmd.hex ? counting.has(characterId) : true,
        };
      })
      .filter((r) => r !== null);
    // Hex-targeted search: the roll is compared against the clue gates of
    // content on that hex (see applySearchRoll).
    let found = 0;
    let pending = 0;
    if (cmd.hex && cmd.mapId && rt && map) {
      const outcome = applySearchRoll(
        ctx,
        { mapId: cmd.mapId, hex: cmd.hex, skill: cmd.skill, dmRoll },
        results,
      );
      found = outcome.found;
      pending = outcome.pending;
    }
    const summary = results
      .map(
        (r) =>
          `${r.name}: ${r.total} (${formatCheck(r)})${
            r.success === null ? '' : r.success ? ' ✓' : ' ✗'
          }${cmd.hex && !r.counts ? ' · re-roll' : ''}`,
      )
      .join(' · ');
    const where = cmd.hex ? ` on hex ${cmd.hex.q},${cmd.hex.r}` : '';
    const trimmings = [
      advantage !== 'none' ? advantage : null,
      ...extras.map(
        (x) =>
          `${x.sign < 0 ? '−' : '+'}${x.sides ? `${x.amount}d${x.sides}` : x.amount}${x.label ? ` ${x.label}` : ''}`,
      ),
    ].filter(Boolean);
    const headline = `${capitalize(cmd.skill)}${cmd.dc !== null ? ` DC ${cmd.dc}` : ''}${where}${
      trimmings.length ? ` [${trimmings.join(', ')}]` : ''
    }: ${summary || 'no targets'}`;
    const rolled = new Set(results.map((r) => r.characterId));
    const ownerSeats = [...ctx.runtime.seats.values()]
      .filter((s) => s.characterId && rolled.has(s.characterId))
      .map((s) => s.id);
    // Sheet rolls carry the hex the character stood on, so a hex's history
    // (issue #129) lists them alongside searches.
    const sameHex =
      results.length > 0 &&
      results.every(
        (r) =>
          r.hex &&
          results[0]!.hex &&
          r.hex.q === results[0]!.hex.q &&
          r.hex.r === results[0]!.hex.r,
      )
        ? results[0]!.hex
        : null;
    const data = {
      skill: cmd.skill,
      dc: cmd.dc,
      results,
      hex: cmd.hex ?? sameHex,
      mapId: mapId ?? null,
      search: cmd.hex !== null,
      advantage,
      extras,
    };
    // A player's own visibility: 'all' means "the table, per the campaign's
    // roll-visibility setting"; a secret roll goes to their seat and the DM.
    const playerVisibility = cmd.secret ? ctx.seat.id : 'all';
    const notifyPlayers = (entry: LogEntry) => {
      if (entry.visibility === 'all' && settings.rollVisibility === 'all') {
        notifyLog(ctx, entry);
      } else if (entry.visibility === 'all') {
        // A character's rolls are theirs alone: notify only the seats owning
        // a character that rolled (the snapshot filter applies the same rule).
        ctx.hub.sendTo(
          ctx.runtime,
          { type: 'event', kind: 'log.appended', entry },
          { dm: true, seatIds: ownerSeats },
        );
      } else {
        notifyLog(ctx, entry);
      }
    };

    // A player's hex search gets TWO entries (issue #107). The outcome string
    // is baked into `text`, and one row cannot say different things to
    // different readers — so the DM's row carries the full accounting (what
    // opened, what is waiting on them) and the player's row says only that
    // the DM will narrate. Counts of found/not-found never reach a player:
    // "nothing new found" is itself information about the hex.
    if (!dmRoll && cmd.hex) {
      const counted = results.some((r) => r.counts);
      const dmOutcome = [
        found ? `${found} clue(s) uncovered` : null,
        pending ? `${pending} awaiting your approval` : null,
        !counted ? 'a re-roll — the first roll here is the one that counts' : null,
      ]
        .filter(Boolean)
        .join(', ');
      const dmEntry = ctx.runtime.appendLog(
        'check',
        `${headline} — ${dmOutcome || 'nothing found'}`,
        'dm',
        {
          ...data,
          pending,
        },
      );
      ctx.hub.sendTo(
        ctx.runtime,
        { type: 'event', kind: 'log.appended', entry: dmEntry },
        { dm: true },
      );
      const playerEntry = ctx.runtime.appendLog(
        'check',
        `${headline} — ${counted ? 'the DM will describe what you find' : 're-rolled for the table; your first roll here is the one that counts'}`,
        playerVisibility,
        data,
      );
      notifyPlayers(playerEntry);
      return;
    }

    const outcome = cmd.hex
      ? found
        ? ` — ${found} clue(s) uncovered`
        : ' — nothing new found'
      : '';
    const entry = ctx.runtime.appendLog(
      'check',
      `${headline}${outcome}`,
      dmRoll ? 'dm' : playerVisibility,
      data,
    );
    notifyPlayers(entry);
  }) as Handler,

  /**
   * The DM's call on pending search results (issue #107). Approving runs them
   * through the normal discovery path — same toast, same log lines, same
   * senses — so an approved find is indistinguishable from an instant one.
   */
  'search.resolve': ((cmd: Extract<ClientCommand, { kind: 'search.resolve' }>, ctx: Ctx) => {
    requireDm(ctx);
    const created: NewDiscovery[] = [];
    let withheld = 0;
    let hex: { q: number; r: number } | null = null;
    for (const pendingId of cmd.pendingIds) {
      const pending = ctx.runtime.pendingReveals.get(pendingId);
      if (!pending) continue;
      const attempt = ctx.runtime.getSearchAttempt(pending.attemptId);
      if (attempt) hex = { q: attempt.q, r: attempt.r };
      if (!cmd.approve) {
        ctx.runtime.deletePendingReveal(pendingId);
        withheld++;
        continue;
      }
      const content = ctx.runtime.findContentByClue(pending.clueId);
      const clue = content?.clues.find((c) => c.id === pending.clueId);
      // The clue went away under the DM's feet: drop the stale row.
      if (!content || !clue) {
        ctx.runtime.deletePendingReveal(pendingId);
        continue;
      }
      const character = ctx.runtime.characters.get(pending.characterId);
      const discovery = {
        id: nanoid(12),
        clueId: pending.clueId,
        characterId: pending.characterId,
        at: Date.now(),
        how: {
          kind: 'roll' as const,
          skill: attempt?.skill ?? 'search',
          roll: pending.roll,
          modifier: pending.modifier,
          total: pending.total,
          dc: clue.gate.kind === 'skill' ? clue.gate.dc : 0,
        },
        direction: pending.direction,
        distance: pending.distance ?? null,
        locates: pending.locates,
      };
      // addDiscovery consumes the pending row itself; the explicit delete
      // covers the already-known case, where it returns false.
      if (ctx.runtime.addDiscovery(discovery)) {
        created.push({
          discovery,
          contentId: content.id,
          contentTitle: content.title,
          clueText: clue.text,
          characterName: character?.name ?? 'Someone',
        });
      }
      ctx.runtime.deletePendingReveal(pendingId);
    }
    deliverDiscoveries(ctx, created);
    if (withheld > 0) {
      const where = hex ? ` at hex ${hex.q},${hex.r}` : '';
      notifyLog(
        ctx,
        ctx.runtime.appendLog('check', `Withheld ${withheld} result(s)${where}`, 'dm', {}),
      );
    }
  }) as Handler,

  /** Let a character search this hex with this skill again (issue #107). */
  'search.clearAttempt': ((
    cmd: Extract<ClientCommand, { kind: 'search.clearAttempt' }>,
    ctx: Ctx,
  ) => {
    requireDm(ctx);
    const attempt = ctx.runtime.deleteSearchAttempt(cmd.attemptId);
    if (!attempt) throw new Error('That search attempt is already gone');
    const name = ctx.runtime.characters.get(attempt.characterId)?.name ?? 'Someone';
    notifyLog(
      ctx,
      ctx.runtime.appendLog(
        'check',
        `${name} may search hex ${attempt.q},${attempt.r} with ${attempt.skill} again`,
        'dm',
        {},
      ),
    );
  }) as Handler,

  // -- encounters ------------------------------------------------------------
  'encounter.roll': ((cmd: Extract<ClientCommand, { kind: 'encounter.roll' }>, ctx: Ctx) => {
    requireDm(ctx);
    const result = rollEncounter(
      ctx.runtime,
      { mapId: cmd.mapId, q: cmd.q, r: cmd.r, tableId: cmd.tableId, skipCheck: cmd.skipCheck },
      ctx.rng,
    );
    const entry = ctx.runtime.appendLog('encounter', result.summary, 'dm', {
      triggered: result.triggered,
      terrain: result.terrain,
      tableId: result.table?.id ?? null,
      entryText: result.entryText,
      checkRoll: result.checkRoll as unknown as Record<string, unknown> | null,
      tableRoll: result.tableRoll as unknown as Record<string, unknown> | null,
      quantityRoll: result.quantityRoll as unknown as Record<string, unknown> | null,
    });
    notifyLog(ctx, entry);
  }) as Handler,

  'encounterTable.upsert': ((
    cmd: Extract<ClientCommand, { kind: 'encounterTable.upsert' }>,
    ctx: Ctx,
  ) => {
    requireDm(ctx);
    ctx.runtime.upsertEncounterTable({
      ...cmd.table,
      id: cmd.table.id ?? nanoid(10),
      enabled: cmd.table.enabled ?? true,
    });
  }) as Handler,

  'encounterTable.delete': ((
    cmd: Extract<ClientCommand, { kind: 'encounterTable.delete' }>,
    ctx: Ctx,
  ) => {
    requireDm(ctx);
    ctx.runtime.deleteEncounterTable(cmd.tableId);
  }) as Handler,

  // -- campaign clock --------------------------------------------------------
  'time.advance': ((cmd: Extract<ClientCommand, { kind: 'time.advance' }>, ctx: Ctx) => {
    requireDm(ctx);
    const before = ctx.runtime.campaign.time.minutes;
    const time = ctx.runtime.advanceTime(cmd.minutes);
    let text = `Time advances ${formatDuration(cmd.minutes)}`;
    if (cmd.note) text += ` (${cmd.note})`;
    text += ` — ${campaignClock(ctx, time.minutes)}`;
    if (time.partyHex) {
      text += ` at ${hexLocationLabel(ctx.runtime, time.partyHex)}`;
    }
    const entry = ctx.runtime.appendLog('time', text, 'all', {
      minutes: time.minutes,
      advancedBy: cmd.minutes,
      note: cmd.note ?? null,
    });
    notifyLog(ctx, entry);
    logDailyWeather(ctx, before);
    // Travellers on a route keep walking while the clock runs. Their move is
    // undoable together with the time it took.
    const logBefore = new Set(ctx.runtime.log.map((e) => e.id));
    const discoveriesBefore = new Set(ctx.runtime.discoveries.keys());
    const trailFindsBefore = new Set(ctx.runtime.trailDiscoveries.keys());
    const restoreTrailNotes = snapshotTrailNotes(ctx.runtime);
    const tick = runTravellers(ctx, before, time.minutes);
    if (tick.moves.length || tick.prunes.length) {
      const newLog = ctx.runtime.log.filter((e) => !logBefore.has(e.id)).map((e) => e.id);
      const newDiscoveries = [...ctx.runtime.discoveries.keys()].filter((id) => !discoveriesBefore.has(id));
      const newTrailFinds = [...ctx.runtime.trailDiscoveries.keys()].filter((id) => !trailFindsBefore.has(id));
      const timeBefore = before;
      const n = tick.moves.length;
      ctx.runtime.pushUndo({
        at: Date.now(),
        kind: 'time.advance',
        description: `rewind ${formatDuration(cmd.minutes)} and move ${n} traveller${n === 1 ? '' : 's'} back`,
        run: (rt) => {
          rt.setTime(timeBefore);
          for (const id of newDiscoveries) rt.revokeDiscovery(id);
          for (const id of newTrailFinds) rt.deleteTrailDiscovery(id);
          restoreTrailNotes(rt);
          restoreTravellers(rt, tick);
          rt.deleteLogEntries(newLog);
        },
      });
    }
  }) as Handler,

  'time.set': ((cmd: Extract<ClientCommand, { kind: 'time.set' }>, ctx: Ctx) => {
    requireDm(ctx);
    const time = ctx.runtime.setTime(cmd.minutes);
    // Deliberately no weather reroll: `time.set` is bookkeeping (fixing a
    // mistyped advance), and it can move the clock backwards. The DM can force
    // a fresh sky with `weather.roll`.
    const entry = ctx.runtime.appendLog(
      'time',
      `Clock set to ${campaignClock(ctx, time.minutes)}`,
      'dm',
      { minutes: time.minutes },
    );
    notifyLog(ctx, entry);
  }) as Handler,

  'weather.roll': ((_cmd: Extract<ClientCommand, { kind: 'weather.roll' }>, ctx: Ctx) => {
    requireDm(ctx);
    const weather = setWeather(ctx.runtime, ctx.rng);
    const entry = ctx.runtime.appendLog('weather', weatherLogText(weather), 'all', {
      text: weather.text,
      icon: weather.icon,
      minutes: weather.rolledAtMinutes,
      forced: true,
    });
    notifyLog(ctx, entry);
  }) as Handler,

  'time.config': ((cmd: Extract<ClientCommand, { kind: 'time.config' }>, ctx: Ctx) => {
    requireDm(ctx);
    const patch: Parameters<CampaignRuntime['updateTime']>[0] = {};
    if (cmd.travelMode !== undefined) patch.travelMode = cmd.travelMode;
    if (cmd.pace !== undefined) patch.pace = cmd.pace;
    ctx.runtime.updateTime(patch);
  }) as Handler,

  // -- undo ------------------------------------------------------------------
  undo: ((cmd: Extract<ClientCommand, { kind: 'undo' }>, ctx: Ctx) => {
    requireDm(ctx);
    if (!ctx.runtime.undoStack.length) throw new Error('Nothing to undo');
    // "Rewind to before that change": pop entries newest-first until the
    // chosen one has been reverted too (issue #127).
    const count = Math.min(cmd.count ?? 1, ctx.runtime.undoStack.length);
    for (let i = 0; i < count; i++) {
      const entry = ctx.runtime.undoStack.pop()!;
      entry.run(ctx.runtime);
      // A reverted move snaps tokens and the clock back for everyone, so the
      // players get told why; edits to DM-only layers stay DM-only.
      const log = ctx.runtime.appendLog(
        'undo',
        `Undid: ${entry.description}`,
        entry.kind === 'token.move' ? 'all' : 'dm',
      );
      notifyLog(ctx, log);
    }
  }) as Handler,

  // -- narration -------------------------------------------------------------
  narrate: ((cmd: Extract<ClientCommand, { kind: 'narrate' }>, ctx: Ctx) => {
    requireDm(ctx);
    if (cmd.seatIds.length === 0) {
      const entry = ctx.runtime.appendLog('narration', cmd.text, 'all');
      notifyLog(ctx, entry);
    } else {
      for (const seatId of cmd.seatIds) {
        const entry = ctx.runtime.appendLog('narration', cmd.text, seatId);
        notifyLog(ctx, entry);
      }
    }
  }) as Handler,

  // -- D&D Beyond game log (issue #146) ---------------------------------------
  'ddb.connect': ((_cmd: Extract<ClientCommand, { kind: 'ddb.connect' }>, ctx: Ctx) => {
    requireDm(ctx);
    if (!DDB_GAMELOG)
      throw new Error('D&D Beyond import is disabled on this instance (DDB_GAMELOG)');
    if (!ctx.runtime.getSecret('ddbCobalt')) throw new Error('Paste the D&D Beyond cookie first');
    if (!ctx.runtime.campaign.settings.ddbGameLog.campaignId) {
      throw new Error('Pick the D&D Beyond campaign first');
    }
    ctx.runtime.updateCampaign({ settings: { ddbGameLog: { enabled: true } } });
    startConnector(ctx.runtime, ctx.hub);
  }) as Handler,

  'ddb.disconnect': ((_cmd: Extract<ClientCommand, { kind: 'ddb.disconnect' }>, ctx: Ctx) => {
    requireDm(ctx);
    ctx.runtime.updateCampaign({ settings: { ddbGameLog: { enabled: false } } });
    stopConnector(ctx.runtime, 'stopped by the DM');
  }) as Handler,

  // -- sessions (issue #78) ---------------------------------------------------
  'session.mark': ((cmd: Extract<ClientCommand, { kind: 'session.mark' }>, ctx: Ctx) => {
    requireDm(ctx);
    const atMinutes = ctx.runtime.campaign.time.minutes;
    const label = cmd.action === 'start' ? 'Session started' : 'Session ended';
    const entry = ctx.runtime.appendLog(
      'session',
      `${label} — ${campaignClock(ctx, atMinutes)}`,
      'all',
      {
        action: cmd.action,
        atMinutes,
      },
    );
    notifyLog(ctx, entry);
  }) as Handler,
};

/**
 * Clock readout for a log line, named by the campaign's calendar when it has
 * one ("Marpenoth 12, 1492 DR, 6:40 PM") and by day number otherwise.
 */
function campaignClock(ctx: Ctx, minutes: number): string {
  return formatCalendarClock(minutes, ctx.runtime.campaign.settings.calendar);
}

/**
 * Weather hook for every clock advance: reroll when the advance crossed into a
 * new day (or seeded the very first sky) and log it for everyone. Call after
 * the clock has moved, with the reading from before it did.
 */
function logDailyWeather(ctx: Ctx, beforeMinutes: number): void {
  const weather = rerollWeatherForNewDay(ctx.runtime, beforeMinutes, ctx.rng);
  if (!weather) return;
  const entry = ctx.runtime.appendLog('weather', weatherLogText(weather), 'all', {
    text: weather.text,
    icon: weather.icon,
    minutes: weather.rolledAtMinutes,
    forced: false,
  });
  notifyLog(ctx, entry);
}

/**
 * A human-readable label for a party-hex reference: the title of enabled
 * content sitting on that hex (a town, a dungeon), or a bare hex coordinate.
 */
/**
 * Move every routed NPC for a clock advance and log the arrivals (DM only:
 * the DM decides what the party hears of a courier reaching a city).
 */
function runTravellers(
  ctx: Ctx,
  beforeMinutes: number,
  afterMinutes: number,
  walking: { tracks: PartyTrack[]; tokenIds: ReadonlySet<string> } | null = null,
): TravellerTick {
  const moves = advanceTravellers(ctx.runtime, beforeMinutes, afterMinutes, ctx.rng);
  const prunes = pruneTracks(ctx.runtime, afterMinutes);
  const meetings = reportMeetings(ctx, moves, beforeMinutes, afterMinutes, walking);
  for (const m of moves) {
    for (const enc of m.encounters) {
      const e = ctx.runtime.appendLog(
        'encounter',
        `${m.label} — check at hex ${enc.q},${enc.r}: ${enc.result.summary}`,
        'dm',
        {
          triggered: enc.result.triggered,
          terrain: enc.result.terrain,
          tableId: enc.result.table?.id ?? null,
          entryText: enc.result.entryText,
          checkRoll: enc.result.checkRoll as unknown as Record<string, unknown> | null,
          tableRoll: enc.result.tableRoll as unknown as Record<string, unknown> | null,
          quantityRoll: enc.result.quantityRoll as unknown as Record<string, unknown> | null,
          auto: true,
          traveller: true,
          tokenId: m.tokenId,
          q: enc.q,
          r: enc.r,
        },
      );
      notifyLog(ctx, e);
    }
    const where = hexLocationLabel(ctx.runtime, { mapId: m.mapId, q: m.to.q, r: m.to.r });
    if (m.delivered) {
      // Delivered (#200): the arrival line says what came in and where the
      // group's count now stands.
      const d = m.delivered;
      const entry = ctx.runtime.appendLog(
        'travel',
        `${m.label} arrives at ${where} and delivers ${describeCargo(d.cargo)}. ` +
          `${d.groupName} tally: ${formatAmount(d.tally.delivered)} delivered in ${d.tally.deliveredCount}` +
          (d.tally.lostCount ? `, ${formatAmount(d.tally.lost)} lost in ${d.tally.lostCount}` : ''),
        'dm',
        {
          tokenId: m.tokenId,
          mapId: m.mapId,
          from: m.from,
          to: m.to,
          arrived: true,
          traveller: true,
          delivered: true,
          groupId: d.groupId,
          cargo: d.cargo,
          tally: d.tally,
        },
      );
      notifyLog(ctx, entry);
      continue;
    }
    const text = m.crossed
      ? `${m.label} crosses onto the ${ctx.runtime.maps.get(m.crossed.mapId)?.name ?? 'next'} map`
      : m.looped
      ? `${m.label} completes a circuit and turns back along it, now at ${where}`
      : m.arrived
        ? `${m.label} arrives at ${where}`
        : `${m.label} travels on to ${where}`;
    const entry = ctx.runtime.appendLog('travel', text, 'dm', {
      tokenId: m.tokenId,
      mapId: m.mapId,
      from: m.from,
      to: m.to,
      arrived: m.arrived,
      traveller: true,
      ...(m.crossed ? { crossedTo: m.crossed.mapId } : {}),
    });
    notifyLog(ctx, entry);
  }
  // A mover that came closer (or its presence content, or fresh tracks) can
  // open gates for a party that never moved: re-run both engines for every
  // map something moved on.
  for (const mapId of new Set(moves.flatMap((m) => (m.crossed ? [m.mapId, m.crossed.mapId] : [m.mapId])))) {
    deliverDiscoveries(ctx, evaluateKnowledge(ctx.runtime, mapId));
    deliverTrailFinds(ctx, evaluateTrails(ctx.runtime, mapId));
  }
  return { moves, prunes, meetings };
}

/**
 * The party crossing paths with a mover (#199): for every meeting this tick,
 * roll surprise for both sides, stamp the mover, and tell the DM. Players are
 * told nothing and no token changes visibility: what the party sees is the
 * DM's call. `walking` is the party that moved this tick; every other PC
 * token stood where it is.
 */
function reportMeetings(
  ctx: Ctx,
  moves: TravellerMove[],
  beforeMinutes: number,
  afterMinutes: number,
  walking: { tracks: PartyTrack[]; tokenIds: ReadonlySet<string> } | null,
): NonNullable<TravellerTick['meetings']> {
  const runtime = ctx.runtime;
  if (!meetingGroups(runtime).size) return [];
  const tracks = [
    ...(walking?.tracks ?? []),
    ...standingTracks(runtime, beforeMinutes, afterMinutes, walking?.tokenIds),
  ];
  const stamped: NonNullable<TravellerTick['meetings']> = [];
  for (const m of findMeetings(runtime, tracks, moves, beforeMinutes, afterMinutes)) {
    const rolls = rollSurprise(runtime, tracks[m.track]!.characterIds, m.group, ctx.rng);
    const token = runtime.findToken(m.tokenId);
    if (token) {
      stamped.push({ tokenId: token.id, lastMetBefore: token.lastMet });
      runtime.updateToken(token.mapId, token.id, {
        lastMet: { at: m.at, mapId: m.mapId, q: m.q, r: m.r, surprise: rolls.surprise },
      });
    }
    const where = hexLocationLabel(runtime, { mapId: m.mapId, q: m.q, r: m.r });
    const who =
      rolls.surprise === 'both'
        ? 'Both sides are surprised'
        : rolls.surprise === 'party'
          ? 'The party is surprised'
          : rolls.surprise === 'mover'
            ? `${m.label} is surprised`
            : 'Neither side is surprised';
    const entry = runtime.appendLog(
      'encounter',
      `The party and ${m.label} meet at ${where} — ${campaignClock(ctx, m.at)}. ${who} ` +
        `(${m.label} Stealth ${rolls.moverStealth.total} against the party's passive Perception ${rolls.partyPassive}; ` +
        `party Stealth ${rolls.partyStealthTotal} against its passive Perception ${rolls.moverPassive}).`,
      'dm',
      {
        meeting: true,
        triggered: true,
        traveller: true,
        tokenId: m.tokenId,
        groupId: m.group.id,
        mapId: m.mapId,
        q: m.q,
        r: m.r,
        at: m.at,
        surprise: rolls.surprise,
        rolls: rolls as unknown as Record<string, unknown>,
      },
    );
    notifyLog(ctx, entry);
  }
  return stamped;
}

/**
 * Would the walking party meet a mover on the way (#199)? Runs the movers
 * over the planned span, reads the first meeting off their timed steps, and
 * puts everything back: nothing is committed and no dice are rolled. The real
 * tick then runs only as far as the party actually gets.
 */
function previewMeeting(ctx: Ctx, tracks: PartyTrack[], beforeMinutes: number, endMinutes: number): Meeting | null {
  const runtime = ctx.runtime;
  // A mover that only banked minutes leaves no move record to restore from.
  const credits: [string, number][] = [];
  for (const rt of runtime.mapStates.values()) {
    for (const t of rt.tokens.values()) {
      if (t.kind === 'npc' && t.route.length) credits.push([t.id, t.travelCredit]);
    }
  }
  const moves = advanceTravellers(runtime, beforeMinutes, endMinutes, null);
  const first = findMeetings(runtime, tracks, moves, beforeMinutes, endMinutes)[0] ?? null;
  restoreTravellers(runtime, { moves, prunes: [] });
  for (const [id, credit] of credits) {
    const t = runtime.findToken(id);
    if (t && t.travelCredit !== credit) runtime.updateToken(t.mapId, t.id, { travelCredit: credit });
  }
  return first;
}

/** "silver bars (500)" / "nothing of note" for delivery and interception lines. */
function describeCargo(cargo: { label: string; value: number } | null): string {
  if (!cargo || (!cargo.label && !cargo.value)) return 'nothing of note';
  if (!cargo.label) return `cargo worth ${formatAmount(cargo.value)}`;
  return cargo.value ? `${cargo.label} (${formatAmount(cargo.value)})` : cargo.label;
}

function formatAmount(n: number): string {
  return Number.isInteger(n) ? n.toLocaleString('en-US') : n.toLocaleString('en-US', { maximumFractionDigits: 2 });
}

/** "scouted 12 hexes, noticed 3 things" for report log lines. */
function summarizeJournal(journal: { kind: string }[]): string {
  const hexes = journal.filter((j) => j.kind === 'hex').length;
  const clues = journal.filter((j) => j.kind === 'clue').length;
  const parts: string[] = [];
  if (hexes) parts.push(`scouted ${hexes} hex${hexes === 1 ? '' : 'es'}`);
  if (clues) parts.push(`noticed ${clues} thing${clues === 1 ? '' : 's'}`);
  return parts.join(', ') || 'nothing to tell';
}

function hexLocationLabel(
  runtime: CampaignRuntime,
  hex: { mapId: string; q: number; r: number },
): string {
  const rt = runtime.mapStates.get(hex.mapId);
  if (rt) {
    for (const content of rt.contents.values()) {
      if (content.q === hex.q && content.r === hex.r && content.enabled) return content.title;
    }
  }
  return `hex ${hex.q},${hex.r}`;
}

/** Fog auto-reveal + knowledge evaluation after a PC token appears or moves. */
function afterPartyMoved(
  ctx: Ctx,
  mapId: string,
  token: Token,
  /** The hexes this token just travelled through, so a trail crossed on the way is noticed. */
  walked: HexCoord[] = [],
): FogDelta {
  const map = ctx.runtime.maps.get(mapId);
  if (!map) return [];
  let revealed: FogDelta = [];
  if (token.kind === 'pc') {
    revealed = applyAutoReveal(ctx.runtime, map);
  }
  if (token.characterId) {
    deliverDiscoveries(ctx, evaluateKnowledge(ctx.runtime, mapId, [token.characterId]));
    deliverTrailFinds(
      ctx,
      evaluateTrails(
        ctx.runtime,
        mapId,
        [token.characterId],
        walked.length ? new Map([[token.characterId, walked]]) : null,
      ),
    );
  }
  return revealed;
}

function deliverTrailFinds(ctx: Ctx, finds: TrailFind[]): void {
  for (const f of finds) {
    const { newCell, notes, ...found } = f;
    if (newCell) {
      ctx.hub.sendTo(ctx.runtime, { type: 'event', kind: 'trail.found', ...found }, { all: true });
    }
    if (!notes.length) continue;
    // What a character makes out about a trail is theirs (#197): a journal
    // line and a toast for their seat, and the same in the DM's feed.
    const trail = ctx.runtime.findTrail(f.trailId);
    const ownerSeats = [...ctx.runtime.seats.values()]
      .filter((s) => s.characterId === f.characterId && s.role !== 'dm')
      .map((s) => s.id);
    for (const text of notes) {
      const data = { trailId: f.trailId, characterId: f.characterId, q: f.q, r: f.r };
      ctx.runtime.appendLog(
        'discovery',
        `${f.characterName} made out about "${trail?.name ?? 'a trail'}" at ${f.q},${f.r}: ${text}`,
        'dm',
        data,
      );
      for (const seatId of ownerSeats) {
        ctx.runtime.appendLog('discovery', `${f.characterName} noticed: ${text}`, seatId, data);
      }
      ctx.hub.sendTo(
        ctx.runtime,
        {
          type: 'event',
          kind: 'trail.note',
          trailId: f.trailId,
          characterId: f.characterId,
          characterName: f.characterName,
          q: f.q,
          r: f.r,
          text,
          route: f.route,
        },
        { dm: true, seatIds: ownerSeats },
      );
    }
  }
}

/**
 * Undo support for trail notes (#197): notes are written onto discovery rows
 * that may predate the operation, so "delete the new rows" is not enough.
 * Call before; the returned function puts back every row whose list changed.
 */
function snapshotTrailNotes(runtime: CampaignRuntime): (rt: CampaignRuntime) => void {
  const before = new Map<string, string[]>();
  for (const d of runtime.trailDiscoveries.values()) before.set(d.id, d.notes ?? []);
  return (rt) => {
    for (const d of [...rt.trailDiscoveries.values()]) {
      const prior = before.get(d.id);
      if (prior && prior.length !== (d.notes ?? []).length) rt.setTrailDiscoveryNotes(d.id, prior);
    }
  };
}

/** Fog cells changed by an operation, with their prior state for undo. */
type FogDelta = { q: number; r: number; state: FogState; prev: FogState }[];

/**
 * Undo helper: restore every touched cell to its earliest recorded prior
 * state (the first change per cell holds the true pre-move value).
 */
function restoreFogDelta(runtime: CampaignRuntime, mapId: string, delta: FogDelta): void {
  const prior = new Map<string, FogState>();
  for (const c of delta) {
    const key = `${c.q},${c.r}`;
    if (!prior.has(key)) prior.set(key, c.prev);
  }
  const byState = new Map<FogState, { q: number; r: number }[]>();
  for (const [key, state] of prior) {
    const [q, r] = key.split(',').map(Number);
    const list = byState.get(state) ?? [];
    list.push({ q: q!, r: r! });
    byState.set(state, list);
  }
  for (const [state, cells] of byState) runtime.setFog(mapId, cells, state);
}

/**
 * Bearing from a character's PC token toward a content hex, for clues that
 * indicate direction. Null when the clue doesn't, or the character has no
 * token on that map, or they stand on the hex itself.
 */
function clueDirectionFor(
  ctx: Ctx,
  clue: Clue,
  content: Content,
  characterId: string,
): string | null {
  if (!clue.indicatesDirection) return null;
  const rt = ctx.runtime.mapStates.get(content.mapId);
  if (!rt) return null;
  const token = [...rt.tokens.values()].find(
    (t) => t.kind === 'pc' && t.characterId === characterId,
  );
  if (!token) return null;
  const orientation = ctx.runtime.maps.get(content.mapId)?.orientation ?? 'flat';
  return compassDirection(token, nearestContentCell(content, token), orientation);
}

function clueDistanceFor(ctx: Ctx, clue: Clue, content: Content, characterId: string): number | null {
  if (!clue.indicatesDistance) return null;
  const token = [...(ctx.runtime.mapStates.get(content.mapId)?.tokens.values() ?? [])].find(
    (t) => t.kind === 'pc' && t.characterId === characterId,
  );
  return token ? distanceToContent(content, token) : null;
}

/** All tokens moving together with `token` — just the token itself unless it's in a party. */
function partyMembers(ctx: Ctx, token: Token): Token[] {
  if (!token.partyId) return [token];
  const rt = ctx.runtime.requireMap(token.mapId);
  return [...rt.tokens.values()].filter((t) => t.partyId === token.partyId);
}

/** One character's roll as the log and the search evaluation see it (issue #129). */
export interface RollResult {
  characterId: string;
  name: string;
  roll: number;
  modifier: number;
  total: number;
  detail: RollDetail;
  success: boolean | null;
  hex: { q: number; r: number } | null;
  /** False for a re-roll: logged, but no attempt and no gate evaluation. */
  counts: boolean;
}

/**
 * Hex-targeted search: compare finished rolls against the clue gates of
 * content on (or observable from) that hex. A matching-skill clue opens when
 * the character is within the gate's reach and the roll beats the clue's own
 * DC — active and passive gates alike, a deliberate search can find what
 * passive senses missed. Trails on the hex are checked the same way. Shared
 * by `check.roll` and the D&D Beyond game-log import (issue #146).
 */
export function applySearchRoll(
  ctx: Ctx,
  search: { mapId: string; hex: { q: number; r: number }; skill: string; dmRoll: boolean },
  results: RollResult[],
): { found: number; pending: number } {
  const rt = ctx.runtime.mapStates.get(search.mapId);
  const map = ctx.runtime.maps.get(search.mapId);
  if (!rt || !map) return { found: 0, pending: 0 };
  const dmRoll = search.dmRoll;

  const created: NewDiscovery[] = [];
  let found = 0;
  let pending = 0;
  // Every counting roll is written down, DM- or player-initiated: the
  // DM's investigation view is a history of who tried what, not just of
  // what is still outstanding.
  const attempts = new Map<string, string>();
  for (const r of results) {
    if (!r.counts) continue;
    attempts.set(
      r.characterId,
      ctx.runtime.recordSearchAttempt({
        id: nanoid(12),
        mapId: search.mapId,
        q: search.hex.q,
        r: search.hex.r,
        characterId: r.characterId,
        skill: search.skill,
        roll: r.roll,
        modifier: r.modifier,
        total: r.total,
        at: Date.now(),
        detail: r.detail,
      }).id,
    );
  }
  for (const r of results) {
    if (!r.counts) continue;
    const token = [...rt.tokens.values()].find(
      (t) => t.kind === 'pc' && t.characterId === r.characterId,
    );
    if (!token) continue;
    const character = ctx.runtime.characters.get(r.characterId)!;
    for (const content of rt.contents.values()) {
      if (!content.enabled) continue;
      // A search on ANY hex of a region's footprint searches the region;
      // a search on one of a clue's vantage hexes (#123) searches for
      // what can be seen from there.
      const covers = contentCoversHex(content, search.hex);
      const distance = distanceToContent(content, { q: token.q, r: token.r });
      for (const clue of content.clues) {
        if (clue.gate.kind !== 'skill' || clue.gate.skill !== search.skill) continue;
        const vantage = clueObserveSet(clue, content);
        if (!covers && !vantage?.some((v) => v.q === search.hex.q && v.r === search.hex.r))
          continue;
        if (!clueInRange(clue, content, { q: token.q, r: token.r })) continue;
        if (r.total < clue.gate.dc) continue;
        if (ctx.runtime.hasDiscovery(clue.id, r.characterId)) continue;
        const direction =
          clue.indicatesDirection && distance > 0
            ? compassDirection(token, nearestContentCell(content, token), map.orientation)
            : null;
        const locates = distance === 0 && clue.revealsLocation;
        // A player's success is a proposal, not a reveal (issue #107):
        // the DM decides whether the character actually finds it. The
        // bearing and locates flag are frozen here, at roll time, so the
        // approval describes what they saw from where they stood.
        if (!dmRoll) {
          if (
            ctx.runtime.addPendingReveal({
              id: nanoid(12),
              clueId: clue.id,
              characterId: r.characterId,
              attemptId: attempts.get(r.characterId) ?? '',
              direction,
              distance: clue.indicatesDistance ? distance : null,
              locates,
              roll: r.roll,
              modifier: r.modifier,
              total: r.total,
              at: Date.now(),
            })
          ) {
            pending++;
          }
          continue;
        }
        const discovery = {
          id: nanoid(12),
          clueId: clue.id,
          characterId: r.characterId,
          at: Date.now(),
          how: {
            kind: 'roll' as const,
            skill: search.skill,
            roll: r.roll,
            modifier: r.modifier,
            total: r.total,
            dc: clue.gate.dc,
          },
          direction,
          locates,
          distance: clue.indicatesDistance ? distance : null,
        };
        if (ctx.runtime.addDiscovery(discovery)) {
          created.push({
            discovery,
            contentId: content.id,
            contentTitle: content.title,
            clueText: clue.text,
            characterName: character.name,
          });
        }
      }
    }
  }
  // Trails: a search can also spot trail cells on the hex (any skill
  // gate, active included) when the roll beats the gate's DC.
  const trailFinds: TrailFind[] = [];
  for (const r of results) {
    if (!r.counts) continue;
    const token = [...rt.tokens.values()].find(
      (t) => t.kind === 'pc' && t.characterId === r.characterId,
    );
    if (!token) continue;
    const character = ctx.runtime.characters.get(r.characterId)!;
    for (const trail of rt.trails.values()) {
      if (isPublicRoad(trail)) continue;
      // A roll reads a skill gate of its own skill, passive or active alike.
      const beats = (gate: Gate, distance: number) =>
        gate.kind === 'skill' &&
        gate.skill === search.skill &&
        distance <= gate.maxDistance &&
        r.total >= gate.dc;
      const known = new Set<string>();
      for (const d of ctx.runtime.trailDiscoveries.values()) {
        if (d.trailId !== trail.id || d.characterId !== r.characterId) continue;
        for (const id of d.notes ?? []) known.add(id);
      }
      for (let i = 0; i < trail.cells.length; i++) {
        const cell = trail.cells[i]!;
        if (cell.q !== search.hex.q || cell.r !== search.hex.r) continue;
        const distance = hexDistance({ q: token.q, r: token.r }, cell);
        const newCell =
          beats(trail.gate, distance) &&
          ctx.runtime.addTrailDiscovery({
            id: nanoid(12),
            trailId: trail.id,
            cellIndex: i,
            characterId: r.characterId,
            at: Date.now(),
            notes: [],
          });
        // Notes (#197): on a stretch the character has found, now or before,
        // the roll can read what their passive senses could not. What those
        // senses do reach is read too: a stretch first found by this search
        // has had no passive pass yet.
        const notes = noteTrailCell(
          ctx.runtime,
          trail,
          i,
          r.characterId,
          known,
          (gate) => beats(gate, distance) || gateOpensPassively(gate, character, distance).opens,
        );
        if (newCell || notes.length) {
          trailFinds.push({
            trailId: trail.id,
            characterId: r.characterId,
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
  }
  deliverTrailFinds(ctx, trailFinds);
  found = created.length + trailFinds.length;
  deliverDiscoveries(ctx, created);
  if (pending > 0) {
    // Nudge the DM: results are sitting in Inspect waiting on them.
    ctx.hub.sendTo(
      ctx.runtime,
      {
        type: 'event',
        kind: 'search.pending',
        characterName: results.map((r) => r.name).join(', '),
        skill: search.skill,
        total: Math.max(...results.map((r) => r.total)),
        q: search.hex.q,
        r: search.hex.r,
        count: pending,
      },
      { dm: true },
    );
  }

  return { found, pending };
}

/**
 * Deliver a check log entry live, honouring who may see it: DM-only entries
 * go to the DM; 'all' entries go to everyone when the campaign shows
 * everyone's rolls, else to the DM plus the seats owning a character that
 * rolled; a seat-private entry goes to that seat and the DM.
 */
export function deliverCheckEntry(ctx: Ctx, entry: LogEntry, characterIds: string[]): void {
  const rolled = new Set(characterIds);
  const ownerSeats = [...ctx.runtime.seats.values()]
    .filter((s) => s.characterId && rolled.has(s.characterId))
    .map((s) => s.id);
  if (entry.visibility === 'all' && ctx.runtime.campaign.settings.rollVisibility !== 'all') {
    ctx.hub.sendTo(
      ctx.runtime,
      { type: 'event', kind: 'log.appended', entry },
      { dm: true, seatIds: ownerSeats },
    );
  } else {
    notifyLog(ctx, entry);
  }
}

/** Every hex of a move, start and destination included. */
export type TravelPath = HexCoord[];

/**
 * The hexes a move crosses (issue #130). When the map routes through known
 * ground and the destination is more than a step away, the shortest route
 * whose every hex is explored (or visible) wins — the road the party already
 * walked, not a straight line across the fog. Without such a route the move
 * is the straight line it always was. A teleport has no path: it lands on the
 * destination and nothing in between is walked.
 */
export function travelPath(
  ctx: Ctx,
  map: MapInfo,
  from: HexCoord,
  to: HexCoord,
  teleport: boolean,
  opts: { route?: boolean } = {},
): { path: TravelPath; routed: boolean } {
  if (teleport) return { path: [from, to], routed: false };
  if (map.routeExplored && opts.route !== false && hexDistance(from, to) > 1) {
    const route = exploredRoute(ctx.runtime, map.id, from, to);
    if (route) return { path: route, routed: true };
  }
  return { path: hexLine(from, to), routed: false };
}

/** Shortest route from `from` to `to` through explored/visible fog, or null. */
export function exploredRoute(
  runtime: CampaignRuntime,
  mapId: string,
  from: HexCoord,
  to: HexCoord,
): HexCoord[] | null {
  const rt = runtime.mapStates.get(mapId);
  if (!rt) return null;
  // Roads are preferred within known ground (a road hex costs 1, open ground
  // 2, plus the edge extra) — same weights the NPC journey planner uses.
  const roads = roadIndex(rt.trails.values());
  const world = {
    terrainAt: (h: HexCoord) => rt.hexes.get(hexKey(h.q, h.r)),
    fogAt: (h: HexCoord) => rt.fog.get(hexKey(h.q, h.r)),
    roadAt: (h: HexCoord) => roads.has(hexKey(h.q, h.r)),
    edges: rt.edges,
  };
  return findRoute(from, to, exploredPassable((h) => rt.fog.get(hexKey(h.q, h.r))), {
    // Terrain difficulty: around the canyon wall, never across a cliff.
    stepCost: (a, b) => journeyStepCost(world, a, b),
  });
}

export interface TravelOutcome {
  /** Where the party actually stopped (an encounter or nightfall can halt it short). */
  to: HexCoord;
  hexes: number;
  /** Hexes of effort: hexes walked plus the extra for difficult edges crossed. */
  effort: number;
  minutes: number;
  stoppedBy: 'encounter' | 'night' | null;
}

/**
 * What a DM pays for dragging a token straight over an impassable edge:
 * they are overriding the map, so the crossing is charged at the
 * very-difficult rate (a step plus two) rather than refused.
 */
const IMPASSABLE_WALKED_COST = 3;
const WALKED = { impassableAs: IMPASSABLE_WALKED_COST };

/**
 * The whole of a party move (issue #127), in one place so one undo entry can
 * reverse every part of it:
 *
 * 1. Auto encounter checks along the path. A TRIGGERED encounter halts the
 *    party at that hex — the rest of the path is not walked.
 * 2. Every party member shifts by the same offset; each walked hex joins the
 *    explored trail; fog auto-reveals; the knowledge engine and trails run.
 * 3. The clock advances by hexes × minutesPerHex, the departed hex is credited
 *    with the time lingered there, and the arrival is stamped.
 * 4. A `travel` log line records the move for everyone.
 *
 * The undo entry restores token positions, the fog delta, the whole clock
 * blob (partyHex and weather included), the two hex-visit records touched,
 * the encounter-check counter, and revokes the discoveries, trail finds and
 * log lines the move produced. Player moves push undo entries too — undoing
 * stays a DM action, but a player's mis-drag must be recoverable.
 */
function performTravel(
  ctx: Ctx,
  map: MapInfo,
  token: Token,
  path: TravelPath,
  opts: { teleport: boolean; approved?: boolean; routed?: boolean },
): TravelOutcome {
  const runtime = ctx.runtime;
  const rt = runtime.requireMap(map.id);
  const from = path[0] ?? { q: token.q, r: token.r };
  const label = token.label || 'token';
  const isParty = token.kind === 'pc';

  // -- before: everything the undo will need -------------------------------
  const prior = partyMembers(ctx, token).map((m) => ({
    id: m.id,
    q: m.q,
    r: m.r,
    route: m.route,
    travelCredit: m.travelCredit,
    waypoints: m.waypoints,
    loop: m.loop,
  }));
  const timeBefore = structuredClone(runtime.campaign.time);
  // A hand-moved token abandons any journey it was on: the DM has overruled it.
  for (const m of partyMembers(ctx, token)) {
    if (m.route.length || m.travelCredit || m.waypoints.length) {
      runtime.updateToken(m.mapId, m.id, { route: [], travelCredit: 0, waypoints: [], loop: false });
    }
  }
  const counterBefore = map.encounterCheck.hexesSinceCheck;
  const discoveriesBefore = new Set(runtime.discoveries.keys());
  const locatesBefore = new Map([...runtime.discoveries.values()].map((d) => [d.id, d.locates]));
  const trailFindsBefore = new Set(runtime.trailDiscoveries.keys());
  const restoreTrailNotes = snapshotTrailNotes(runtime);
  const logBefore = new Set(runtime.log.map((e) => e.id));
  const parked = timeBefore.partyHex;
  const parkedVisit = parked
    ? structuredClone(runtime.hexVisit(parked.mapId, parked.q, parked.r))
    : null;

  // -- 0. nightfall (issue #130) ---------------------------------------------
  // Routed travel is "auto" travel: with the campaign set to halt at night,
  // the party walks until the hex where dusk catches them and camps there,
  // to be sent on again next day. A party that set out after dark chose
  // night travel and is not stopped. Decided before the dice come out so an
  // encounter never rolls for a hex that would not have been walked.
  let steps = opts.teleport ? [] : path.slice(1);
  let stoppedBy: TravelOutcome['stoppedBy'] = null;
  const settings = runtime.campaign.settings;
  if (isParty && opts.routed && settings.stopTravelAtNight && steps.length > 1) {
    const time = runtime.campaign.time;
    if (!isNight(time.minutes, settings)) {
      const mode = resolveTravelMode(time.travelMode, settings.customTravelModes);
      const perHex = minutesPerHex(map.milesPerHex, mode, time.pace);
      let clock = time.minutes;
      for (let i = 0; i < steps.length; i++) {
        clock += perHex * stepCost(rt.edges, i === 0 ? from : steps[i - 1]!, steps[i]!, WALKED);
        if (isNight(clock, settings) && i < steps.length - 1) {
          steps = steps.slice(0, i + 1);
          stoppedBy = 'night';
          break;
        }
      }
    }
  }

  // -- 0b. a mover on the way (#199) ------------------------------------------
  // If the party and a mover of a meeting group would share a hex at the same
  // moment, the party stops there, and the clock runs to the moment they meet
  // (a caravan can roll in while the party is still crossing the hex). Worked
  // out against the movers' planned steps before anything is committed, so
  // the tick below only covers the stretch actually walked.
  // Party members keep their places as the party moves, so each distinct
  // offset from the dragged token walks its own line of hexes, with only the
  // characters standing there.
  const pcLines = new Map<string, { dq: number; dr: number; characterIds: string[] }>();
  for (const m of partyMembers(ctx, token)) {
    if (m.kind !== 'pc') continue;
    const dq = m.q - token.q;
    const dr = m.r - token.r;
    const line = pcLines.get(`${dq},${dr}`) ?? { dq, dr, characterIds: [] };
    if (m.characterId) line.characterIds.push(m.characterId);
    pcLines.set(`${dq},${dr}`, line);
  }
  const walkingTracks = (base: HexCoord, walk: HexCoord[], arrivals: number[], start: number, end: number) =>
    [...pcLines.values()].map((l) =>
      walkingTrack(
        map.id,
        { q: base.q + l.dq, r: base.r + l.dr },
        walk.map((h) => ({ q: h.q + l.dq, r: h.r + l.dr })),
        arrivals,
        start,
        end,
        l.characterIds,
      ),
    );
  const walkTimes = (walk: HexCoord[]): number[] => {
    const time = runtime.campaign.time;
    const perHex = minutesPerHex(
      map.milesPerHex,
      resolveTravelMode(time.travelMode, settings.customTravelModes),
      time.pace,
    );
    let clock = time.minutes;
    return walk.map((h, i) => (clock += perHex * stepCost(rt.edges, i === 0 ? from : walk[i - 1]!, h, WALKED)));
  };
  let meetingAt: number | null = null;
  if (isParty && steps.length && meetingGroups(runtime).size) {
    const start = runtime.campaign.time.minutes;
    const arrivals = walkTimes(steps);
    const end = arrivals[arrivals.length - 1]!;
    const first = previewMeeting(ctx, walkingTracks(from, steps, arrivals, start, end), start, end);
    if (first) {
      // Span 0 is the hex the party set out from, span n is steps[n - 1].
      if (first.span < steps.length) {
        steps = steps.slice(0, first.span);
        stoppedBy = 'encounter';
      }
      meetingAt = first.at;
    }
  }

  // -- 1. encounter checks along the way ------------------------------------
  if (isParty && steps.length) {
    const halt = autoEncounterChecks(ctx, map, steps);
    if (halt !== null) {
      // The encounter comes first: stopped short of the meeting hex, or in
      // it before the mover arrives. The party has not chosen to wait there,
      // so the clock stops at the encounter and the meeting never happens.
      if (meetingAt !== null && meetingAt > walkTimes(steps)[halt]!) meetingAt = null;
      steps = steps.slice(0, halt + 1);
      stoppedBy = 'encounter';
    }
  }
  // Read before the clock moves: when the party enters each hex it walks.
  const stepArrivals = isParty ? walkTimes(steps) : [];
  const to = opts.teleport ? (path[path.length - 1] ?? from) : (steps[steps.length - 1] ?? from);
  const toVisit = structuredClone(runtime.hexVisit(map.id, to.q, to.r));
  const walked: TravelPath = opts.teleport ? [to] : [from, ...steps];
  // Hexes of effort (terrain difficulty): each step costs 1 plus the extra
  // for the edge it crosses. Encounter checks stay per hex entered — a slow
  // climb is not more country.
  const effort = opts.teleport ? 0 : pathEffort(rt.edges, walked, WALKED);

  // -- 2. the move itself ----------------------------------------------------
  const dq = to.q - token.q;
  const dr = to.r - token.r;
  const fogDelta: FogDelta = [];
  for (const member of partyMembers(ctx, token)) {
    const dest = { q: member.q + dq, r: member.r + dr };
    const moved = runtime.updateToken(member.mapId, member.id, dest);
    let own: HexCoord[] = [];
    if (member.kind === 'pc') {
      // Every walked hex — the path AND the hex they end on — joins the
      // explored trail, shifted to where this member actually walked.
      own = walked.map((h) => ({
        q: h.q + (member.q - token.q),
        r: h.r + (member.r - token.r),
      }));
      fogDelta.push(...runtime.setFog(member.mapId, own, 'explored'));
    }
    // A teleport passes over the ground between: only the arrival counts.
    fogDelta.push(...afterPartyMoved(ctx, member.mapId, moved, opts.teleport ? [] : own));
  }

  // -- 3. the clock ----------------------------------------------------------
  let minutes = 0;
  let travellerTick: TravellerTick = { moves: [], prunes: [] };
  if (isParty) {
    const time = runtime.campaign.time;
    const mode = resolveTravelMode(time.travelMode, runtime.campaign.settings.customTravelModes);
    minutes = effort * minutesPerHex(map.milesPerHex, mode, time.pace);
    // Halted by a mover that arrived while the party was in the hex: the
    // clock runs on to that moment.
    if (meetingAt !== null) minutes = Math.max(minutes, meetingAt - time.minutes);
    if (parked) {
      runtime.addHexTime(parked.mapId, parked.q, parked.r, time.minutes - parked.arrivedMinutes);
    }
    const before = time.minutes;
    if (minutes > 0) runtime.advanceTime(minutes);
    const arrivedMinutes = runtime.campaign.time.minutes;
    runtime.recordHexArrival(map.id, to.q, to.r, arrivedMinutes);
    runtime.updateTime({ partyHex: { mapId: map.id, q: to.q, r: to.r, arrivedMinutes } });
    // Travel that crosses midnight brings a new day's weather with it (#79).
    logDailyWeather(ctx, before);
    // The player tick: NPCs on a route cover the same stretch of clock.
    travellerTick = runTravellers(ctx, before, arrivedMinutes, {
      tracks: walkingTracks(opts.teleport ? to : from, steps, stepArrivals, before, arrivedMinutes),
      tokenIds: new Set(prior.map((p) => p.id)),
    });
  }

  // -- 4. the travel line ----------------------------------------------------
  const hexes = opts.teleport ? 0 : steps.length;
  const where = hexLocationLabel(runtime, { mapId: map.id, q: to.q, r: to.r });
  const shortfall = stoppedBy ? hexDistance(to, path[path.length - 1]!) : 0;
  let text: string;
  if (opts.teleport) {
    text = `${label} teleported to ${where}`;
  } else {
    text = `${label} travelled ${hexes} hex${hexes === 1 ? '' : 'es'}`;
    if (effort > hexes) text += ` over difficult ground (${effort} hexes of effort)`;
    text += ` to ${where}`;
    if (minutes > 0) text += ` — ${formatDuration(minutes)}`;
    if (isParty) text += ` — ${campaignClock(ctx, runtime.campaign.time.minutes)}`;
    const goal = path[path.length - 1]!;
    if (stoppedBy === 'encounter') {
      text += ` — halted by an encounter, ${shortfall} hex${shortfall === 1 ? '' : 'es'} short of ${goal.q},${goal.r}`;
    } else if (stoppedBy === 'night') {
      text += ` — halts for the night, ${shortfall} hex${shortfall === 1 ? '' : 'es'} short of ${goal.q},${goal.r}`;
    }
  }
  const entry = runtime.appendLog('travel', text, opts.teleport || !isParty ? 'dm' : 'all', {
    tokenId: token.id,
    characterId: token.characterId,
    mapId: map.id,
    from: { q: from.q, r: from.r },
    to: { q: to.q, r: to.r },
    intended: { q: path[path.length - 1]!.q, r: path[path.length - 1]!.r },
    hexes,
    effort,
    minutes,
    teleport: opts.teleport,
    approved: opts.approved ?? false,
    routed: opts.routed ?? false,
    stoppedBy,
    party: prior.length,
  });
  notifyLog(ctx, entry);

  // -- after: what the move produced -----------------------------------------
  const newDiscoveries = [...runtime.discoveries.keys()].filter((id) => !discoveriesBefore.has(id));
  const upgraded = [...runtime.discoveries.values()]
    .filter((d) => locatesBefore.get(d.id) === false && d.locates)
    .map((d) => d.id);
  const newTrailFinds = [...runtime.trailDiscoveries.keys()].filter(
    (id) => !trailFindsBefore.has(id),
  );
  const newLog = runtime.log.filter((e) => !logBefore.has(e.id)).map((e) => e.id);
  const mapId = map.id;
  const clockDelta = runtime.campaign.time.minutes - timeBefore.minutes;

  const details: string[] = [];
  if (clockDelta > 0) details.push(`clock rewound ${formatDuration(clockDelta)}`);
  if (newDiscoveries.length) {
    details.push(
      `${newDiscoveries.length} discover${newDiscoveries.length === 1 ? 'y' : 'ies'} revoked`,
    );
  }
  runtime.pushUndo({
    at: Date.now(),
    kind: 'token.move',
    mapId,
    description:
      `move ${label} back to ${from.q},${from.r}` +
      (details.length ? ` (${details.join(', ')})` : ''),
    run: (rt) => {
      restoreTravellers(rt, travellerTick);
      for (const p of prior) {
        if (rt.findToken(p.id)) {
          rt.updateToken(mapId, p.id, {
            q: p.q,
            r: p.r,
            route: p.route,
            travelCredit: p.travelCredit,
            waypoints: p.waypoints,
            loop: p.loop,
          });
        }
      }
      restoreFogDelta(rt, mapId, fogDelta);
      if (isParty) {
        rt.updateTime(timeBefore);
        rt.restoreHexVisit(mapId, to.q, to.r, toVisit);
        if (parked) rt.restoreHexVisit(parked.mapId, parked.q, parked.r, parkedVisit);
        if (rt.maps.has(mapId)) {
          rt.updateMap(mapId, {
            encounterCheck: { hexesSinceCheck: counterBefore },
          } as unknown as Partial<MapInfo>);
        }
      }
      for (const id of newDiscoveries) rt.revokeDiscovery(id);
      for (const id of upgraded) rt.setDiscoveryLocates(id, false);
      for (const id of newTrailFinds) rt.deleteTrailDiscovery(id);
      restoreTrailNotes(rt);
      rt.deleteLogEntries(newLog);
    },
  });

  return { to, hexes, effort, minutes, stoppedBy };
}

/**
 * Auto wandering-encounter checks: when the map's encounterCheck.autoEvery is
 * set, every N hexes of PC travel rolls the trigger die. The counter carries
 * across moves (persisted in the map's encounterCheck config) and a long trip
 * can roll more than once, at the hexes actually crossed.
 *
 * Returns the index (into `steps`) of the hex where an encounter TRIGGERED, or
 * null when the party gets through unbothered. Checking stops at the first
 * trigger: the party halts there (issue #130), so the hexes beyond are never
 * crossed and never rolled for.
 */
function autoEncounterChecks(ctx: Ctx, map: MapInfo, steps: HexCoord[]): number | null {
  const every = map.encounterCheck.autoEvery;
  if (!every || !steps.length) return null;
  let count = map.encounterCheck.hexesSinceCheck;
  let halt: number | null = null;
  for (let i = 0; i < steps.length; i++) {
    const hex = steps[i]!;
    count += 1;
    if (count < every) continue;
    count = 0;
    const result = rollEncounter(
      ctx.runtime,
      { mapId: map.id, q: hex.q, r: hex.r, tableId: null, skipCheck: false },
      ctx.rng,
    );
    const entry = ctx.runtime.appendLog(
      'encounter',
      `Auto check at hex ${hex.q},${hex.r} — ${result.summary}` +
        (result.triggered ? ' — the party stops here' : ''),
      'dm',
      {
        triggered: result.triggered,
        terrain: result.terrain,
        tableId: result.table?.id ?? null,
        entryText: result.entryText,
        checkRoll: result.checkRoll as unknown as Record<string, unknown> | null,
        tableRoll: result.tableRoll as unknown as Record<string, unknown> | null,
        quantityRoll: result.quantityRoll as unknown as Record<string, unknown> | null,
        auto: true,
        q: hex.q,
        r: hex.r,
      },
    );
    notifyLog(ctx, entry);
    if (result.triggered) {
      halt = i;
      break;
    }
  }
  ctx.runtime.updateMap(map.id, {
    encounterCheck: { hexesSinceCheck: count },
  } as unknown as Partial<MapInfo>);
  return halt;
}

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

export function dispatchCommand(cmd: ClientCommand, ctx: Ctx): void {
  const handler = handlers[cmd.kind] as (c: ClientCommand, ctx: Ctx) => void;
  handler(cmd, ctx);
  ctx.hub.scheduleSync(ctx.runtime);
}
