import { z } from 'zod';
import {
  AdvantageSchema,
  RollExtraSchema,
  CalendarConfigSchema,
  CharacterSchema,
  ContentTypeSchema,
  ClueSchema,
  CustomTravelModeSchema,
  WeatherEntrySchema,
  TravelPaceSchema,
  EncounterTableSchema,
  FogStateSchema,
  HexRefSchema,
  INHERITABLE_MAP_FIELDS,
  MarkerSchema,
  TerrainIdSchema,
  EdgeDifficultySchema,
  MapPlacementSchema,
  MapPointSchema,
  TokenKindSchema,
  TrailSchema,
  TrailNoteSchema,
  GroupJourneySchema,
  RetinueSchema,
  GroupKindSchema,
  GroupVisibilitySchema,
  GroupControllerSchema,
  GateSchema,
} from '../domain.js';

/**
 * Client -> server commands. Every mutation in the app is one of these,
 * sent over the WebSocket. Each carries a client-generated `id` that the
 * server echoes back in an ack or error.
 */

const base = { id: z.string().min(1).max(64) };

/** Patch schemas are declared default-free: zod v4 `.partial()` re-applies
 * `.default()`s for omitted keys, which would turn a one-field patch into a
 * multi-field reset. */
const GridStylePatchSchema = z
  .object({
    lineColor: z.string(),
    lineOpacity: z.number().min(0).max(1),
    lineWidth: z.number().min(0.5).max(8),
    terrainOpacity: z.number().min(0).max(1),
  })
  .partial();

const EncounterCheckPatchSchema = z
  .object({
    die: z.string(),
    threshold: z.number().int(),
    autoEvery: z.number().int().min(0).max(99),
  })
  .partial();

/** Campaign-wide map defaults; propagated to maps inheriting each field. */
const MapDefaultsPatchSchema = z
  .object({
    sightRadius: z.number().int().min(0).max(10),
    fogMode: z.enum(['manual', 'auto']),
    fogDecay: z.boolean(),
    moveMode: z.enum(['step', 'free']),
    moveApproval: z.boolean(),
    routeExplored: z.boolean(),
    milesPerHex: z.number().min(0).max(1000),
    encounterCheck: EncounterCheckPatchSchema,
  })
  .partial();

const CampaignSettingsPatchSchema = z
  .object({
    description: z.string().max(2000),
    wikiBaseUrl: z.string().max(300),
    ddbCampaignUrl: z.string().max(300),
    vttUrl: z.string().max(300),
    pausePlayerMapSync: z.boolean(),
    stopTravelAtNight: z.boolean(),
    rollVisibility: z.enum(['own', 'all']),
    customTravelModes: z.array(CustomTravelModeSchema),
    /** Whole-list replacement: the client sends the edited list back. */
    retinues: z.array(RetinueSchema).max(50),
    npcTravelHoursPerDay: z.number().min(1).max(24),
    sunriseHour: z.number().min(0).max(23),
    sunsetHour: z.number().min(0).max(24),
    mapDefaults: MapDefaultsPatchSchema,
    /**
     * Calendar and weather table are whole-value replacements (or null to go
     * back to "Day N" / the built-in table), not nested patches — so unlike
     * their siblings they keep their schema defaults, which is what completes
     * the object the server stores verbatim.
     */
    calendar: CalendarConfigSchema.nullable(),
    weatherTable: z.array(WeatherEntrySchema).max(100).nullable(),
    /** Nested patch (issue #146); merged field-wise server-side. */
    ddbGameLog: z
      .object({
        enabled: z.boolean(),
        campaignId: z.string().max(40),
        campaignName: z.string().max(120),
        userId: z.string().max(40),
        countAsSearch: z.boolean(),
      })
      .partial(),
    /**
     * Plugin switches and settings, merged per plugin id server-side; the
     * server sanitizes `config` against the plugin's manifest.
     */
    plugins: z.record(
      z.string().max(40),
      z.object({
        enabled: z.boolean().optional(),
        config: z.record(z.string().max(60), z.unknown()).optional(),
      }),
    ),
  })
  .partial();

const CharacterExtraPatchSchema = z
  .object({
    bio: z.string().max(5000),
    appearance: z.string().max(5000),
    goals: z.string().max(5000),
    inventory: z.string().max(5000),
    notes: z.string().max(5000),
  })
  .partial();

const CharacterPatchSchema = z
  .object({
    name: z.string().min(1).max(60),
    color: z.string().regex(/^#[0-9a-fA-F]{6}$/),
    glyph: z.string().max(8),
    speed: z.number().int().min(0).max(120),
    skills: z.record(z.string(), z.number().int().min(-10).max(20)),
    proficiencies: z.array(z.string().max(40)).max(60),
    ddbId: z.string().nullable(),
    extra: CharacterExtraPatchSchema,
  })
  .partial();

const CellsSchema = z
  .array(z.object({ q: z.number().int(), r: z.number().int() }))
  .min(1)
  .max(80000);

// --- campaign ---------------------------------------------------------------

export const CampaignUpdateCommand = z.object({
  ...base,
  kind: z.literal('campaign.update'),
  name: z.string().min(1).max(120).optional(),
  settings: CampaignSettingsPatchSchema.optional(),
});

/**
 * DM only: mint a fresh player or DM invite secret. Every link built from the
 * old secret stops working; already-seated browsers keep their seat cookie.
 * Rotating the DM key also invalidates integration/MCP Bearer tokens.
 */
export const CampaignRotateKeyCommand = z.object({
  ...base,
  kind: z.literal('campaign.rotateKey'),
  which: z.enum(['player', 'dm']),
});

// --- maps -------------------------------------------------------------------

export const MapCreateCommand = z.object({
  ...base,
  kind: z.literal('map.create'),
  name: z.string().min(1).max(120),
  orientation: z.enum(['pointy', 'flat']).default('flat'),
  hexSize: z.number().min(4).max(512).default(48),
});

export const MapUpdateCommand = z.object({
  ...base,
  kind: z.literal('map.update'),
  mapId: z.string(),
  patch: z
    .object({
      name: z.string().min(1).max(120),
      orientation: z.enum(['pointy', 'flat']),
      hexSize: z.number().min(4).max(512),
      originX: z.number(),
      originY: z.number(),
      gridStyle: GridStylePatchSchema,
      sightRadius: z.number().int().min(0).max(10),
      fogMode: z.enum(['manual', 'auto']),
      fogDecay: z.boolean(),
      moveMode: z.enum(['step', 'free']),
      moveApproval: z.boolean(),
      routeExplored: z.boolean(),
      milesPerHex: z.number().min(0).max(1000),
      encounterCheck: EncounterCheckPatchSchema,
      sortOrder: z.number().int(),
    })
    .partial(),
});

/**
 * Link a map setting to the campaign default (`inherit: true` copies the
 * current default in immediately) or cut it loose as map-specific.
 */
export const MapSetInheritCommand = z.object({
  ...base,
  kind: z.literal('map.setInherit'),
  mapId: z.string(),
  field: z.enum(INHERITABLE_MAP_FIELDS),
  inherit: z.boolean(),
});

export const MapDeleteCommand = z.object({
  ...base,
  kind: z.literal('map.delete'),
  mapId: z.string(),
});

export const MapSetActiveCommand = z.object({
  ...base,
  kind: z.literal('map.setActive'),
  mapId: z.string(),
});

// --- image layers -----------------------------------------------------------

export const ImageLayerUpdateCommand = z.object({
  ...base,
  kind: z.literal('imageLayer.update'),
  layerId: z.string(),
  patch: z
    .object({
      name: z.string().max(120),
      x: z.number(),
      y: z.number(),
      scale: z.number().min(0.01).max(100),
      opacity: z.number().min(0).max(1),
      z: z.number().int(),
      dmOnly: z.boolean(),
      visible: z.boolean(),
    })
    .partial(),
});

export const ImageLayerDeleteCommand = z.object({
  ...base,
  kind: z.literal('imageLayer.delete'),
  layerId: z.string(),
});

// --- terrain ----------------------------------------------------------------

export const TerrainPaintCommand = z.object({
  ...base,
  kind: z.literal('terrain.paint'),
  mapId: z.string(),
  cells: CellsSchema,
  /** null erases. */
  terrain: TerrainIdSchema.nullable(),
});

/**
 * DM: mark (or clear, with `difficulty: null`) directed hex edges. Each entry
 * is "leaving (q, r) toward direction `dir`"; the opposite crossing is its
 * own entry, so a one-way climb is one entry and a wall both ways is two.
 */
export const EdgeSetCommand = z.object({
  ...base,
  kind: z.literal('edge.set'),
  mapId: z.string(),
  edges: z
    .array(
      z.object({
        q: z.number().int(),
        r: z.number().int(),
        dir: z.number().int().min(0).max(5),
        difficulty: EdgeDifficultySchema.nullable(),
      }),
    )
    .min(1)
    .max(20000),
});

// --- fog --------------------------------------------------------------------

export const FogSetCommand = z.object({
  ...base,
  kind: z.literal('fog.set'),
  mapId: z.string(),
  cells: CellsSchema,
  state: FogStateSchema,
});

// --- tokens -----------------------------------------------------------------

export const TokenCreateCommand = z.object({
  ...base,
  kind: z.literal('token.create'),
  mapId: z.string(),
  q: z.number().int(),
  r: z.number().int(),
  tokenKind: TokenKindSchema,
  characterId: z.string().nullable().default(null),
  label: z.string().max(60).default(''),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/).default('#e05555'),
  glyph: z.string().max(8).default(''),
  playerVisible: z.boolean().default(true),
  // Retinue fields (optional, not defaulted: a default here would be required
  // in CommandInput and break every existing call site).
  retinueId: z.string().nullable().optional(),
  icon: z.string().max(120).optional(),
  travelMode: z.string().max(40).nullable().optional(),
  pace: TravelPaceSchema.nullable().optional(),
  visibleThroughFog: z.boolean().optional(),
  note: z.string().max(300).optional(),
  /** Start the new member on its group's standing journey (#198). */
  journey: z.boolean().optional(),
  /** What it carries (#200). */
  cargo: z.object({ label: z.string().max(60), value: z.number().min(0).max(1_000_000_000) }).nullable().optional(),
});

export const TokenUpdateCommand = z.object({
  ...base,
  kind: z.literal('token.update'),
  tokenId: z.string(),
  patch: z
    .object({
      label: z.string().max(60),
      color: z.string().regex(/^#[0-9a-fA-F]{6}$/),
      glyph: z.string().max(8),
      playerVisible: z.boolean(),
      characterId: z.string().nullable(),
      partyId: z.string().nullable(),
      retinueId: z.string().nullable(),
      icon: z.string().max(120),
      travelMode: z.string().max(40).nullable(),
      pace: TravelPaceSchema.nullable(),
      loop: z.boolean(),
      encounterEveryMiles: z.number().min(0.1).max(10000).nullable(),
      layTracks: z.boolean(),
      tracksGate: GateSchema,
      tracksDcPerDay: z.number().min(0).max(30),
      tracksExpireDays: z.number().min(0.1).max(365),
      contentId: z.string().nullable(),
      /** What it carries (#200); null clears it. DM only. */
      cargo: z.object({ label: z.string().max(60), value: z.number().min(0).max(1_000_000_000) }).nullable(),
      observe: z.boolean(),
      observation: z.number().int().min(1).max(40),
      visibleThroughFog: z.boolean(),
      note: z.string().max(300),
    })
    .partial(),
});

/**
 * DM: edit a group and every token in it, on whichever map each one stands.
 * `group` patches the group itself; what members copy or inherit from it
 * (colour, crest, glyph, travel mode, pace) is brought into line on all of
 * them. `members` patches the members directly. One undo entry covers both.
 * Written out field by field: RetinueSchema.partial() would re-apply defaults.
 */
export const GroupUpdateCommand = z.object({
  ...base,
  kind: z.literal('group.update'),
  groupId: z.string(),
  group: z
    .object({
      name: z.string().min(1).max(60),
      kind: GroupKindSchema,
      holder: z.string().max(60),
      faction: z.string().max(60),
      color: z.string().regex(/^#[0-9a-fA-F]{6}$/),
      icon: z.string().max(120),
      glyph: z.string().max(8),
      travelMode: z.string().max(40).nullable(),
      pace: TravelPaceSchema.nullable(),
      wikiPage: z.string().max(300),
      playerVisibility: GroupVisibilitySchema.nullable(),
      controllers: z.array(GroupControllerSchema).max(20),
      /** Members route along secret roads (#197). */
      secretRoads: z.boolean(),
      /** The journey new members inherit (#198); null clears it. */
      journey: GroupJourneySchema.nullable(),
      /** What a member does at the end of a route (#200). */
      onArrival: z.enum(['stay', 'deliver']),
      /** Report a member sharing a hex with the party, and the numbers its surprise roll uses (#199). */
      meetsParty: z.boolean(),
      stealth: z.number().int().min(-10).max(30),
      passivePerception: z.number().int().min(1).max(40),
      /** The DM correcting the count by hand (#200). */
      tally: z.object({
        delivered: z.number().min(0),
        deliveredCount: z.number().int().min(0),
        lost: z.number().min(0),
        lostCount: z.number().int().min(0),
      }),
    })
    .partial()
    .optional(),
  members: TokenUpdateCommand.shape.patch
    .pick({
      playerVisible: true,
      visibleThroughFog: true,
      partyId: true,
      loop: true,
      encounterEveryMiles: true,
      layTracks: true,
      tracksGate: true,
      tracksDcPerDay: true,
      tracksExpireDays: true,
      observe: true,
      observation: true,
      note: true,
    })
    .optional(),
});

/**
 * DM: put every member of a group back on the group's standing journey
 * (#198), each from where it stands. Changing the journey does not re-route
 * members already walking; this does, on purpose.
 */
export const GroupRerouteCommand = z.object({
  ...base,
  kind: z.literal('group.reroute'),
  groupId: z.string(),
});

/**
 * DM: a mover was intercepted (#200). It is removed from the map and its
 * cargo is added to its group's `lost` count. One undo entry.
 */
export const TokenInterceptCommand = z.object({
  ...base,
  kind: z.literal('token.intercept'),
  tokenId: z.string(),
});

/**
 * DM: plan an NPC's journey. The server strings the waypoints together with
 * the same routing a party move uses (explored route when the map has one,
 * straight line otherwise) and stores the hexes still to walk on the token;
 * the token then advances as the campaign clock runs. Empty waypoints cancel
 * the journey where it stands.
 */
export const TokenRouteCommand = z.object({
  ...base,
  kind: z.literal('token.route'),
  tokenId: z.string(),
  waypoints: z.array(z.object({ q: z.number().int(), r: z.number().int() })).max(50),
  /**
   * The map the waypoints were clicked on, when it is not the token's own:
   * the server converts them through the maps' placements, and the mover
   * crosses the border on the way.
   */
  mapId: z.string().optional(),
  /** Patrol: when the last waypoint is reached, route back through them again. */
  loop: z.boolean().optional(),
});

/**
 * DM: deliver a mover's journal to the party — hexes it passed become
 * explored, clues it noticed become discoveries for the target characters
 * (every character with a PC token on its map when omitted) — or discard
 * it (the courier never arrived). Either way the journal is cleared.
 */
export const TokenReportCommand = z.object({
  ...base,
  kind: z.literal('token.report'),
  tokenId: z.string(),
  discard: z.boolean().optional(),
  characterIds: z.array(z.string()).max(50).optional(),
});

export const TokenMoveCommand = z.object({
  ...base,
  kind: z.literal('token.move'),
  tokenId: z.string(),
  q: z.number().int(),
  r: z.number().int(),
  /** Teleport: no traversal — the explored trail is not drawn. */
  teleport: z.boolean().default(false),
});

/** Player: request a move for DM approval, including voluntary requests on free-move maps. */
export const MoveRequestCommand = z.object({
  ...base,
  kind: z.literal('move.request'),
  tokenId: z.string(),
  q: z.number().int(),
  r: z.number().int(),
  /** Requested mode only: the DM still chooses how to approve the move. */
  teleport: z.boolean().optional(),
});

/** DM: approve or deny a pending move. */
export const MoveResolveCommand = z.object({
  ...base,
  kind: z.literal('move.resolve'),
  tokenId: z.string(),
  approve: z.boolean(),
  /** Approve as a teleport (no explored trail along the path). */
  teleport: z.boolean().default(false),
  /**
   * Approve along the explored route (the default when one exists) or, with
   * `false`, as the straight line the player dragged (issue #130 follow-up).
   * Optional, not defaulted: a default would be required in CommandInput.
   */
  route: z.boolean().optional(),
});

export const TokenDeleteCommand = z.object({
  ...base,
  kind: z.literal('token.delete'),
  tokenId: z.string(),
});

// --- markers ----------------------------------------------------------------

export const MarkerPlaceCommand = z.object({
  ...base,
  kind: z.literal('marker.place'),
  // The ownership and sticker fields are `.optional()` rather than defaulted: a
  // zod default would make them required in `CommandInput` and break every
  // existing `marker.place` call site. The server fills them in (and forces the
  // ownership ones for player seats).
  marker: MarkerSchema.omit({
    id: true,
    playerPlaced: true,
    ownerSeatId: true,
    icon: true,
    scale: true,
  }).extend({
    playerPlaced: z.boolean().optional(),
    ownerSeatId: z.string().nullable().optional(),
    icon: z.string().max(120).optional(),
    scale: z.number().min(0.5).max(3).optional(),
  }),
});

export const MarkerUpdateCommand = z.object({
  ...base,
  kind: z.literal('marker.update'),
  markerId: z.string(),
  patch: z
    .object({
      q: z.number().int(),
      r: z.number().int(),
      glyph: z.string().min(1).max(8),
      icon: z.string().max(120),
      scale: z.number().min(0.5).max(3),
      label: z.string().max(120),
      dmOnly: z.boolean(),
    })
    .partial(),
});

export const MarkerDeleteCommand = z.object({
  ...base,
  kind: z.literal('marker.delete'),
  markerId: z.string(),
});

// --- characters & seats -----------------------------------------------------

export const CharacterCreateCommand = z.object({
  ...base,
  kind: z.literal('character.create'),
  character: CharacterSchema.omit({ id: true }),
});

export const CharacterUpdateCommand = z.object({
  ...base,
  kind: z.literal('character.update'),
  characterId: z.string(),
  patch: CharacterPatchSchema,
});

export const CharacterDeleteCommand = z.object({
  ...base,
  kind: z.literal('character.delete'),
  characterId: z.string(),
});

export const SeatClaimCharacterCommand = z.object({
  ...base,
  kind: z.literal('seat.claimCharacter'),
  characterId: z.string().nullable(),
});

export const SeatRenameCommand = z.object({
  ...base,
  kind: z.literal('seat.rename'),
  name: z.string().min(1).max(60),
});

/** DM: release the character claimed by another seat (stale cookie recovery). */
export const SeatReleaseCharacterCommand = z.object({
  ...base,
  kind: z.literal('seat.releaseCharacter'),
  seatId: z.string(),
});

/** DM: remove a stale seat entirely. */
export const SeatDeleteCommand = z.object({
  ...base,
  kind: z.literal('seat.delete'),
  seatId: z.string(),
});

/**
 * DM: see the table as one character's player does. While set, the DM's
 * snapshots and plugin panels are built exactly as for a player seat holding
 * that character (fog, senses, discoveries, plugin visibility); null exits.
 * In memory only — a reconnect returns the DM to the DM view.
 */
export const SeatViewAsCommand = z.object({
  ...base,
  kind: z.literal('seat.viewAs'),
  characterId: z.string().nullable(),
});

// --- content & clues --------------------------------------------------------

export const ContentUpsertCommand = z.object({
  ...base,
  kind: z.literal('content.upsert'),
  content: z.object({
    id: z.string().nullable(), // null = create
    mapId: z.string(),
    q: z.number().int(),
    r: z.number().int(),
    /**
     * Multi-hex footprint. Optional (not defaulted) so existing senders that
     * don't know about areas — the pin popup's quick toggles — keep the
     * footprint they never touched; the server merges omitted areas.
     */
    area: z.array(z.object({ q: z.number().int(), r: z.number().int() })).max(2000).optional(),
    type: ContentTypeSchema,
    title: z.string().min(1).max(120),
    dmNotes: z.string().max(10000).default(''),
    glyph: z.string().max(8).default(''),
    showLabel: z.boolean().default(false),
    scaleVisibility: z.number().int().min(0).max(2).default(1),
    wikiPage: z.string().max(300).default(''),
    enabled: z.boolean().default(true),
    knownLocation: z.boolean().default(false),
    /** Omitted = keep what's stored (quick toggles and older senders). */
    completed: z.boolean().optional(),
    quest: z.string().max(120).default(''),
    /** Vantage hexes for every clue (issue #123); omitted = keep what's stored. */
    observeFrom: z.array(HexRefSchema).max(2000).optional(),
    clues: z.array(
      // `observeFrom` is re-declared optional: reusing the domain default
      // would make it required in `CommandInput` at every call site.
      ClueSchema.omit({ id: true, contentId: true, observeFrom: true, indicatesDistance: true }).extend({
        id: z.string().nullable().default(null),
        observeFrom: z.array(HexRefSchema).max(2000).optional(),
        indicatesDistance: z.boolean().optional(),
      }),
    ),
  }),
});

/** DM: bulk enable/disable content (quest staging). */
export const ContentSetEnabledCommand = z.object({
  ...base,
  kind: z.literal('content.setEnabled'),
  contentIds: z.array(z.string()).min(1).max(2000),
  enabled: z.boolean(),
});

/** DM: mark content complete (green checkmark on the pin) or clear it. */
export const ContentSetCompletedCommand = z.object({
  ...base,
  kind: z.literal('content.setCompleted'),
  contentIds: z.array(z.string()).min(1).max(2000),
  completed: z.boolean(),
});

/** DM: bulk-assign a quest tag to content. */
export const ContentSetQuestCommand = z.object({
  ...base,
  kind: z.literal('content.setQuest'),
  contentIds: z.array(z.string()).min(1).max(2000),
  quest: z.string().max(120),
});

/** DM: relocate a content entry to another hex. */
export const ContentMoveCommand = z.object({
  ...base,
  kind: z.literal('content.move'),
  contentId: z.string(),
  q: z.number().int(),
  r: z.number().int(),
});

/**
 * DM: grow or shrink a region footprint by whole brush strokes (issue #108).
 * A delta, not a replacement: painting sends only the hexes the stroke
 * touched, so a 200-hex forest never resends its whole payload — and two
 * strokes in flight can't clobber each other. The anchor hex is an implicit
 * member and is silently ignored in both lists.
 */
export const ContentAreaCommand = z
  .object({
    ...base,
    kind: z.literal('content.area'),
    contentId: z.string(),
    add: z.array(HexRefSchema).max(5000).optional(),
    remove: z.array(HexRefSchema).max(5000).optional(),
  })
  .refine((c) => c.add !== undefined || c.remove !== undefined, {
    message: 'content.area needs add or remove',
  });

/**
 * DM: paint one terrain across a region's whole footprint (issue #113).
 * `skipOtherRegions` (default true, server-side — a zod default here would
 * make the field required in `CommandInput` at every call site) leaves the
 * hexes that also belong to ANOTHER region's footprint alone; anchor-only
 * pins are not regions and never block. `terrain: null` erases.
 */
export const ContentApplyTerrainCommand = z.object({
  ...base,
  kind: z.literal('content.applyTerrain'),
  contentId: z.string(),
  terrain: TerrainIdSchema.nullable(),
  skipOtherRegions: z.boolean().optional(),
});

/**
 * DM: mark every crossing of a region's border at once — the canyon whose
 * walls are hard to climb is one action here plus a click per exception
 * with the edge tool. `side` picks which crossings: `leaving` the footprint,
 * `entering` it, or both. `difficulty: null` clears them.
 */
export const ContentApplyEdgesCommand = z.object({
  ...base,
  kind: z.literal('content.applyEdges'),
  contentId: z.string(),
  side: z.enum(['leaving', 'entering', 'both']),
  difficulty: EdgeDifficultySchema.nullable(),
});

/**
 * DM: nest a map. `placement` puts it on a parent (null detaches it);
 * `outline` marks the part of the rectangle that is really the map (empty
 * clears it). Omitted fields are left alone.
 */
export const MapNestCommand = z.object({
  ...base,
  kind: z.literal('map.nest'),
  mapId: z.string(),
  placement: MapPlacementSchema.nullable().optional(),
  outline: z.array(MapPointSchema).max(2000).optional(),
});

/**
 * Any seat: view a different map on this connection (handled per-connection,
 * so two tabs of one seat can show two maps). `null` goes back to following
 * the campaign's active map.
 */
export const ViewMapCommand = z.object({
  ...base,
  kind: z.literal('view.map'),
  mapId: z.string().nullable(),
});

// --- trails -----------------------------------------------------------------

/** DM: create or update a trail (ordered path of push-direction cells). */
export const TrailUpsertCommand = z.object({
  ...base,
  kind: z.literal('trail.upsert'),
  trail: TrailSchema.omit({ kind: true, fade: true, moverId: true, secret: true, notes: true }).extend({
    id: z.string().nullable(),
    kind: z.enum(['tracks', 'road']).optional(),
    /** Road only: a secret road (#197). */
    secret: z.boolean().optional(),
    /** A note without an id is new; the server assigns one. */
    notes: z
      .array(TrailNoteSchema.omit({ id: true }).extend({ id: z.string().min(1).max(40).optional() }))
      .max(12)
      .optional(),
  }),
});

export const TrailDeleteCommand = z.object({
  ...base,
  kind: z.literal('trail.delete'),
  trailId: z.string(),
});

/**
 * DM: auto-generate sensory clues (smoke, din, smells) for every settlement
 * on a map that doesn't already have them. Scaled by the pin's
 * scaleVisibility (2 = city, 1 = town, 0 = village).
 */
export const CluesGenerateCommand = z.object({
  ...base,
  kind: z.literal('clues.generateSettlements'),
  mapId: z.string(),
});

export const ContentDeleteCommand = z.object({
  ...base,
  kind: z.literal('content.delete'),
  contentId: z.string(),
});

export const ClueRevealCommand = z.object({
  ...base,
  kind: z.literal('clue.reveal'),
  clueId: z.string(),
  /** Empty array = all characters. */
  characterIds: z.array(z.string()),
});

export const DiscoveryRevokeCommand = z.object({
  ...base,
  kind: z.literal('discovery.revoke'),
  discoveryId: z.string(),
});

/** Player: share a clue their character discovered with the whole party. */
export const ClueShareCommand = z.object({
  ...base,
  kind: z.literal('clue.share'),
  clueId: z.string(),
});

// --- checks, encounters, narration ------------------------------------------

export const CheckRollCommand = z.object({
  ...base,
  kind: z.literal('check.roll'),
  skill: z.string().min(1),
  dc: z.number().int().min(1).max(40).nullable().default(null),
  /** Explicit character targets; empty = every character with a token on the active map. */
  characterIds: z.array(z.string()),
  /**
   * Search target: roll this check against the clue gates of content on this
   * hex. Matching skill clues within their gate's range of the character are
   * revealed when the roll beats the clue's own DC. Players may target their
   * own character only.
   */
  mapId: z.string().nullable().default(null),
  hex: z.object({ q: z.number().int(), r: z.number().int() }).nullable().default(null),
  // Issue #129 — all optional (a default would make them required in
  // CommandInput at every existing call site).
  /** Extra dice / flat bonuses added to every roll of this check. */
  extras: z.array(RollExtraSchema).max(8).optional(),
  advantage: AdvantageSchema.optional(),
  /** DM group roll: only characters proficient in the skill roll. */
  proficientOnly: z.boolean().optional(),
  /** Player: keep this roll between you and the DM. */
  secret: z.boolean().optional(),
});

/**
 * The DM's call on search results a player's roll turned up (issue #107):
 * share them (they become normal discoveries and reach the player through
 * the usual toast/log/senses path) or withhold them.
 */
export const SearchResolveCommand = z.object({
  ...base,
  kind: z.literal('search.resolve'),
  pendingIds: z.array(z.string()).min(1).max(100),
  approve: z.boolean(),
});

/** Clear one search attempt so its character may roll that skill here again. */
export const SearchClearAttemptCommand = z.object({
  ...base,
  kind: z.literal('search.clearAttempt'),
  attemptId: z.string(),
});

export const EncounterRollCommand = z.object({
  ...base,
  kind: z.literal('encounter.roll'),
  mapId: z.string(),
  /** Hex to resolve terrain from (usually the party's hex). */
  q: z.number().int().nullable().default(null),
  r: z.number().int().nullable().default(null),
  /** Force a specific table; null = choose by terrain. */
  tableId: z.string().nullable().default(null),
  /** Skip the trigger die and roll the table directly. */
  skipCheck: z.boolean().default(false),
});

export const EncounterTableUpsertCommand = z.object({
  ...base,
  kind: z.literal('encounterTable.upsert'),
  table: EncounterTableSchema.extend({ id: z.string().nullable() }),
});

export const EncounterTableDeleteCommand = z.object({
  ...base,
  kind: z.literal('encounterTable.delete'),
  tableId: z.string(),
});

// --- campaign clock ---------------------------------------------------------

/**
 * DM: push the campaign clock forward (rests, downtime, a searched hex).
 * Capped at a year so a fat-fingered entry can't send the party to the
 * far future. Fields stay `.optional()` rather than `.default()`ed — a
 * default would make them required in `CommandInput` at every call site.
 */
export const TimeAdvanceCommand = z.object({
  ...base,
  kind: z.literal('time.advance'),
  minutes: z.number().int().min(1).max(60 * 24 * 365),
  /** Why the clock moved ("camp", "short rest") — shown in the log line. */
  note: z.string().max(200).optional(),
});

/** DM: set the clock absolutely (session bookkeeping, fixing a mistake). */
export const TimeSetCommand = z.object({
  ...base,
  kind: z.literal('time.set'),
  minutes: z.number().int().min(0).max(60 * 24 * 365 * 1000),
});

/** DM: change how fast the party travels. */
export const TimeConfigCommand = z.object({
  ...base,
  kind: z.literal('time.config'),
  travelMode: z.string().min(1).max(40).optional(),
  pace: TravelPaceSchema.optional(),
});

/**
 * DM: force a weather reroll now (issue #79). Weather otherwise rerolls on its
 * own whenever the clock crosses into a new day.
 */
export const WeatherRollCommand = z.object({
  ...base,
  kind: z.literal('weather.roll'),
});

/**
 * DM: undo the most recent undoable change (fog, terrain, moves, edits).
 * `count` (issue #127) pops that many entries in order — "rewind to before
 * that move" from the undo history menu. Optional, not defaulted: a default
 * would make it required in `CommandInput` at every call site.
 */
export const UndoCommand = z.object({
  ...base,
  kind: z.literal('undo'),
  count: z.number().int().min(1).max(100).optional(),
});

export const NarrateCommand = z.object({
  ...base,
  kind: z.literal('narrate'),
  text: z.string().min(1).max(4000),
  /** Empty = all players. */
  seatIds: z.array(z.string()),
});

/** DM: start listening to the linked D&D Beyond campaign's game log (issue #146). */
export const DdbConnectCommand = z.object({
  ...base,
  kind: z.literal('ddb.connect'),
});

/** DM: stop the game-log listener. */
export const DdbDisconnectCommand = z.object({
  ...base,
  kind: z.literal('ddb.disconnect'),
});

/** DM: mark a session boundary (issue #78) — drives recap grouping. */
export const SessionMarkCommand = z.object({
  ...base,
  kind: z.literal('session.mark'),
  action: z.union([z.literal('start'), z.literal('end')]),
});

// ---------------------------------------------------------------------------

export const ClientCommandSchema = z.discriminatedUnion('kind', [
  CampaignUpdateCommand,
  CampaignRotateKeyCommand,
  MapCreateCommand,
  MapUpdateCommand,
  MapSetInheritCommand,
  MapDeleteCommand,
  MapSetActiveCommand,
  ImageLayerUpdateCommand,
  ImageLayerDeleteCommand,
  TerrainPaintCommand,
  EdgeSetCommand,
  FogSetCommand,
  TokenCreateCommand,
  TokenUpdateCommand,
  GroupUpdateCommand,
  GroupRerouteCommand,
  TokenInterceptCommand,
  TokenRouteCommand,
  TokenReportCommand,
  TokenMoveCommand,
  MoveRequestCommand,
  MoveResolveCommand,
  TokenDeleteCommand,
  MarkerPlaceCommand,
  MarkerUpdateCommand,
  MarkerDeleteCommand,
  CharacterCreateCommand,
  CharacterUpdateCommand,
  CharacterDeleteCommand,
  SeatClaimCharacterCommand,
  SeatRenameCommand,
  SeatReleaseCharacterCommand,
  SeatDeleteCommand,
  SeatViewAsCommand,
  ContentUpsertCommand,
  ContentSetEnabledCommand,
  ContentSetCompletedCommand,
  ContentSetQuestCommand,
  ContentMoveCommand,
  ContentAreaCommand,
  ContentApplyTerrainCommand,
  ContentApplyEdgesCommand,
  ViewMapCommand,
  MapNestCommand,
  TrailUpsertCommand,
  TrailDeleteCommand,
  CluesGenerateCommand,
  ContentDeleteCommand,
  ClueRevealCommand,
  DiscoveryRevokeCommand,
  ClueShareCommand,
  CheckRollCommand,
  SearchResolveCommand,
  SearchClearAttemptCommand,
  EncounterRollCommand,
  EncounterTableUpsertCommand,
  EncounterTableDeleteCommand,
  TimeAdvanceCommand,
  TimeSetCommand,
  TimeConfigCommand,
  WeatherRollCommand,
  UndoCommand,
  NarrateCommand,
  SessionMarkCommand,
  DdbConnectCommand,
  DdbDisconnectCommand,
]);

export type ClientCommand = z.infer<typeof ClientCommandSchema>;
export type ClientCommandKind = ClientCommand['kind'];

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
/** A command as built by the client, before the envelope id is attached. */
export type CommandInput = DistributiveOmit<ClientCommand, 'id'>;
