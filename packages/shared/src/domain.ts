import { z } from 'zod';
import { hexDistance, type HexCoord } from './hex/coords.js';
import { PluginSettingsSchema } from './plugins.js';

// ---------------------------------------------------------------------------
// Terrain
// ---------------------------------------------------------------------------

export const TERRAIN_IDS = [
  'plains',
  'forest',
  'hills',
  'mountains',
  'desert',
  'swamp',
  'water',
  'coast',
  'tundra',
  'jungle',
  'urban',
  'badlands',
] as const;

export const TerrainIdSchema = z.enum(TERRAIN_IDS);
export type TerrainId = z.infer<typeof TerrainIdSchema>;

export interface TerrainDef {
  id: TerrainId;
  label: string;
  color: string; // base fill
  glyph: string; // small decorative glyph drawn on the hex
}

export const TERRAINS: Record<TerrainId, TerrainDef> = {
  plains: { id: 'plains', label: 'Plains', color: '#a8c66c', glyph: '' },
  forest: { id: 'forest', label: 'Forest', color: '#4e7a3a', glyph: '♠' },
  hills: { id: 'hills', label: 'Hills', color: '#b5a45c', glyph: '︵' },
  mountains: { id: 'mountains', label: 'Mountains', color: '#8d8578', glyph: '▲' },
  desert: { id: 'desert', label: 'Desert', color: '#e0c988', glyph: '∙' },
  swamp: { id: 'swamp', label: 'Swamp', color: '#5d6e50', glyph: '҂' },
  water: { id: 'water', label: 'Water', color: '#4a7fa5', glyph: '≈' },
  coast: { id: 'coast', label: 'Coast', color: '#7ba7c2', glyph: '~' },
  tundra: { id: 'tundra', label: 'Tundra', color: '#c9d4d6', glyph: '❄' },
  jungle: { id: 'jungle', label: 'Jungle', color: '#2e6b3e', glyph: '❦' },
  urban: { id: 'urban', label: 'Urban', color: '#9a8f9e', glyph: '⌂' },
  badlands: { id: 'badlands', label: 'Badlands', color: '#a5714f', glyph: '×' },
};

// ---------------------------------------------------------------------------
// Skills
// ---------------------------------------------------------------------------

export const CORE_SKILLS = [
  'perception',
  'survival',
  'nature',
  'arcana',
  'religion',
  'history',
  'investigation',
  'insight',
  'stealth',
  'medicine',
] as const;

export type CoreSkill = (typeof CORE_SKILLS)[number];

/** Skill name -> modifier. Core skills plus any custom ones the table adds. */
export const SkillsSchema = z.record(z.string(), z.number().int().min(-10).max(20));
export type Skills = z.infer<typeof SkillsSchema>;

export function passiveScore(skills: Skills, skill: string): number {
  return 10 + (skills[skill] ?? 0);
}

// ---------------------------------------------------------------------------
// Dice rolls (issue #129)
// ---------------------------------------------------------------------------

/** Die sizes a roll can add on top of the d20; 0 stands for a flat modifier. */
export const EXTRA_DICE = [4, 6, 8, 10, 12, 20] as const;

/**
 * One extra term on a check: `+1d4 Guidance`, `-1d6 Bane`, `+2 Bless`. Dice
 * have `sides`; a flat bonus has `sides: 0` and `amount` is the value. `sign`
 * lets a DM apply a penalty die from whatever the encounter is doing.
 */
export const RollExtraSchema = z.object({
  sides: z.number().int().min(0).max(100),
  amount: z.number().int().min(1).max(20),
  sign: z.union([z.literal(1), z.literal(-1)]).default(1),
  label: z.string().max(40).default(''),
});
export type RollExtra = z.infer<typeof RollExtraSchema>;

export const AdvantageSchema = z.enum(['none', 'advantage', 'disadvantage']);
export type Advantage = z.infer<typeof AdvantageSchema>;

/** The full arithmetic of one character's check, kept with the result. */
export const RollDetailSchema = z.object({
  /** Every d20 rolled (two under advantage/disadvantage). */
  rolls: z.array(z.number().int()),
  advantage: AdvantageSchema.default('none'),
  extras: z.array(
    RollExtraSchema.extend({
      rolls: z.array(z.number().int()),
      /** Signed contribution to the total. */
      total: z.number().int(),
    }),
  ),
});
export type RollDetail = z.infer<typeof RollDetailSchema>;

// ---------------------------------------------------------------------------
// Fog
// ---------------------------------------------------------------------------

export const FogStateSchema = z.enum(['hidden', 'explored', 'visible']);
export type FogState = z.infer<typeof FogStateSchema>;

// ---------------------------------------------------------------------------
// Campaign / seats / characters
// ---------------------------------------------------------------------------

/** A campaign-defined travel mode, on top of the built-in list in rules/time. */
export const CustomTravelModeSchema = z.object({
  id: z.string().min(1).max(40),
  name: z.string().min(1).max(60),
  /** Miles per hour at normal pace. */
  mph: z.number().min(0.1).max(500),
  /** Land modes cannot cross water, water modes only water and coast, air anything. */
  medium: z.enum(['land', 'water', 'air']).default('land'),
});
export type CustomTravelMode = z.infer<typeof CustomTravelModeSchema>;

/**
 * Map settings that can be shared campaign-wide. A map lists the ones it
 * follows in `MapInfo.inheritedFields`; the server propagates a changed
 * default into every map inheriting that field (see the map manager, #60).
 * Defaults here mirror the values `map.create` used before inheritance
 * existed, so a brand-new campaign behaves exactly as it always did.
 */
const MapEncounterDefaultsSchema = z.object({
  die: z.string().default('1d20'),
  threshold: z.number().int().default(18),
  autoEvery: z.number().int().min(0).max(99).default(0),
});

export const MapDefaultsSchema = z.object({
  sightRadius: z.number().int().min(0).max(10).default(1),
  fogMode: z.enum(['manual', 'auto']).default('auto'),
  fogDecay: z.boolean().default(false),
  moveMode: z.enum(['step', 'free']).default('free'),
  moveApproval: z.boolean().default(false),
  /**
   * Multi-hex travel across known ground (issue #130): a move of more than
   * one hex follows the shortest route through explored hexes when one
   * exists; in step mode that is the only way to cover distance.
   */
  routeExplored: z.boolean().default(true),
  milesPerHex: z.number().min(0).max(1000).default(6),
  encounterCheck: MapEncounterDefaultsSchema.default(() => MapEncounterDefaultsSchema.parse({})),
});
export type MapDefaults = z.infer<typeof MapDefaultsSchema>;

/** The map fields that can follow the campaign defaults. */
export const INHERITABLE_MAP_FIELDS = [
  'sightRadius',
  'fogMode',
  'fogDecay',
  'moveMode',
  'moveApproval',
  'routeExplored',
  'milesPerHex',
  'encounterCheck',
] as const;
export type InheritableMapField = (typeof INHERITABLE_MAP_FIELDS)[number];

/**
 * A fantasy calendar laid over the campaign clock (issue #79). The clock stays
 * a plain minute count; this is naming only. Every month has the same length
 * (`monthLength`), and festivals are intercalary days that sit *between*
 * months and belong to no month — Harptos's Midwinter and friends. A year is
 * `months.length * monthLength + festivals.length` days long.
 */
export const CalendarFestivalSchema = z.object({
  name: z.string().min(1).max(60),
  /** 0-based index of the month this festival follows. */
  afterMonth: z.number().int().min(0).max(98),
});
export type CalendarFestival = z.infer<typeof CalendarFestivalSchema>;

export const CalendarConfigSchema = z.object({
  name: z.string().min(1).max(60),
  monthLength: z.number().int().min(1).max(99),
  months: z.array(z.string().min(1).max(60)).min(1).max(99),
  /** Year number of campaign day 1. */
  startYear: z.number().int().min(-99999).max(99999),
  /** Rendered after the year: "1492 DR". */
  yearSuffix: z.string().max(12).default(''),
  festivals: z.array(CalendarFestivalSchema).max(99).default([]),
  /** 0-based day-of-year the campaign starts on (0 = the first day). */
  startDayOfYear: z.number().int().min(0).max(9998).default(0),
});
export type CalendarConfig = z.infer<typeof CalendarConfigSchema>;

/** One row of a weather table: rolled value range → the day's weather. */
export const WeatherEntrySchema = z.object({
  min: z.number().int(),
  max: z.number().int(),
  text: z.string().min(1).max(120),
  icon: z.string().max(8).default(''),
});
export type WeatherEntry = z.infer<typeof WeatherEntrySchema>;

/** The weather now, rolled when the clock last crossed into a new day. */
export const WeatherStateSchema = z.object({
  text: z.string().max(120),
  icon: z.string().max(8),
  rolledAtMinutes: z.number().int().min(0),
});
export type WeatherState = z.infer<typeof WeatherStateSchema>;

/** Die rolled against a weather table when the campaign has not set one. */
export const WEATHER_DIE = '1d20';

/**
 * Built-in temperate weather table (1d20), used when a campaign has not
 * configured `settings.weatherTable`. Deliberately fictional colour — nothing
 * mechanical hangs off it yet (pace/encounter hooks are a follow-up).
 */
export const DEFAULT_WEATHER_TABLE: WeatherEntry[] = [
  { min: 1, max: 5, text: 'Clear skies', icon: '☀️' },
  { min: 6, max: 9, text: 'Scattered cloud', icon: '🌤️' },
  { min: 10, max: 12, text: 'Overcast', icon: '☁️' },
  { min: 13, max: 14, text: 'Drizzle', icon: '🌦️' },
  { min: 15, max: 16, text: 'Steady rain', icon: '🌧️' },
  { min: 17, max: 17, text: 'Thick fog', icon: '🌫️' },
  { min: 18, max: 18, text: 'Hard wind', icon: '💨' },
  { min: 19, max: 19, text: 'Thunderstorm', icon: '⛈️' },
  { min: 20, max: 20, text: 'Violent storm', icon: '🌪️' },
];

/**
 * D&D Beyond game-log import (issue #146): which D&D Beyond campaign to
 * listen to, as which user (the DM), and whether an imported skill check
 * counts as a search of the character's hex. The cookie that authenticates
 * the listener is NOT here — it lives server-side, write-only.
 */
export const DdbGameLogSettingsSchema = z.object({
  enabled: z.boolean().default(false),
  campaignId: z.string().max(40).default(''),
  campaignName: z.string().max(120).default(''),
  userId: z.string().max(40).default(''),
  countAsSearch: z.boolean().default(false),
});
export type DdbGameLogSettings = z.infer<typeof DdbGameLogSettingsSchema>;

/** Live state of the listener, DM-only (players get null). */
export const DdbGameLogStatusSchema = z.object({
  /** A cookie is stored for this campaign (its value is never sent). */
  hasSecret: z.boolean(),
  connected: z.boolean(),
  since: z.number().nullable(),
  lastEventAt: z.number().nullable(),
  lastError: z.string().nullable(),
  /** Rolls imported since the server started. */
  imported: z.number().int(),
  /** The last few raw events, truncated, for verifying the feed. */
  recent: z.array(z.string()),
});
export type DdbGameLogStatus = z.infer<typeof DdbGameLogStatusSchema>;

export const TravelPaceSchema = z.enum(['fast', 'normal', 'careful']);
export type TravelPace = z.infer<typeof TravelPaceSchema>;

/**
 * A retinue (faction cell / lance / crew): a named group of NPC tokens that
 * share a colour, a crest and a default travel speed. Tokens join one by
 * `retinueId`; the group itself is campaign data because its members may be
 * spread over several maps.
 */
export const GROUP_KINDS = ['retinue', 'army', 'band', 'caravan', 'beast', 'other'] as const;
export const GroupKindSchema = z.enum(GROUP_KINDS);
export type GroupKind = z.infer<typeof GroupKindSchema>;
export const GROUP_KIND_LABEL: Record<GroupKind, string> = {
  retinue: 'Retinue',
  army: 'Army',
  band: 'Band',
  caravan: 'Caravan',
  beast: 'Beast',
  other: 'Other',
};

/**
 * How players see a group's members on the map and in their Movers panel:
 * `always` wherever they stand, `shared` only while a PC stands on the same
 * hex, `tokens` by each member's own flags (seen through fog, or only where
 * the party can see). A member hidden by the DM (`playerVisible: false`)
 * stays hidden whatever the group says.
 */
export const GROUP_VISIBILITIES = ['always', 'shared', 'tokens'] as const;
export const GroupVisibilitySchema = z.enum(GROUP_VISIBILITIES);
export type GroupVisibility = z.infer<typeof GroupVisibilitySchema>;
export const GROUP_VISIBILITY_LABEL: Record<GroupVisibility, string> = {
  always: 'Always',
  shared: 'Only on a shared hex',
  tokens: 'Per token (fog rules)',
};

/**
 * A player character allowed to command a group's members: plan a route
 * through waypoints (and patrol it), send them to one destination, change
 * their pace. Any of the three also lets them halt a journey they could
 * have given.
 */
export const GroupControllerSchema = z.object({
  characterId: z.string().min(1),
  route: z.boolean().default(false),
  send: z.boolean().default(false),
  pace: z.boolean().default(false),
});
export type GroupController = z.infer<typeof GroupControllerSchema>;

/**
 * What a mover carries (#200): a label and a unit-less value. DM only. A
 * group that delivers on arrival adds the value to its tally.
 */
export const CargoSchema = z.object({
  label: z.string().max(60).default(''),
  value: z.number().min(0).max(1_000_000_000).default(0),
});
export type Cargo = z.infer<typeof CargoSchema>;

/** Who was caught off guard when the party and a mover met (#199). */
export const SurpriseSchema = z.enum(['neither', 'party', 'mover', 'both']);
export type Surprise = z.infer<typeof SurpriseSchema>;

/** A mover's last meeting with the party (#199): when, where, and who was surprised. DM only. */
export const MeetingRecordSchema = z.object({
  at: z.number(),
  mapId: z.string(),
  q: z.number().int(),
  r: z.number().int(),
  surprise: SurpriseSchema,
});
export type MeetingRecord = z.infer<typeof MeetingRecordSchema>;

/** A mover that met the party is not reported again for this long. */
export const MEETING_COOLDOWN_MINUTES = 24 * 60;

/**
 * A group's running count of what its members carried (#200): cargo that
 * reached the end of a route, and cargo lost with a member that was
 * intercepted. Values are sums of `Cargo.value`; counts are members.
 */
export const GroupTallySchema = z.object({
  delivered: z.number().min(0).default(0),
  deliveredCount: z.number().int().min(0).default(0),
  lost: z.number().min(0).default(0),
  lostCount: z.number().int().min(0).default(0),
});
export type GroupTally = z.infer<typeof GroupTallySchema>;
export const EMPTY_TALLY: GroupTally = { delivered: 0, deliveredCount: 0, lost: 0, lostCount: 0 };

/**
 * A group's standing journey (#198): the route its members run. A new member
 * picks it up from where it stands, so feeding a route with a fresh caravan
 * is one call. Waypoints are in `mapId`'s grid; a member on a connected map
 * gets them restated in its own.
 */
export const GroupJourneySchema = z.object({
  mapId: z.string(),
  /** Where new members appear when the spawner names no place. */
  start: z.object({ q: z.number().int(), r: z.number().int() }).nullable().default(null),
  waypoints: z.array(z.object({ q: z.number().int(), r: z.number().int() })).min(1).max(50),
  /** Members patrol it (loop) rather than stop at the end. */
  loop: z.boolean().default(false),
});
export type GroupJourney = z.infer<typeof GroupJourneySchema>;

/** Longest token label. */
export const TOKEN_LABEL_MAX = 60;

/**
 * The next label of a numbered series (#198): "Caravan" → "Caravan 7" when
 * the highest "Caravan N" among `labels` is 6. The base is shortened to keep
 * the number inside the label limit, and the same shortened base is what
 * existing members are matched against, so a long name still counts up.
 */
export function nextSeriesLabel(base: string, labels: Iterable<string>): string {
  const all = [...labels].map((l) => l.toLowerCase());
  // Room for the separator and the number; one more digit if we roll over.
  for (let digits = 1; digits <= 9; digits++) {
    const stem = base.slice(0, TOKEN_LABEL_MAX - 1 - digits).trimEnd();
    const low = `${stem.toLowerCase()} `;
    let highest = 0;
    for (const l of all) {
      if (!l.startsWith(low)) continue;
      const rest = l.slice(low.length);
      if (!/^[0-9]+$/.test(rest)) continue;
      highest = Math.max(highest, Number(rest));
    }
    const label = `${stem} ${highest + 1}`;
    if (label.length <= TOKEN_LABEL_MAX) return label;
  }
  return base.slice(0, TOKEN_LABEL_MAX);
}

export const RetinueSchema = z.object({
  id: z.string().min(1).max(40),
  name: z.string().min(1).max(60),
  /** What sort of group: a faction retinue, an army, a cultist band, a roaming beast… */
  kind: GroupKindSchema.default('retinue'),
  /** Who commands it (a PC name, usually). Display only. */
  holder: z.string().max(60).default(''),
  faction: z.string().max(60).default(''),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/),
  /** Crest: sticker id (`<category>/<slug>`); `glyph` is the fallback. */
  icon: z.string().max(120).default(''),
  glyph: z.string().max(8).default(''),
  /** Members' default travel mode (built-in or campaign custom id); null = on foot. */
  travelMode: z.string().max(40).nullable().default(null),
  /** Members' default pace; null = normal. */
  pace: TravelPaceSchema.nullable().default(null),
  wikiPage: z.string().max(300).default(''),
  /** Player visibility; null = by kind (a retinue `always`, anything else `tokens`). */
  playerVisibility: GroupVisibilitySchema.nullable().default(null),
  /** Player characters who may command the members, and how. */
  controllers: z.array(GroupControllerSchema).max(20).default([]),
  /**
   * Members route along secret roads (#197). Off by default: a group the
   * players command or can watch would trace the hidden way for them.
   */
  secretRoads: z.boolean().default(false),
  /** DM only: the journey new members inherit (#198); null = none. */
  journey: GroupJourneySchema.nullable().default(null),
  /**
   * DM only (#200): what happens when a member finishes a route that is not
   * a patrol. `deliver` removes it and adds its cargo to the tally.
   */
  onArrival: z.enum(['stay', 'deliver']).default('stay'),
  /** DM only: the running count of cargo delivered and lost. */
  tally: GroupTallySchema.default(EMPTY_TALLY),
  /**
   * DM only (#199): report it when a member and the party share a hex at the
   * same moment. Off by default, so a town full of NPC tokens stays quiet.
   */
  meetsParty: z.boolean().default(false),
  /** DM only: the members' Stealth modifier, rolled against the party's best passive Perception. */
  stealth: z.number().int().min(-10).max(30).default(0),
  /** DM only: the members' passive Perception, which the party's Stealth roll has to reach. */
  passivePerception: z.number().int().min(1).max(40).default(10),
});
export type Retinue = z.infer<typeof RetinueSchema>;

/** A group's effective player visibility (`playerVisibility`, else by kind). */
export function groupPlayerVisibility(group: Pick<Retinue, 'kind' | 'playerVisibility'>): GroupVisibility {
  return group.playerVisibility ?? (group.kind === 'retinue' ? 'always' : 'tokens');
}

/** What a character may do with a group's members; null = nothing. */
export function groupControlFor(
  group: Pick<Retinue, 'controllers'> | null | undefined,
  characterId: string | null | undefined,
): GroupController | null {
  if (!group || !characterId) return null;
  const c = (group.controllers ?? []).find((x) => x.characterId === characterId);
  return c && (c.route || c.send || c.pace) ? c : null;
}

export const CampaignSettingsSchema = z.object({
  /** Free text shown on the join screen. */
  description: z.string().max(2000).default(''),
  /** Retinues (faction cells) whose members travel on the campaign clock. */
  retinues: z.array(RetinueSchema).max(50).default([]),
  /**
   * Hours per day an NPC on a route actually travels, counted from sunrise.
   * Clock minutes outside that window bank no distance, so a party that
   * camps for the night does not teleport every traveller across the map.
   */
  npcTravelHoursPerDay: z.number().min(1).max(24).default(8),
  /** Base URL for wiki links on content (page titles are appended). */
  wikiBaseUrl: z.string().max(300).default(''),
  /** Link to the campaign on D&D Beyond, shown to the party (Party tab). */
  ddbCampaignUrl: z.string().max(300).default(''),
  /** Link to the table's VTT (Maps, Foundry, …), shown to the party. */
  vttUrl: z.string().max(300).default(''),
  /** Extra travel modes for the campaign clock. */
  customTravelModes: z.array(CustomTravelModeSchema).default([]),
  /** Hour of day (0-23) the sun rises; drives day/night derivation. */
  sunriseHour: z.number().min(0).max(23).default(6),
  /** Hour of day (0-24) the sun sets. */
  sunsetHour: z.number().min(0).max(24).default(20),
  /**
   * Prep mode: while true, players keep seeing the map layers (terrain,
   * markers, content, images, trails) as they were when the pause began;
   * DM edits stay invisible until the pause is lifted. Tokens, fog and the
   * log stay live throughout.
   */
  pausePlayerMapSync: z.boolean().default(false),
  /**
   * Who sees players' skill rolls (issue #129): `own` = a player sees only
   * their own character's rolls (the original rule); `all` = everyone sees
   * everyone's, D&D Beyond style. A player can still roll "DM only".
   */
  rollVisibility: z.enum(['own', 'all']).default('own'),
  /** Campaign-wide map settings; maps opt in per field via inheritedFields. */
  mapDefaults: MapDefaultsSchema.default(() => MapDefaultsSchema.parse({})),
  /**
   * Routed travel halts at nightfall (issue #130): a journey through explored
   * hexes that would still be under way after sunset stops at the last hex
   * reached in daylight, and the DM sets out again the next day. A party that
   * departs after dark has chosen night travel and is not stopped.
   */
  stopTravelAtNight: z.boolean().default(false),
  /** Fantasy calendar naming for the clock; null renders plain "Day N". */
  calendar: CalendarConfigSchema.nullable().default(null),
  /** Weather table rolled at dawn; null uses DEFAULT_WEATHER_TABLE. */
  weatherTable: z.array(WeatherEntrySchema).max(100).nullable().default(null),
  /** D&D Beyond game-log import (issue #146). */
  ddbGameLog: DdbGameLogSettingsSchema.default(() => DdbGameLogSettingsSchema.parse({})),
  /**
   * Per-campaign plugin switches and settings, keyed by plugin id (see
   * `plugins.ts`). Players see `enabled` only — `config` is DM-only.
   */
  plugins: z.record(z.string(), PluginSettingsSchema).default({}),
});
export type CampaignSettings = z.infer<typeof CampaignSettingsSchema>;

/**
 * The campaign clock. `minutes` is in-game minutes since campaign start, so
 * day/hour arithmetic is pure integer math and a calendar can be layered on
 * later (issue #79). Campaigns begin at 8:00 AM on day 1.
 */
export const CampaignTimeSchema = z.object({
  minutes: z.number().int().min(0).default(8 * 60),
  /** Travel mode id — a built-in or one of settings.customTravelModes. */
  travelMode: z.string().min(1).max(40).default('foot'),
  pace: TravelPaceSchema.default('normal'),
  /**
   * Where the party stands and when they got there (clock minutes), so time
   * spent lingering can be credited to that hex when they leave.
   */
  partyHex: z
    .object({
      mapId: z.string(),
      q: z.number().int(),
      r: z.number().int(),
      arrivedMinutes: z.number().int().min(0),
    })
    .nullable()
    .default(null),
  /**
   * The current weather, rerolled whenever the clock crosses into a new day
   * (issue #79). Null until the first roll — brand-new campaigns and any
   * campaign that predates the feature.
   */
  weather: WeatherStateSchema.nullable().default(null),
});
export type CampaignTime = z.infer<typeof CampaignTimeSchema>;

export const CampaignSchema = z.object({
  id: z.string(),
  name: z.string().min(1).max(120),
  activeMapId: z.string().nullable(),
  settings: CampaignSettingsSchema,
  /** Visible to everyone: players see the clock too. */
  time: CampaignTimeSchema,
});
export type Campaign = z.infer<typeof CampaignSchema>;

export const SeatRoleSchema = z.enum(['dm', 'player']);
export type SeatRole = z.infer<typeof SeatRoleSchema>;

/** Public view of a seat (no auth token). */
export const SeatPublicSchema = z.object({
  id: z.string(),
  role: SeatRoleSchema,
  name: z.string(),
  characterId: z.string().nullable(),
  online: z.boolean(),
  /** True when the seat is bound to a login, so its player can return from any device. */
  hasLogin: z.boolean().default(false),
});
export type SeatPublic = z.infer<typeof SeatPublicSchema>;

/**
 * Player-editable free-form character info. Kept as plain strings — the
 * `notes` field is the storage shape the future wiki-notes sync (issue #64)
 * will read from, so it stays a simple string rather than rich content.
 */
export const CharacterExtraSchema = z.object({
  bio: z.string().max(5000).default(''),
  appearance: z.string().max(5000).default(''),
  goals: z.string().max(5000).default(''),
  inventory: z.string().max(5000).default(''),
  notes: z.string().max(5000).default(''),
});
export type CharacterExtra = z.infer<typeof CharacterExtraSchema>;

export const CharacterSchema = z.object({
  id: z.string(),
  name: z.string().min(1).max(60),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/),
  glyph: z.string().max(8),
  speed: z.number().int().min(0).max(120).default(30),
  skills: SkillsSchema,
  /**
   * Skills the character is proficient in (issue #129): the DM's "proficient
   * only" group roll targets these. Synced from D&D Beyond when available,
   * editable on the sheet.
   */
  proficiencies: z.array(z.string()).default([]),
  /** D&D Beyond character id, for one-click skill sync (public sheets only). */
  ddbId: z.string().nullable().default(null),
  /** Player-editable sheet extras: bio, appearance, goals, inventory, notes. */
  extra: CharacterExtraSchema.default({ bio: '', appearance: '', goals: '', inventory: '', notes: '' }),
});
export type Character = z.infer<typeof CharacterSchema>;

// ---------------------------------------------------------------------------
// Maps
// ---------------------------------------------------------------------------

export const GridStyleSchema = z.object({
  lineColor: z.string().default('#000000'),
  lineOpacity: z.number().min(0).max(1).default(0.35),
  lineWidth: z.number().min(0.5).max(8).default(1.5),
  terrainOpacity: z.number().min(0).max(1).default(0.55),
});
export type GridStyle = z.infer<typeof GridStyleSchema>;

export const MoveModeSchema = z.enum(['step', 'free']);
export const FogModeSchema = z.enum(['manual', 'auto']);

export const EncounterCheckConfigSchema = z.object({
  /** Die rolled for the encounter check, e.g. "1d20". */
  die: z.string().default('1d20'),
  /** An encounter occurs when the roll is >= this threshold. */
  threshold: z.number().int().default(18),
  /** Auto-roll a check every N hexes of party travel (0 = off). */
  autoEvery: z.number().int().min(0).max(99).default(0),
  /** Server-managed: hexes travelled since the last auto check. */
  hexesSinceCheck: z.number().int().min(0).default(0),
});
export type EncounterCheckConfig = z.infer<typeof EncounterCheckConfigSchema>;

/**
 * Where a child map sits on its parent: child world pixels × `scale` +
 * (`x`, `y`) = parent world pixels. Set by dragging and sizing the child
 * over the parent (see `shared/rules/nesting.ts`).
 */
export const MapPlacementSchema = z.object({
  parentId: z.string(),
  x: z.number(),
  y: z.number(),
  scale: z.number().min(0.0001).max(10000),
});
export type MapPlacement = z.infer<typeof MapPlacementSchema>;

export const MapPointSchema = z.object({ x: z.number(), y: z.number() });

export const MapInfoSchema = z.object({
  id: z.string(),
  name: z.string().min(1).max(120),
  orientation: z.enum(['pointy', 'flat']),
  /** Hex circumradius in world pixels. */
  hexSize: z.number().min(4).max(512),
  originX: z.number(),
  originY: z.number(),
  gridStyle: GridStyleSchema,
  /** Hexes revealed around a PC token when fogMode is auto. */
  sightRadius: z.number().int().min(0).max(10).default(1),
  fogMode: FogModeSchema.default('auto'),
  /** Whether previously-visible hexes decay to explored when unobserved. */
  fogDecay: z.boolean().default(true),
  moveMode: MoveModeSchema.default('free'),
  /** Player moves become requests the DM approves (turn-based travel). */
  moveApproval: z.boolean().default(false),
  /** Long moves follow the shortest route through explored hexes (#130). */
  routeExplored: z.boolean().default(true),
  /** Real-world miles per hex, for display. */
  milesPerHex: z.number().min(0).max(1000).default(6),
  encounterCheck: EncounterCheckConfigSchema,
  sortOrder: z.number().int().default(0),
  /**
   * Names of settings this map takes from `campaign.settings.mapDefaults`
   * (see INHERITABLE_MAP_FIELDS). The value below is always concrete — the
   * server writes the default through on change — so readers never resolve
   * inheritance themselves. Editing a field here drops it from this list.
   */
  inheritedFields: z.array(z.string()).default([]),
  /** The parent map this one is a detailed part of, and where it lies on it. */
  placement: MapPlacementSchema.nullable().default(null),
  /**
   * The part of the (rectangular) map that is really the map: a polygon in
   * world pixels. Fewer than three points means the whole map counts.
   */
  outline: z.array(MapPointSchema).max(2000).default([]),
});
export type MapInfo = z.infer<typeof MapInfoSchema>;
/** The two nesting fields as stored together (the map row's `nesting` JSON). */
export const MapNestingSchema = MapInfoSchema.pick({ placement: true, outline: true });

export const ImageLayerSchema = z.object({
  id: z.string(),
  mapId: z.string(),
  /** URL path under /uploads. */
  path: z.string(),
  name: z.string().default('Map image'),
  x: z.number().default(0),
  y: z.number().default(0),
  scale: z.number().min(0.01).max(100).default(1),
  opacity: z.number().min(0).max(1).default(1),
  z: z.number().int().default(0),
  dmOnly: z.boolean().default(false),
  /** Overlay toggle: hidden for everyone when false. */
  visible: z.boolean().default(true),
});
export type ImageLayer = z.infer<typeof ImageLayerSchema>;

/** A painted hex cell. Unpainted hexes have no entry. */
export const HexCellSchema = z.object({
  q: z.number().int(),
  r: z.number().int(),
  terrain: TerrainIdSchema,
});
export type HexCell = z.infer<typeof HexCellSchema>;

// ---------------------------------------------------------------------------
// Hex edges (terrain difficulty)
// ---------------------------------------------------------------------------

/**
 * How hard it is to cross ONE edge of a hex in ONE direction. Difficulty is a
 * property of the crossing, not of either hex: climbing out of a canyon is
 * difficult, walking back down into it is not, and the same two terrains can
 * meet at a gentle slope elsewhere. `difficult` costs one extra hex of effort,
 * `very_difficult` two, `impassable` cannot be walked at all (a cliff, an
 * unfordable river) — the DM can still teleport across.
 */
export const EDGE_DIFFICULTIES = ['difficult', 'very_difficult', 'impassable'] as const;
export const EdgeDifficultySchema = z.enum(EDGE_DIFFICULTIES);
export type EdgeDifficulty = z.infer<typeof EdgeDifficultySchema>;

/** Extra hexes of effort to cross an edge of each difficulty; Infinity = not walkable. */
export const EDGE_EXTRA_COST: Record<EdgeDifficulty, number> = {
  difficult: 1,
  very_difficult: 2,
  impassable: Infinity,
};

export const EDGE_DIFFICULTY_LABELS: Record<EdgeDifficulty, string> = {
  difficult: 'Difficult',
  very_difficult: 'Very difficult',
  impassable: 'Impassable',
};

/**
 * A marked edge: leaving hex (q, r) toward its neighbour in direction `dir`
 * (an index into `HEX_DIRECTIONS`, counter-clockwise from east) has this
 * difficulty. The opposite crossing is a separate edge — absent means normal.
 * Sparse: only marked edges have an entry.
 */
export const HexEdgeSchema = z.object({
  q: z.number().int(),
  r: z.number().int(),
  dir: z.number().int().min(0).max(5),
  difficulty: EdgeDifficultySchema,
});
export type HexEdge = z.infer<typeof HexEdgeSchema>;

/** A player's declared move awaiting DM approval (in-memory, per map). */
export const PendingMoveSchema = z.object({
  tokenId: z.string(),
  fromQ: z.number().int(),
  fromR: z.number().int(),
  toQ: z.number().int(),
  toR: z.number().int(),
  seatId: z.string(),
  label: z.string(),
  color: z.string(),
  at: z.number(),
  /** Hexes along the explored route the move would take; null = straight line (#130). */
  routeHexes: z.number().int().nullable().default(null),
  /** Player's requested mode; only a DM resolution can actually teleport. */
  teleport: z.boolean().default(false),
});
export type PendingMove = z.infer<typeof PendingMoveSchema>;

export const FogCellSchema = z.object({
  q: z.number().int(),
  r: z.number().int(),
  state: FogStateSchema,
});
export type FogCell = z.infer<typeof FogCellSchema>;

export const GateSchema = z.discriminatedUnion('kind', [
  /** Revealed to any character whose token enters the content hex. */
  z.object({ kind: z.literal('auto') }),
  /**
   * Revealed when a character within `maxDistance` hexes has
   * passive skill >= dc (mode 'passive'), or via a DM-triggered roll
   * (mode 'active').
   */
  z.object({
    kind: z.literal('skill'),
    skill: z.string().min(1),
    dc: z.number().int().min(1).max(40),
    maxDistance: z.number().int().min(0).max(30),
    mode: z.enum(['passive', 'active']).default('passive'),
  }),
  /** Only the DM can reveal it. */
  z.object({ kind: z.literal('manual') }),
]);
export type Gate = z.infer<typeof GateSchema>;

// ---------------------------------------------------------------------------
// Tokens & markers
// ---------------------------------------------------------------------------

export const TokenKindSchema = z.enum(['pc', 'npc']);
export type TokenKind = z.infer<typeof TokenKindSchema>;

/**
 * What a mover that observes has seen on its journey and not yet reported:
 * hexes passed, and clues its observation score opened. Delivered to the
 * party as a report (fog + discoveries) by the DM — or lost with the mover.
 */
export const JournalEntrySchema = z.object({
  at: z.number(),
  /** The map the hex is on; absent on entries from before movers could change maps. */
  mapId: z.string().optional(),
  q: z.number().int(),
  r: z.number().int(),
  kind: z.enum(['hex', 'clue']),
  clueId: z.string().optional(),
  contentId: z.string().optional(),
  contentTitle: z.string().optional(),
  text: z.string().optional(),
  direction: z.string().nullable().optional(),
  distance: z.number().int().nullable().optional(),
  locates: z.boolean().optional(),
});
export type JournalEntry = z.infer<typeof JournalEntrySchema>;

export const TokenSchema = z.object({
  id: z.string(),
  mapId: z.string(),
  q: z.number().int(),
  r: z.number().int(),
  kind: TokenKindSchema,
  characterId: z.string().nullable(),
  label: z.string().max(60),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/),
  glyph: z.string().max(8),
  playerVisible: z.boolean().default(true),
  /** Tokens sharing a partyId move together; any member's move shifts the group. */
  partyId: z.string().nullable().default(null),
  /** Retinue (faction cell) this NPC belongs to; see `CampaignSettings.retinues`. */
  retinueId: z.string().nullable().default(null),
  /** Sticker id drawn in place of the glyph (a retinue crest, typically). */
  icon: z.string().max(120).default(''),
  /** Own travel mode; null falls back to the retinue's, then on foot. */
  travelMode: z.string().max(40).nullable().default(null),
  /** Own pace; null falls back to the retinue's, then normal. */
  pace: TravelPaceSchema.nullable().default(null),
  /**
   * Players see a `playerVisible` NPC only where the party can see (fog
   * `visible`). A retinue member reports its own position, so it may be
   * shown wherever it stands.
   */
  visibleThroughFog: z.boolean().default(false),
  /** DM only: short posting / orders ("Hold Boareskyr Bridge"). */
  note: z.string().max(300).default(''),
  /**
   * DM only: the hexes still to be walked, in order (the current hex is not
   * included). An NPC with a route advances along it as the campaign clock
   * runs — see `advanceTravellers` on the server.
   */
  route: z.array(z.object({ q: z.number().int(), r: z.number().int() })).max(5000).default([]),
  /** DM only: clock minutes of travel banked toward the next hex of `route`. */
  travelCredit: z.number().min(0).default(0),
  /** DM only: the waypoints the route was planned through (kept for looping). */
  waypoints: z.array(z.object({ q: z.number().int(), r: z.number().int() })).max(50).default([]),
  /** DM only: when the route ends, plan it again through the waypoints (a patrol). */
  loop: z.boolean().default(false),
  /** DM only: roll on the terrain's encounter table every this many miles; null = never. */
  encounterEveryMiles: z.number().min(0.1).max(10000).nullable().default(null),
  /** DM only: miles walked since the last encounter roll. */
  encounterMiles: z.number().min(0).default(0),
  /** DM only: lay a tracks trail (`tracks:<id>`) behind the mover as it travels. */
  layTracks: z.boolean().default(false),
  /** DM only: how a cell of its tracks is noticed when fresh. */
  tracksGate: GateSchema.default({ kind: 'auto' }),
  /** DM only: DC added per day of age (skill gates), and days until a cell is gone. */
  tracksDcPerDay: z.number().min(0).max(30).default(2),
  tracksExpireDays: z.number().min(0.1).max(365).default(7),
  /**
   * DM only: a content item that travels with the mover — its clues become
   * the mover's presence (smoke on the horizon, a column of dust) through
   * the ordinary knowledge engine.
   */
  contentId: z.string().nullable().default(null),
  /** DM only: keep a journal of hexes passed and clues noticed while travelling. */
  observe: z.boolean().default(false),
  /** DM only: the mover's passive score for every skill gate it meets (10 = untrained). */
  observation: z.number().int().min(1).max(40).default(10),
  /** DM only: the unreported journal. */
  journal: z.array(JournalEntrySchema).max(5000).default([]),
  /** DM only: what it carries (#200); null = nothing worth counting. */
  cargo: CargoSchema.nullable().default(null),
  /** DM only: the last time it and the party shared a hex (#199); null = never. */
  lastMet: MeetingRecordSchema.nullable().default(null),
});
export type Token = z.infer<typeof TokenSchema>;

/**
 * Token fields that never reach a player snapshot. A player who commands the
 * token's group (`orders`) keeps its journey — route, waypoints, loop — so
 * their map draws where they sent it; the DM's notes and machinery never go.
 */
export function tokenPlayerView(token: Token, orders = false): Token {
  return {
    ...token,
    note: '',
    route: orders ? token.route : [],
    travelCredit: 0,
    waypoints: orders ? token.waypoints : [],
    loop: orders ? token.loop : false,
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
    cargo: null,
    lastMet: null,
  };
}

/**
 * One moving token as the DM's Movers panel sees it, across every map of
 * the campaign (the snapshot otherwise carries only the viewed map).
 */
export const MoverSummarySchema = z.object({
  tokenId: z.string(),
  mapId: z.string(),
  mapName: z.string(),
  label: z.string(),
  color: z.string(),
  icon: z.string(),
  glyph: z.string(),
  retinueId: z.string().nullable(),
  q: z.number().int(),
  r: z.number().int(),
  /** Content title at the hex, if any. */
  where: z.string().nullable(),
  routeLeft: z.number().int(),
  loop: z.boolean(),
  travelMode: z.string(),
  pace: TravelPaceSchema,
  mph: z.number(),
  /** Travel-window minutes still needed to finish the route; null when idle. */
  etaMinutes: z.number().nullable(),
  note: z.string(),
  playerVisible: z.boolean(),
  visibleThroughFog: z.boolean(),
  encounterEveryMiles: z.number().nullable(),
  layTracks: z.boolean(),
  /** Title of the attached presence content, if any. */
  presence: z.string().nullable(),
  observe: z.boolean(),
  observation: z.number(),
  /** Unreported journal: hexes passed and clues noticed. */
  journalHexes: z.number().int(),
  journalClues: z.number().int(),
  /** Shares a hex with a PC token: a report can be handed over in person. */
  withParty: z.boolean(),
  /** The party can see its hex right now (fog `visible`). */
  fogVisible: z.boolean().default(false),
  /** DM only: what it carries (#200). */
  cargo: CargoSchema.nullable().default(null),
  /** DM only: the last meeting with the party (#199). */
  lastMet: MeetingRecordSchema.nullable().default(null),
});
export type MoverSummary = z.infer<typeof MoverSummarySchema>;

export const MarkerSchema = z.object({
  id: z.string(),
  mapId: z.string(),
  q: z.number().int(),
  r: z.number().int(),
  glyph: z.string().min(1).max(8),
  /**
   * Sticker id from the client sticker library (`<category>/<slug>`, issue
   * #67). When set it wins over `glyph` for rendering; `glyph` is still stored
   * as the fallback for anything that cannot draw an SVG (and for markers
   * placed before the library existed).
   */
  icon: z.string().max(120).default(''),
  /** Render size multiplier for the placed sticker/glyph. */
  scale: z.number().min(0.5).max(3).default(1),
  label: z.string().max(120).default(''),
  dmOnly: z.boolean().default(false),
  /** Party note dropped by a player rather than the DM (issue #74). */
  playerPlaced: z.boolean().default(false),
  /** Seat that placed a player note; that seat (and the DM) may edit/delete it. */
  ownerSeatId: z.string().nullable().default(null),
});
export type Marker = z.infer<typeof MarkerSchema>;

/** Curated marker glyph library, grouped for the picker UI. */
export const MARKER_LIBRARY: { group: string; glyphs: { glyph: string; name: string }[] }[] = [
  {
    group: 'Hazards & effects',
    glyphs: [
      { glyph: '🔥', name: 'Fire' },
      { glyph: '⛈️', name: 'Storm' },
      { glyph: '🌫️', name: 'Fog / miasma' },
      { glyph: '❄️', name: 'Freezing' },
      { glyph: '☠️', name: 'Deadly' },
      { glyph: '☣️', name: 'Corruption' },
      { glyph: '🕸️', name: 'Webs' },
      { glyph: '🌊', name: 'Flood' },
    ],
  },
  {
    group: 'Places',
    glyphs: [
      { glyph: '🏰', name: 'Keep' },
      { glyph: '🏘️', name: 'Village' },
      { glyph: '⛺', name: 'Camp' },
      { glyph: '🕳️', name: 'Cave' },
      { glyph: '🗼', name: 'Tower' },
      { glyph: '⚓', name: 'Harbor' },
      { glyph: '🌉', name: 'Bridge' },
      { glyph: '⛩️', name: 'Shrine' },
    ],
  },
  {
    group: 'Story',
    glyphs: [
      { glyph: '❗', name: 'Danger' },
      { glyph: '❓', name: 'Mystery' },
      { glyph: '⭐', name: 'Objective' },
      { glyph: '💰', name: 'Treasure' },
      { glyph: '🐉', name: 'Lair' },
      { glyph: '⚔️', name: 'Battle' },
      { glyph: '🚩', name: 'Rally point' },
      { glyph: '📜', name: 'Note' },
      { glyph: '👣', name: 'Footsteps / tracks' },
      { glyph: '🐾', name: 'Animal tracks' },
    ],
  },
];

// ---------------------------------------------------------------------------
// Content, clues, discoveries
// ---------------------------------------------------------------------------

export const CONTENT_TYPES = [
  'lair',
  'dungeon',
  'settlement',
  'ruin',
  'landmark',
  'region',
  'lore',
  'hazard',
  'cache',
  'other',
] as const;
export const ContentTypeSchema = z.enum(CONTENT_TYPES);
export type ContentType = z.infer<typeof ContentTypeSchema>;

export const CONTENT_TYPE_GLYPHS: Record<ContentType, string> = {
  lair: '🐉',
  dungeon: '🏛️',
  settlement: '🏘️',
  ruin: '🗿',
  landmark: '🗻',
  region: '🗺️',
  lore: '📜',
  hazard: '☠️',
  cache: '💰',
  other: '📍',
};


/** A hex coordinate pair as stored inside content areas and trail paths. */
export const HexRefSchema = z.object({ q: z.number().int(), r: z.number().int() });

export const ClueSchema = z.object({
  id: z.string(),
  contentId: z.string(),
  /** Player-facing text delivered on discovery. */
  text: z.string().min(1).max(2000),
  gate: GateSchema,
  sortOrder: z.number().int().default(0),
  /**
   * Vantage hexes (issue #123): when non-empty, this clue can be perceived
   * ONLY from these hexes — the gate's distance is ignored entirely. Overrides
   * the content's own `observeFrom`. Empty = the usual radius rule.
   */
  observeFrom: z.array(HexRefSchema).default([]),
  /**
   * Append an auto-computed compass bearing (from the discovering character
   * toward this content's hex) to the delivered text: "… — to the north-east".
   */
  indicatesDirection: z.boolean().default(false),
  /** Include the distance to the nearest source hex in delivered observations. */
  indicatesDistance: z.boolean().default(false),
  /**
   * Whether discovering this clue on the hex pins down the content's
   * location. Info-only clues (tracks, rumors) never reveal the pin, so an
   * item can stay hidden until a specific check finds it.
   */
  revealsLocation: z.boolean().default(true),
});
export type Clue = z.infer<typeof ClueSchema>;

export const ContentSchema = z.object({
  id: z.string(),
  mapId: z.string(),
  /** The anchor hex: where the pin/label sits, and always a member of the area. */
  q: z.number().int(),
  r: z.number().int(),
  /**
   * Multi-hex footprint (issue #69): the member hexes BESIDE the anchor. A
   * region is explored-if-any — every distance check, auto gate and search
   * uses the nearest member hex (see `distanceToContent`). Empty = a plain
   * single-hex pin, which is what everything was before footprints existed.
   */
  area: z.array(HexRefSchema).default([]),
  type: ContentTypeSchema,
  title: z.string().min(1).max(120),
  dmNotes: z.string().max(10000).default(''),
  glyph: z.string().max(8).default(''),
  /** Render the title as an always-on map label (major towns and the like). */
  showLabel: z.boolean().default(false),
  /** Coarsest hex scale the pin is visible at: 0=fine only, 1=+mid, 2=all. */
  scaleVisibility: z.number().int().min(0).max(2).default(1),
  /** Disabled content doesn't exist yet for players: no clues, no pin. */
  enabled: z.boolean().default(true),
  /**
   * Common knowledge: players always see this pin (name and place), even
   * with no discoveries. Clues stay gated — they know WHERE it is, not
   * what's true about it.
   */
  knownLocation: z.boolean().default(false),
  /**
   * Done with: the pin wears a green checkmark. Purely a marker — clues,
   * gates and visibility behave exactly as before. Players see the check on
   * any pin they can already see.
   */
  completed: z.boolean().default(false),
  /** Free-form quest tag for grouping (enable/disable a whole quest). */
  quest: z.string().max(120).default(''),
  /** Wiki page title (or full URL) players can read for more information. */
  wikiPage: z.string().max(300).default(''),
  /**
   * Vantage hexes for every clue of this content (issue #123): when non-empty
   * the clues are perceivable only from these hexes instead of by distance.
   * A clue's own `observeFrom` overrides this.
   */
  observeFrom: z.array(HexRefSchema).default([]),
  clues: z.array(ClueSchema),
});
export type Content = z.infer<typeof ContentSchema>;

export const DiscoveryHowSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('auto') }),
  z.object({
    kind: z.literal('passive'),
    skill: z.string(),
    passive: z.number(),
    dc: z.number(),
    /** DM adjudication detail; omitted from player snapshots and events. */
    distance: z.number().optional(),
  }),
  z.object({
    kind: z.literal('roll'),
    skill: z.string(),
    roll: z.number(),
    modifier: z.number(),
    total: z.number(),
    dc: z.number(),
  }),
  z.object({ kind: z.literal('manual') }),
  /** Another character shared what they knew. */
  z.object({ kind: z.literal('shared'), fromCharacterId: z.string() }),
]);
export type DiscoveryHow = z.infer<typeof DiscoveryHowSchema>;

export const DiscoverySchema = z.object({
  id: z.string(),
  clueId: z.string(),
  characterId: z.string(),
  at: z.number(), // epoch ms
  how: DiscoveryHowSchema,
  /** Compass bearing sensed at discovery time (clue's indicatesDirection). */
  direction: z.string().nullable().default(null),
  /** Disclosed distance at discovery time; absent/null means it was not disclosed. */
  distance: z.number().int().nonnegative().nullable().optional(),
  /**
   * Whether this discovery pins down the source's location (made on the hex
   * itself, or DM-revealed). Distance discoveries start false and upgrade
   * when the character later reaches the hex.
   */
  locates: z.boolean().default(false),
});
export type Discovery = z.infer<typeof DiscoverySchema>;

/** What a player sees of a content entry: only what their character discovered. */
export const ContentPlayerViewSchema = z.object({
  id: z.string(),
  mapId: z.string(),
  q: z.number().int(),
  r: z.number().int(),
  /**
   * The region's footprint. Only present because the view itself only exists
   * once the character has located (or commonly knows) the place — an
   * undiscovered region never reaches a player at all.
   */
  area: z.array(HexRefSchema).default([]),
  type: ContentTypeSchema,
  title: z.string(),
  glyph: z.string(),
  showLabel: z.boolean().default(false),
  scaleVisibility: z.number().int().min(0).max(2).default(1),
  wikiPage: z.string().default(''),
  /** The DM marked this place complete (green checkmark on the pin). */
  completed: z.boolean().default(false),
  discoveredClues: z.array(
    z.object({ clueId: z.string(), text: z.string(), at: z.number() }),
  ),
});
export type ContentPlayerView = z.infer<typeof ContentPlayerViewSchema>;

// ---------------------------------------------------------------------------
// Encounters
// ---------------------------------------------------------------------------

export const EncounterEntrySchema = z.object({
  min: z.number().int(),
  max: z.number().int(),
  text: z.string().min(1).max(1000),
  /** Optional quantity dice, e.g. "2d4". */
  quantity: z.string().default(''),
});
export type EncounterEntry = z.infer<typeof EncounterEntrySchema>;

export const EncounterTableSchema = z.object({
  id: z.string(),
  name: z.string().min(1).max(120),
  /** Terrains this table applies to. Empty = any terrain. */
  terrains: z.array(TerrainIdSchema),
  /** Dice rolled against the entries, e.g. "2d6" or "1d12". */
  die: z.string().default('1d12'),
  entries: z.array(EncounterEntrySchema),
  /** Disabled tables are never picked by terrain matching (session curation). */
  enabled: z.boolean().default(true),
});
export type EncounterTable = z.infer<typeof EncounterTableSchema>;

// ---------------------------------------------------------------------------
// Log
// ---------------------------------------------------------------------------

export const LogVisibilitySchema = z.union([
  z.literal('dm'),
  z.literal('all'),
  z.string(), // a specific seatId
]);

export const LogEntrySchema = z.object({
  id: z.string(),
  at: z.number(),
  kind: z.string(),
  text: z.string(),
  /** 'dm' | 'all' | seatId */
  visibility: z.string(),
  data: z.record(z.string(), z.unknown()).default({}),
});
export type LogEntry = z.infer<typeof LogEntrySchema>;

// ---------------------------------------------------------------------------
// Aggregate state (what a snapshot carries)
// ---------------------------------------------------------------------------

/**
 * Something a character can tell about a trail once they have found a
 * stretch of it (#197): "wagon ruts, heavily laden", "the boot nails are
 * set in a claw pattern". Each note has its own gate, so one trail reads
 * differently to a ranger and to a wizard — the tiers of a clue.
 */
export const TrailNoteSchema = z.object({
  id: z.string().min(1).max(40),
  /** Player-facing text. */
  text: z.string().min(1).max(500),
  /** Measured from the character to a cell of the trail they have found. */
  gate: GateSchema,
});
export type TrailNote = z.infer<typeof TrailNoteSchema>;

/**
 * A trail: one ordered path of cells (tracks, footprints, a blazed route).
 * Standing on a cell "pushes" the party along: the walker learns the
 * direction to the next and previous cells, never the whole path.
 */
export const TrailSchema = z.object({
  id: z.string(),
  mapId: z.string(),
  name: z.string().min(1).max(120),
  /** Glyph stamped on each discovered cell. */
  glyph: z.string().max(8).default('👣'),
  dmNotes: z.string().max(10000).default(''),
  /** How a cell of the trail is noticed (distance is from the walker to the cell). */
  gate: GateSchema.default({ kind: 'auto' }),
  /** Cells in walking order. `at` (clock minutes) is set on tracks a mover laid. */
  cells: z
    .array(z.object({ q: z.number().int(), r: z.number().int(), at: z.number().optional() }))
    .min(2),
  /**
   * Tracks laid by a mover fade: each day of age adds `dcPerDay` to a skill
   * gate's DC, and cells older than `expireDays` are removed. Null = a
   * hand-drawn trail that never fades.
   */
  fade: z
    .object({ dcPerDay: z.number().min(0).max(30), expireDays: z.number().min(0.1).max(365) })
    .nullable()
    .default(null),
  /** The token whose journey laid this trail (its tracks trail id is `tracks:<tokenId>`). */
  moverId: z.string().nullable().default(null),
  /**
   * `tracks` (the original: footprints a character can find, cell by cell)
   * or `road`: a travel way. Roads have no gate — players see the stretch on
   * ground they know — and the router prefers them (see `rules/journey.ts`).
   */
  kind: z.enum(['tracks', 'road']).default('tracks'),
  /**
   * A secret road (#197; only meaningful on `kind: 'road'`): a travel way for
   * the movers whose group knows it, and tracks for everyone else. Players
   * never receive it as a road and the party's routing ignores it; characters
   * find it cell by cell through `gate`, like tracks.
   */
  secret: z.boolean().default(false),
  /** What a finder can tell about it, tier by tier. */
  notes: z.array(TrailNoteSchema).max(12).default([]),
});
export type Trail = z.infer<typeof TrailSchema>;

/** A road everyone travels and sees: `road` and not `secret`. */
export function isPublicRoad(trail: Pick<Trail, 'kind' | 'secret'>): boolean {
  return trail.kind === 'road' && !trail.secret;
}

/** A road only its users know of: found like tracks, never drawn for players. */
export function isSecretRoad(trail: Pick<Trail, 'kind' | 'secret'>): boolean {
  return trail.kind === 'road' && Boolean(trail.secret);
}

/** One character's knowledge of one trail cell. */
export const TrailDiscoverySchema = z.object({
  id: z.string(),
  trailId: z.string(),
  cellIndex: z.number().int(),
  characterId: z.string(),
  at: z.number(),
  /** Ids of the trail's notes this character made out at this cell (#197). */
  notes: z.array(z.string()).default([]),
});
export type TrailDiscovery = z.infer<typeof TrailDiscoverySchema>;

/**
 * A rendered trail sign: a discovered cell with the bearings onward and back.
 * Angles are map-space degrees (0 = east, screen clockwise) for drawing
 * arrows; compass names are for prose.
 */
export const TrailSignSchema = z.object({
  trailId: z.string(),
  q: z.number().int(),
  r: z.number().int(),
  glyph: z.string(),
  forward: z.string().nullable(),
  backward: z.string().nullable(),
  forwardAngle: z.number().nullable(),
  backwardAngle: z.number().nullable(),
  /** When the tracks were made (clock minutes), for "about two days old". */
  at: z.number().nullable().default(null),
  /** A hidden way rather than tracks: the client words it as a route (#197). */
  route: z.boolean().default(false),
  /** Texts of the trail's notes this character has made out, in the trail's order. */
  notes: z.array(z.string()).default([]),
});
export type TrailSign = z.infer<typeof TrailSignSchema>;

/**
 * Per-hex visit accounting for the party, in campaign-clock minutes. Feeds
 * "when were we here?" (#66) and time-spent-in-hex (#59). Player-visible for
 * non-hidden hexes — it is the party's own travel history and carries no
 * DM-only data beyond coordinates and clock stamps.
 */
export const HexVisitSchema = z.object({
  q: z.number().int(),
  r: z.number().int(),
  /** Clock minutes at the party's first arrival on this hex. */
  firstArrived: z.number().int().min(0),
  /** Clock minutes at their most recent arrival. */
  lastArrived: z.number().int().min(0),
  /** Total minutes the party has spent standing here (travel time excluded). */
  totalMinutes: z.number().int().min(0).default(0),
});
export type HexVisit = z.infer<typeof HexVisitSchema>;

/**
 * One character's one shot at searching one hex with one skill (issue #107).
 * The row IS the limit: a player may not roll the same skill on the same hex
 * twice until the DM clears the attempt. DM-initiated group rolls record
 * attempts too (so the investigation view shows the history) but ignore the
 * limit.
 */
export const SearchAttemptSchema = z.object({
  id: z.string(),
  mapId: z.string(),
  q: z.number().int(),
  r: z.number().int(),
  characterId: z.string(),
  skill: z.string(),
  roll: z.number().int(),
  modifier: z.number().int(),
  total: z.number().int(),
  at: z.number(),
  /** Extra dice and advantage behind `total` (issue #129); null for old rows. */
  detail: RollDetailSchema.nullable().default(null),
});
export type SearchAttempt = z.infer<typeof SearchAttemptSchema>;

/**
 * A clue a player's search roll beat, waiting on the DM's call (issue #107).
 * Everything the discovery will need is frozen here at roll time — the
 * bearing and whether the find locates the source are computed against where
 * the character stood when they rolled, not where they stand when the DM
 * gets round to it. DM-only: `filterStateForViewer` sends players none.
 */
export const PendingRevealSchema = z.object({
  id: z.string(),
  clueId: z.string(),
  characterId: z.string(),
  /** The search_attempt this came out of (carries the skill and the hex). */
  attemptId: z.string(),
  direction: z.string().nullable().default(null),
  distance: z.number().int().nonnegative().nullable().optional(),
  locates: z.boolean().default(false),
  roll: z.number().int(),
  modifier: z.number().int(),
  total: z.number().int(),
  at: z.number(),
});
export type PendingReveal = z.infer<typeof PendingRevealSchema>;

export const MapStateSchema = z.object({
  imageLayers: z.array(ImageLayerSchema),
  hexes: z.array(HexCellSchema),
  /** Marked hex edges (terrain difficulty); players see those touching a non-hidden hex. */
  edges: z.array(HexEdgeSchema).default([]),
  fog: z.array(FogCellSchema),
  tokens: z.array(TokenSchema),
  markers: z.array(MarkerSchema),
  /** DM: full Content[]; players: ContentPlayerView[] */
  contents: z.array(z.union([ContentSchema, ContentPlayerViewSchema])),
  /**
   * Always-labelled content of the maps nested under this one, at the hex it
   * lands on here. Each entry's `content` is the home map's own record (its
   * `mapId`, `q`, `r` are the home map's), so edits go to the one item.
   */
  projected: z
    .array(
      z.object({
        q: z.number().int(),
        r: z.number().int(),
        mapName: z.string(),
        content: z.union([ContentSchema, ContentPlayerViewSchema]),
      }),
    )
    .default([]),
  /**
   * DM only: movers on neighbouring maps whose planned route runs onto this
   * one, as the stretch they will walk here (in this map's hexes).
   */
  incoming: z
    .array(
      z.object({
        tokenId: z.string(),
        label: z.string(),
        color: z.string(),
        fromMapName: z.string(),
        cells: z.array(HexRefSchema),
      }),
    )
    .default([]),
  pendingMoves: z.array(PendingMoveSchema).default([]),
  /** DM only: full trail definitions (players receive trailSigns instead). */
  trails: z.array(TrailSchema).default([]),
  /** Players: signs for the trail cells their character has discovered. */
  trailSigns: z.array(TrailSignSchema).default([]),
  /** Party visit records; players see them for hexes that aren't fogged out. */
  visits: z.array(HexVisitSchema).default([]),
  /**
   * Search rolls made on this map (issue #107). DM: every character's;
   * players: their own character's only, so the Search UI can grey out the
   * skills they have already spent on a hex.
   */
  searchAttempts: z.array(SearchAttemptSchema).default([]),
});
export type MapState = z.infer<typeof MapStateSchema>;

/**
 * A player's sensed clue on the current map: the information itself, without
 * the source's location. `observableFrom` is the set of hexes the character
 * has already visited from which this clue can be sensed — the raw material
 * for triangulating the source.
 */
export const SenseSchema = z.object({
  clueId: z.string(),
  /** Raw clue text (direction is carried separately). */
  text: z.string(),
  /** Bearing toward the source: live while in range, else the discovery snapshot. */
  direction: z.string().nullable(),
  /** Disclosed distance: live while in range, else the discovery snapshot. */
  distance: z.number().int().nonnegative().nullable().optional(),
  /** Whether the clue is observable from the character's current hex. */
  inRange: z.boolean(),
  /** When it was first discovered (epoch ms). */
  at: z.number(),
  /** Visited hexes from which this clue can be sensed. */
  observableFrom: z.array(z.object({ q: z.number().int(), r: z.number().int() })),
  /** True once the source itself has been located (pin shown on the map). */
  located: z.boolean(),
  /** Source title, revealed only once located. */
  contentTitle: z.string().nullable(),
  /**
   * Every character that has discovered this clue (the viewer included), so
   * the party can see at a glance who shares an observation. Deliberately
   * cross-character: WHO noticed something is table knowledge, the clue text
   * itself still reaches only characters that discovered it.
   */
  sensedBy: z.array(z.string()).default([]),
});
export type Sense = z.infer<typeof SenseSchema>;

/**
 * One entry of the DM's undo history (issue #127): what the next undo (or the
 * Nth) would revert. Descriptions only — the restore closures stay server-side.
 */
export const UndoSummarySchema = z.object({
  at: z.number(),
  kind: z.string(),
  description: z.string(),
});
export type UndoSummary = z.infer<typeof UndoSummarySchema>;

export const CampaignStateSchema = z.object({
  campaign: CampaignSchema,
  /**
   * The campaign's real active map: where a connection that has not chosen
   * a map of its own is looking. `campaign.activeMapId` in a snapshot is the
   * map THIS connection views (see `view.map`), so the two differ in a tab
   * that browsed elsewhere.
   */
  partyMapId: z.string().nullable().default(null),
  seats: z.array(SeatPublicSchema),
  characters: z.array(CharacterSchema),
  maps: z.array(MapInfoSchema),
  mapState: MapStateSchema.nullable(),
  /** DM: all; player: own character's. */
  discoveries: z.array(DiscoverySchema),
  /** DM: all; player: own character's. */
  trailDiscoveries: z.array(TrailDiscoverySchema).default([]),
  /** Player only: sensed clues on the viewed map; empty for the DM. */
  senses: z.array(SenseSchema).default([]),
  /** DM only: search results awaiting the DM's share/withhold call. */
  pendingReveals: z.array(PendingRevealSchema).default([]),
  /** DM only; empty for players. */
  encounterTables: z.array(EncounterTableSchema),
  log: z.array(LogEntrySchema),
  /** DM only: the undo stack, newest first (issue #127). Empty for players. */
  undoHistory: z.array(UndoSummarySchema).default([]),
  /** DM only: every NPC token on every map, with its journey status. */
  movers: z.array(MoverSummarySchema).default([]),
  /**
   * DM only: the tokens on every map except the viewed one (whose tokens are
   * in `mapState`), so the token manager can edit any of them. `route` and
   * `journal` are left out: `movers` summarises both.
   */
  offMapTokens: z.array(TokenSchema).default([]),
  /** DM only: D&D Beyond game-log listener status (issue #146); null for players. */
  ddbGameLog: DdbGameLogStatusSchema.nullable().default(null),
});
export type CampaignState = z.infer<typeof CampaignStateSchema>;

export function isFullContent(c: Content | ContentPlayerView): c is Content {
  return 'clues' in c;
}

// ---------------------------------------------------------------------------
// Content footprints (issue #69)
// ---------------------------------------------------------------------------

/** The minimum a footprint helper needs: an anchor hex and optional members. */
export interface ContentFootprint {
  q: number;
  r: number;
  area?: HexCoord[];
}

/**
 * Every hex a content item occupies: the anchor first, then its area members
 * (de-duplicated, so an area that redundantly lists the anchor is harmless).
 */
export function contentCells(content: ContentFootprint): HexCoord[] {
  const cells: HexCoord[] = [{ q: content.q, r: content.r }];
  const seen = new Set([`${content.q},${content.r}`]);
  for (const cell of content.area ?? []) {
    const key = `${cell.q},${cell.r}`;
    if (seen.has(key)) continue;
    seen.add(key);
    cells.push({ q: cell.q, r: cell.r });
  }
  return cells;
}

/** Does this content occupy the given hex (anchor or any area member)? */
export function contentCoversHex(content: ContentFootprint, hex: HexCoord): boolean {
  if (content.q === hex.q && content.r === hex.r) return true;
  return (content.area ?? []).some((c) => c.q === hex.q && c.r === hex.r);
}

/** The member hex of `content` closest to `from` (the anchor when there's no area). */
export function nearestContentCell(content: ContentFootprint, from: HexCoord): HexCoord {
  let best: HexCoord = { q: content.q, r: content.r };
  let bestDistance = hexDistance(from, best);
  for (const cell of content.area ?? []) {
    const d = hexDistance(from, cell);
    if (d < bestDistance) {
      bestDistance = d;
      best = { q: cell.q, r: cell.r };
    }
  }
  return best;
}

/**
 * Distance from a character to a content item: the MINIMUM distance to any
 * hex of its footprint. This is what makes a multi-hex region behave as one
 * place — standing anywhere inside it counts as being "on" it (distance 0),
 * so auto gates fire and location discoveries upgrade on entering any member.
 */
export function distanceToContent(content: ContentFootprint, from: HexCoord): number {
  return hexDistance(from, nearestContentCell(content, from));
}

// ---------------------------------------------------------------------------
// Clue vantage (issue #123)
// ---------------------------------------------------------------------------

/** What the vantage helpers need of a clue and its content. */
export interface ClueVantage {
  gate: Gate;
  observeFrom?: HexCoord[];
}
export interface ContentVantage extends ContentFootprint {
  observeFrom?: HexCoord[];
}

/**
 * The explicit set of hexes a clue can be perceived from — the clue's own
 * list, else the content's, else null meaning "by distance" (the gate's
 * `maxDistance`, or the footprint itself for auto gates).
 */
export function clueObserveSet(clue: ClueVantage, content: ContentVantage): HexCoord[] | null {
  if (clue.observeFrom && clue.observeFrom.length > 0) return clue.observeFrom;
  if (content.observeFrom && content.observeFrom.length > 0) return content.observeFrom;
  return null;
}

/** Hexes within a clue's sensing distance of the content (the radius rule). */
export function clueRadius(clue: ClueVantage): number {
  return clue.gate.kind === 'skill' ? clue.gate.maxDistance : 0;
}

/**
 * Can a character standing at `from` perceive this clue, geometrically? A
 * vantage set replaces the distance rule outright; otherwise it is distance
 * to the nearest footprint hex against the gate's reach (0 for auto/manual,
 * which only open on the place itself).
 */
export function clueInRange(clue: ClueVantage, content: ContentVantage, from: HexCoord): boolean {
  const set = clueObserveSet(clue, content);
  if (set) return set.some((c) => c.q === from.q && c.r === from.r);
  return distanceToContent(content, from) <= clueRadius(clue);
}

/**
 * Every hex from which this clue can be perceived: the vantage set, or the
 * union of each footprint hex's sensing range. Used to draw sensing areas
 * and to intersect with the hexes a character has walked.
 */
export function clueObservableCells(clue: ClueVantage, content: ContentVantage): HexCoord[] {
  const set = clueObserveSet(clue, content);
  if (set) return set.map((c) => ({ q: c.q, r: c.r }));
  const radius = clueRadius(clue);
  const out = new Map<string, HexCoord>();
  for (const cell of contentCells(content)) {
    for (let q = -radius; q <= radius; q++) {
      const rMin = Math.max(-radius, -q - radius);
      const rMax = Math.min(radius, -q + radius);
      for (let r = rMin; r <= rMax; r++) {
        const h = { q: cell.q + q, r: cell.r + r };
        out.set(`${h.q},${h.r}`, h);
      }
    }
  }
  return [...out.values()];
}
