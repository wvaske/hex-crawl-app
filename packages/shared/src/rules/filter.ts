import type {
  CampaignState,
  Content,
  ContentPlayerView,
  Discovery,
  FogState,
  LogEntry,
  MoverSummary,
  Retinue,
  SeatRole,
  Sense,
  Token,
  TrailSign,
} from '../domain.js';
import {
  clueInRange,
  clueObservableCells,
  distanceToContent,
  groupControlFor,
  groupPlayerVisibility,
  isFullContent,
  nearestContentCell,
  tokenPlayerView,
  isPublicRoad,
  EMPTY_TALLY,
  isSecretRoad,
} from '../domain.js';
import { hexKey, hexNeighbor } from '../hex/coords.js';
import { bearingAngle, compassDirection, withDirection, withDistance } from '../hex/direction.js';
import type { HexOrientation } from '../hex/layout.js';

export interface Viewer {
  seatId: string;
  role: SeatRole;
  characterId: string | null;
}

/** Only Discovery.distance is an intentional distance disclosure (#154/#164). */
export function discoveryForPlayer(discovery: Discovery): Discovery {
  if (discovery.how.kind !== 'passive') return discovery;
  const { distance: _adjudicationDistance, ...how } = discovery.how;
  return { ...discovery, how };
}

/**
 * Project the full campaign state down to what one seat is allowed to see.
 * This is THE security boundary: everything sent to a player client passes
 * through here (or through the equivalent per-event filters that follow the
 * same rules). Pure function; unit-tested.
 */
export function filterStateForViewer(full: CampaignState, viewer: Viewer): CampaignState {
  if (viewer.role === 'dm') return { ...full, senses: [] };

  // Groups (retinues, armies…): their visibility setting decides where
  // players see the members, and a character who commands one sees its
  // members wherever they are, with the journeys they were given.
  const groups = new Map((full.campaign.settings.retinues ?? []).map((g) => [g.id, g]));
  const groupOf = (id: string | null): Retinue | null => (id ? (groups.get(id) ?? null) : null);
  const commands = (id: string | null): boolean =>
    groupControlFor(groupOf(id), viewer.characterId) !== null;
  const movers = (full.movers ?? [])
    .filter((m) =>
      moverVisibleToPlayers(m, groupOf(m.retinueId), commands(m.retinueId)),
    )
    .map((m) => moverPlayerView(m, commands(m.retinueId)));
  // Only the groups the viewer can see a member of (or commands) are named:
  // a group the DM has not revealed yet stays unknown.
  const knownGroups = new Set(movers.map((m) => m.retinueId).filter((id): id is string => !!id));
  for (const g of groups.values()) if (commands(g.id)) knownGroups.add(g.id);

  const mapState = full.mapState;
  const filteredMapState = mapState
    ? (() => {
        const fogByKey = new Map<string, FogState>();
        for (const f of mapState.fog) fogByKey.set(hexKey(f.q, f.r), f.state);
        const fogAt = (q: number, r: number): FogState => fogByKey.get(hexKey(q, r)) ?? 'hidden';
        const pcHexes = new Set(
          mapState.tokens.filter((t) => t.kind === 'pc').map((t) => hexKey(t.q, t.r)),
        );

        return {
          imageLayers: mapState.imageLayers.filter((l) => !l.dmOnly && l.visible),
          hexes: mapState.hexes.filter((h) => fogAt(h.q, h.r) !== 'hidden'),
          // A marked edge is terrain, visible from either side: players get
          // the edges touching any hex they can see (a cliff on the far
          // side of an explored hex is as plain as the hex itself).
          edges: mapState.edges.filter((e) => {
            if (fogAt(e.q, e.r) !== 'hidden') return true;
            const n = hexNeighbor(e, e.dir);
            return fogAt(n.q, n.r) !== 'hidden';
          }),
          fog: mapState.fog.filter((f) => f.state !== 'hidden'),
          tokens: mapState.tokens
            .filter((t) =>
              tokenVisibleToPlayers(t, fogAt(t.q, t.r), {
                group: groupOf(t.retinueId),
                sharedHex: pcHexes.has(hexKey(t.q, t.r)),
                controlled: commands(t.retinueId),
              }),
            )
            .map((t) => tokenPlayerView(t, commands(t.retinueId))),
          markers: mapState.markers.filter((m) => !m.dmOnly && fogAt(m.q, m.r) !== 'hidden'),
          contents: mapState.contents
            .filter(isFullContent)
            .map((c) => contentPlayerView(c, viewer.characterId, full))
            .filter((v): v is ContentPlayerView => v !== null),
          // A nested map's content follows the rule of its home map: the
          // overview shows a place only to a player who could see its pin
          // there (found it, or it is common knowledge).
          projected: mapState.projected.flatMap((p) => {
            if (!isFullContent(p.content)) return [];
            const view = contentPlayerView(p.content, viewer.characterId, full);
            return view ? [{ ...p, content: view }] : [];
          }),
          // Other groups' plans are the DM's to know.
          incoming: [],
          pendingMoves: mapState.pendingMoves,
          // Track definitions never reach players (only discovered signs do),
          // but a road is terrain: players get the stretch on hexes they know.
          // A secret road (#197) is not terrain to them: it arrives as signs.
          trails: mapState.trails
            .filter(isPublicRoad)
            // Notes are per-character knowledge (a road that was secret may
            // still carry them): never part of the road itself.
            .map((t) => ({
              ...t,
              dmNotes: '',
              notes: [],
              cells: t.cells.filter((c) => fogAt(c.q, c.r) !== 'hidden'),
            }))
            .filter((t) => t.cells.length > 0),
          trailSigns: computeTrailSigns(full, viewer.characterId),
          // The party's own travel history (#66): where they've been, when
          // they last arrived, and how long they lingered — no DM-only data
          // rides along (q/r + clock minutes only). Gated on fog so a hex the
          // DM has re-hidden doesn't come back as a visit record.
          visits: mapState.visits.filter((v) => fogAt(v.q, v.r) !== 'hidden'),
          // A player may see what THEIR character has already spent on a hex
          // (issue #107) — that's what greys the used skills out in the
          // Search UI. Another character's attempts are none of their
          // business: knowing the ranger rolled 22 here and found nothing is
          // information the table hasn't earned.
          searchAttempts: viewer.characterId
            ? mapState.searchAttempts.filter((a) => a.characterId === viewer.characterId)
            : [],
        };
      })()
    : null;

  return {
    // Plugin settings can hold things a DM would not read aloud (wiki page
    // names for DM logs, tuning numbers): players learn which plugins are on
    // and nothing else. A plugin serves players what they need via an action.
    campaign: {
      ...full.campaign,
      settings: {
        ...full.campaign.settings,
        // That a group knows the secret roads is itself a secret (#197), and
        // its standing journey (#198), arrival rule and tally (#200) are the
        // DM's plan and books, not the players'.
        retinues: [...groups.values()]
          .filter((g) => knownGroups.has(g.id))
          .map((g) => ({ ...g, secretRoads: false, journey: null, onArrival: 'stay' as const, tally: EMPTY_TALLY, meetsParty: false, stealth: 0, passivePerception: 10 })),
        plugins: Object.fromEntries(
          Object.entries(full.campaign.settings.plugins ?? {}).map(([id, p]) => [
            id,
            { enabled: p.enabled, config: {} },
          ]),
        ),
      },
    },
    partyMapId: full.partyMapId,
    seats: full.seats,
    characters: full.characters,
    maps: full.maps,
    mapState: filteredMapState,
    discoveries: viewer.characterId
      ? full.discoveries.filter((d) => d.characterId === viewer.characterId).map(discoveryForPlayer)
      : [],
    trailDiscoveries: viewer.characterId
      ? full.trailDiscoveries.filter((d) => d.characterId === viewer.characterId)
      : [],
    senses: computeSenses(full, viewer.characterId),
    // Never: a pending reveal is a clue the DM has not decided to give yet.
    pendingReveals: [],
    movers,
    offMapTokens: [],
    encounterTables: [],
    log: full.log.filter((e) =>
      logEntryVisibleToPlayer(e, viewer, full.campaign.settings.rollVisibility),
    ),
    // The undo stack describes DM edits (fog, hidden content) by name.
    undoHistory: [],
    // The listener's status includes raw D&D Beyond events (whispers too).
    ddbGameLog: null,
  };
}

/**
 * A player's log shows their own character's actions, not the whole party's:
 * 'all'-visibility roll entries reach only viewers whose character rolled —
 * unless the campaign shows everyone's rolls (`rollVisibility: 'all'`, issue
 * #129). Other 'all' entries (narration, shares) reach everyone.
 */
export function logEntryVisibleToPlayer(
  e: LogEntry,
  viewer: Viewer,
  rollVisibility: 'own' | 'all' = 'own',
): boolean {
  if (e.visibility === viewer.seatId) return true;
  if (e.visibility !== 'all') return false;
  if (e.kind === 'check' && rollVisibility === 'own') {
    const results = (e.data as { results?: unknown }).results;
    if (Array.isArray(results)) {
      return (
        viewer.characterId !== null &&
        results.some(
          (r) => (r as { characterId?: string } | null)?.characterId === viewer.characterId,
        )
      );
    }
  }
  return true;
}

/**
 * Signs for the trail cells the viewer's character has walked or spotted:
 * the cell, its glyph, and the bearings onward and back — never the rest
 * of the path.
 */
function computeTrailSigns(full: CampaignState, characterId: string | null): TrailSign[] {
  const mapState = full.mapState;
  if (!mapState || !characterId || mapState.trails.length === 0) return [];
  const orientation: HexOrientation =
    full.maps.find((m) => m.id === full.campaign.activeMapId)?.orientation ?? 'flat';
  const mine = full.trailDiscoveries.filter((d) => d.characterId === characterId);
  if (mine.length === 0) return [];
  const trails = new Map(mapState.trails.filter((t) => !isPublicRoad(t)).map((t) => [t.id, t]));
  // Notes are known per trail, not per cell: what a character made out at
  // one stretch they know of the whole of it.
  const known = new Map<string, Set<string>>();
  for (const d of mine) {
    if (!d.notes?.length) continue;
    const set = known.get(d.trailId) ?? new Set<string>();
    for (const id of d.notes) set.add(id);
    known.set(d.trailId, set);
  }

  const signs: TrailSign[] = [];
  const seen = new Set<string>();
  for (const d of mine) {
    const trail = trails.get(d.trailId);
    if (!trail) continue;
    const cell = trail.cells[d.cellIndex];
    if (!cell) continue;
    const key = `${d.trailId}|${d.cellIndex}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const next = trail.cells[d.cellIndex + 1] ?? null;
    const prev = trail.cells[d.cellIndex - 1] ?? null;
    signs.push({
      trailId: d.trailId,
      q: cell.q,
      r: cell.r,
      glyph: trail.glyph,
      forward: next ? compassDirection(cell, next, orientation) : null,
      backward: prev ? compassDirection(cell, prev, orientation) : null,
      forwardAngle: next ? bearingAngle(cell, next, orientation) : null,
      backwardAngle: prev ? bearingAngle(cell, prev, orientation) : null,
      at: cell.at ?? null,
      route: isSecretRoad(trail),
      notes: trail.notes.filter((n) => known.get(trail.id)?.has(n.id)).map((n) => n.text),
    });
  }
  return signs;
}

export interface NpcSight {
  /** The token's group, if it belongs to one. */
  group?: Retinue | null;
  /** A PC token stands on the same hex. */
  sharedHex?: boolean;
  /** The viewer's character commands the token's group. */
  controlled?: boolean;
}

export function tokenVisibleToPlayers(
  token: Token,
  fogAtToken: FogState,
  sight: NpcSight = {},
): boolean {
  if (token.kind === 'pc') return true;
  // The DM's per-token hide wins over everything (a cell not yet conferred).
  if (!token.playerVisible) return false;
  // You know where the people you command are.
  if (sight.controlled) return true;
  const mode = sight.group ? groupPlayerVisibility(sight.group) : 'tokens';
  if (mode === 'always') return true;
  if (mode === 'shared') return !!sight.sharedHex;
  // A retinue member reports its own whereabouts; anything else only exists
  // where the party can currently see.
  return token.visibleThroughFog || fogAtToken === 'visible';
}

/**
 * The Movers panel row for a player: the same rule as the map token, on any
 * map (the summary carries its own shared-hex and fog verdicts).
 */
export function moverVisibleToPlayers(
  m: MoverSummary,
  group: Retinue | null,
  controlled: boolean,
): boolean {
  return tokenVisibleToPlayers(
    { kind: 'npc', playerVisible: m.playerVisible, visibleThroughFog: m.visibleThroughFog } as Token,
    m.fogVisible ? 'visible' : 'hidden',
    { group, sharedHex: m.withParty, controlled },
  );
}

/**
 * What a player learns about a mover: who and where it is and how it
 * travels. Its journey (hexes left, ETA, patrol) only for a commander; the
 * DM's notes, encounter cadence, tracks, presence and journal never. `where`
 * is a content title, which may name a place the party has not found, so
 * the client names the hex from its own filtered contents instead.
 */
export function moverPlayerView(m: MoverSummary, orders: boolean): MoverSummary {
  return {
    ...m,
    where: null,
    routeLeft: orders ? m.routeLeft : 0,
    loop: orders ? m.loop : false,
    etaMinutes: orders ? m.etaMinutes : null,
    note: '',
    playerVisible: true,
    visibleThroughFog: false,
    encounterEveryMiles: null,
    layTracks: false,
    presence: null,
    observe: false,
    observation: 10,
    journalHexes: 0,
    journalClues: 0,
    fogVisible: false,
    cargo: null,
    lastMet: null,
  };
}

/**
 * Does this discovery pin down the source's location? Discoveries made on
 * the hex itself (or DM-revealed) do; sensing something from afar does not —
 * those clues live in the senses panel until the character actually reaches
 * the place, which upgrades the discovery.
 */
export function discoveryLocates(d: Discovery): boolean {
  return d.locates;
}

/**
 * A player's view of a content entry: present only once their character has
 * LOCATED it (not merely sensed a clue from afar); carries discovered clues.
 */
export function contentPlayerView(
  content: Content,
  characterId: string | null,
  full: CampaignState,
): ContentPlayerView | null {
  if (!characterId || !content.enabled) return null;
  const clueIds = new Set(content.clues.map((c) => c.id));
  const mine = full.discoveries.filter(
    (d) => d.characterId === characterId && clueIds.has(d.clueId),
  );
  // Common-knowledge places show their pin with whatever clues (possibly
  // none) the character has actually learned.
  if (!content.knownLocation && !mine.some(discoveryLocates)) return null;
  const clueText = new Map(content.clues.map((c) => [c.id, c.text]));
  return {
    id: content.id,
    mapId: content.mapId,
    q: content.q,
    r: content.r,
    // Located (or commonly known) means the whole footprint is known: a
    // region you've walked into is a region you can point at on the map.
    area: content.area,
    type: content.type,
    title: content.title,
    glyph: content.glyph,
    showLabel: content.showLabel,
    scaleVisibility: content.scaleVisibility,
    wikiPage: content.wikiPage,
    completed: content.completed,
    discoveredClues: mine
      .sort((a, b) => a.at - b.at)
      .map((d) => ({
        clueId: d.clueId,
        text: withDistance(withDirection(clueText.get(d.clueId) ?? '', d.direction), d.distance),
        at: d.at,
      })),
  };
}

/**
 * The character's sensed clues on the viewed map: every discovered clue with
 * a live bearing while in range, plus the visited hexes it can be sensed
 * from (for triangulation). Never leaks the source hex of unlocated content.
 */
function computeSenses(full: CampaignState, characterId: string | null): Sense[] {
  const mapState = full.mapState;
  if (!mapState || !characterId) return [];
  const mine = new Map(
    full.discoveries.filter((d) => d.characterId === characterId).map((d) => [d.clueId, d]),
  );
  if (mine.size === 0) return [];
  // Who else has each clue — only consulted for clues the viewer discovered.
  const sensedBy = new Map<string, string[]>();
  for (const d of full.discoveries) {
    if (!mine.has(d.clueId)) continue;
    const list = sensedBy.get(d.clueId) ?? [];
    if (!list.includes(d.characterId)) list.push(d.characterId);
    sensedBy.set(d.clueId, list);
  }

  const orientation: HexOrientation =
    full.maps.find((m) => m.id === full.campaign.activeMapId)?.orientation ?? 'flat';
  const myToken = mapState.tokens.find((t) => t.kind === 'pc' && t.characterId === characterId);
  // Hexes the party has actually been to: the explored trail plus wherever
  // the character stands right now. Merely-visible cells (e.g. a map opened
  // up wholesale by the DM) don't count — you can't triangulate from a hex
  // you never walked.
  const visited = new Set(
    mapState.fog.filter((f) => f.state === 'explored').map((f) => hexKey(f.q, f.r)),
  );
  if (myToken) visited.add(hexKey(myToken.q, myToken.r));

  const senses: Sense[] = [];
  for (const content of mapState.contents) {
    if (!isFullContent(content) || !content.enabled) continue;
    const located =
      content.knownLocation ||
      content.clues.some((clue) => {
        const d = mine.get(clue.id);
        return d ? discoveryLocates(d) : false;
      });
    for (const clue of content.clues) {
      const d = mine.get(clue.id);
      if (!d) continue;
      const here = myToken ? { q: myToken.q, r: myToken.r } : null;
      // A multi-hex region is sensed from — and points toward — its nearest
      // member hex, so a footprint reads as one place from any side.
      const src = here ? nearestContentCell(content, here) : { q: content.q, r: content.r };
      // Vantage hexes (issue #123) replace the radius when the clue has them.
      const inRange = here ? clueInRange(clue, content, here) : false;
      const liveDirection =
        inRange && here && clue.indicatesDirection
          ? compassDirection(here, src, orientation)
          : null;
      // Triangulation ground: the sensing area, but only where they've been.
      const observable = new Map<string, { q: number; r: number }>();
      for (const c of clueObservableCells(clue, content)) {
        const key = hexKey(c.q, c.r);
        if (visited.has(key)) observable.set(key, c);
      }
      senses.push({
        clueId: clue.id,
        text: clue.text,
        direction: liveDirection ?? d.direction,
        // Turning disclosure off stops live measurement, but cannot retract
        // what was already learned (same rule as saved bearings and journals).
        distance: clue.indicatesDistance && inRange && here
          ? distanceToContent(content, here)
          : d.distance ?? null,
        inRange,
        at: d.at,
        observableFrom: [...observable.values()],
        located,
        contentTitle: located ? content.title : null,
        sensedBy: sensedBy.get(clue.id) ?? [],
      });
    }
  }
  return senses.sort((a, b) => Number(b.inRange) - Number(a.inRange) || b.at - a.at);
}

/**
 * "We noticed something around here and never found it": the visited hexes
 * from which a discovered clue can be sensed, for every source that has NOT
 * been located yet. The map overlay behind the ❔ top-bar toggle.
 *
 * Players read it off their own senses, which the server has already filtered
 * to their character. The DM sees the whole party's picture computed from the
 * full state: a source counts as found once ANY character has located it (or
 * it is common knowledge), and the ground is every explored hex plus wherever
 * a PC token stands — the same triangulation ground `computeSenses` uses.
 */
export function unresolvedClueCells(
  state: CampaignState,
  role: SeatRole,
): { q: number; r: number }[] {
  const out = new Map<string, { q: number; r: number }>();
  if (role !== 'dm') {
    for (const sense of state.senses) {
      if (sense.located) continue;
      for (const c of sense.observableFrom) out.set(hexKey(c.q, c.r), c);
    }
    return [...out.values()];
  }

  const mapState = state.mapState;
  if (!mapState) return [];
  const byClue = new Map<string, Discovery[]>();
  for (const d of state.discoveries) {
    const list = byClue.get(d.clueId) ?? [];
    list.push(d);
    byClue.set(d.clueId, list);
  }
  if (byClue.size === 0) return [];
  const visited = new Set(
    mapState.fog.filter((f) => f.state === 'explored').map((f) => hexKey(f.q, f.r)),
  );
  for (const t of mapState.tokens) if (t.kind === 'pc') visited.add(hexKey(t.q, t.r));

  for (const content of mapState.contents) {
    if (!isFullContent(content) || !content.enabled || content.knownLocation) continue;
    const found = content.clues.flatMap((clue) => byClue.get(clue.id) ?? []);
    if (found.length === 0 || found.some(discoveryLocates)) continue;
    // Every hex the clue can be perceived from (vantage set or radius, issue
    // #123) that the party has actually stood on: that is where the DM would
    // expect them to have picked up the thread.
    for (const clue of content.clues) {
      if (!byClue.has(clue.id)) continue;
      for (const c of clueObservableCells(clue, content)) {
        const key = hexKey(c.q, c.r);
        if (visited.has(key)) out.set(key, c);
      }
    }
  }
  return [...out.values()];
}
