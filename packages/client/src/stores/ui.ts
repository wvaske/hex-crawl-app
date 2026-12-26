import { create } from 'zustand';
import type { EdgeDifficulty, FogState, HexCoord, ImageLayer, LogEntry, TerrainId } from '@hexcrawl/shared';

export type Tool =
  | 'select'
  | 'paint'
  | 'fog'
  | 'marker'
  | 'content'
  | 'trail'
  | 'region'
  | 'edge'
  | 'measure'
  | 'calibrate';

/**
 * Side pop-out panels (issue #61). Three player-facing headings plus two
 * DM-only ones; each is a task, not a data type:
 *
 * - `information` — the inspected hex + (players) what your character senses
 * - `character`   — your sheet and the rest of the party
 * - `history`     — the journal of what you've learned + the session log
 * - `build`       — DM prep: maps, tokens, encounter tables
 * - `setup`       — DM campaign settings
 *
 * Exactly one is open at a time; clicking another heading swaps it, and
 * clicking the open one closes it (`null` = map only).
 */
export type BuiltinPanelId = 'information' | 'character' | 'movers' | 'history' | 'build' | 'setup';
/** Built-in panels, plus `plugin:<pluginId>/<panelId>` for plugin panels (plugins/AGENTS.md). */
export type PanelId = BuiltinPanelId | `plugin:${string}`;

/** What a content-dialog paint session is painting (issue #123). */
export type AreaPaintTarget =
  { kind: 'area' } | { kind: 'observe' } | { kind: 'clue'; index: number };

/** What the token manager's right-hand side is showing. */
export type TokenManagerView =
  | { kind: 'party' }
  | { kind: 'loose' }
  | { kind: 'group'; id: string }
  | { kind: 'token'; id: string }
  | { kind: 'newToken'; groupId: string | null }
  | { kind: 'newGroup' };

interface UiStore {
  tool: Tool;
  paintTerrain: TerrainId | null; // null = eraser
  brushRadius: 0 | 1 | 2;
  /** Edge tool: what a click marks the crossing as; null clears it. */
  edgeDifficulty: EdgeDifficulty | null;
  /** Edge tool: also mark the reverse crossing (a wall rather than a one-way climb). */
  edgeBothWays: boolean;
  fogTarget: FogState;
  markerGlyph: string;
  /** Sticker id (`<category>/<slug>`); empty means place the emoji glyph. */
  markerIcon: string;
  /** Size multiplier for newly placed markers (0.5–3). */
  markerScale: number;
  markerDmOnly: boolean;
  selectedHex: HexCoord | null;
  hoverHex: HexCoord | null;
  selectedTokenId: string | null;
  contentDialogHex: HexCoord | null;
  editingContentId: string | null;
  /** Content whose full detail dialog (app data + wiki) is open (#66). */
  locationDialogContentId: string | null;
  /** DM map manager dialog (opened from the top bar or Build → Maps). */
  mapManagerOpen: boolean;
  /**
   * DM token manager window: what it shows, or null when closed. Only its
   * own ✕ closes it. While it is open, map clicks leave the side panel alone.
   */
  tokenManager: TokenManagerView | null;
  /** Which side pop-out panel is open (null = none). */
  openPanel: PanelId | null;
  /**
   * A panel pinned open in a SECOND sidebar beside the regular one (desktop
   * only): the log of dice rolls next to the hex you are inspecting. One at
   * a time; remembered per browser.
   */
  pinnedPanel: PanelId | null;
  /** Width of the pinned sidebar in px. */
  pinnedWidth: number;
  /** Pop-out panel width in px (drag the left edge to resize). */
  panelWidth: number;
  /**
   * Text size for all UI chrome (issue #126), as a percentage of the base
   * size. Applied as the root font-size, so every rem-based utility scales
   * with it; the map canvas is untouched. Per browser, in localStorage.
   */
  uiScale: number;
  /**
   * Button wording: `verbose` (default) puts a word on every button so no
   * control is icon-only; `compact` shows the glyphs alone. Per browser.
   */
  uiDensity: 'verbose' | 'compact';
  measureStart: HexCoord | null;
  /**
   * DM scale calibration: the line drawn over a map image's scale bar, in
   * world pixels. `b` is null between the first click and the second.
   */
  calibrateLine: { a: { x: number; y: number }; b: { x: number; y: number } | null } | null;
  /** Held spacebar: pan with left-drag regardless of the active tool. */
  spacePan: boolean;
  /** Hex scale: 'auto' derives from zoom; 0/1/2 locks fine/mid/coarse. */
  scaleLock: 'auto' | 0 | 1 | 2;
  /** Current scale level, written by the engine for UI display. */
  currentScale: 0 | 1 | 2;
  /** DM armed "click to move this content" mode. */
  movingContentId: string | null;
  /** Armed "click a destination hex to send this token there" mode. */
  movingTokenId: string | null;
  /** Token the "Travel to…" settlement picker is open for (issue #130). */
  travelToTokenId: string | null;
  /**
   * DM: an NPC journey being drawn (retinue markers). Each map click appends
   * a waypoint; Done sends `token.route`, Escape drops the draft.
   */
  /**
   * A journey being planned for a mover: map clicks add waypoints. With
   * `send`, the first click is the destination and goes straight out (a
   * player who may send a group but not route it). With `groupId`, Done gives
   * the journey to every member of the group, not just `tokenId`.
   */
  routeDraft: { tokenId: string; waypoints: HexCoord[]; send?: boolean; groupId?: string } | null;
  /**
   * Ask the engine to pan and zoom to a hex (a sidebar row was clicked). The
   * engine consumes it and clears it; `nonce` makes repeated clicks on the
   * same hex fire again.
   */
  focusRequest: { q: number; r: number; nonce: number; keepZoom?: boolean } | null;
  /**
   * Nested maps: a child map being dragged and sized over its parent (the
   * viewed map). Nothing is sent until the bar's Save. `fresh` asks the
   * engine to drop the child in the middle of the view first.
   */
  placing: {
    childId: string;
    parentId: string;
    x: number;
    y: number;
    scale: number;
    opacity: number;
    fresh: boolean;
    /** The child's image layers and outline, in its own world pixels. */
    layers: ImageLayer[];
    outline: { x: number; y: number }[];
  } | null;
  /** Centre (and select) this hex, or this token, once the named map is the one on screen. */
  pendingFocus: { mapId: string; q: number; r: number; tokenId?: string } | null;
  /** Ask the engine to resize the child being placed about the view centre. */
  placeScaleBy: number | null;
  /** Nested maps: the outline of the viewed map being drawn, point by point. */
  outlineDraft: {
    mapId: string;
    points: { x: number; y: number }[];
    /** Points added by each stroke or click, so Undo takes back a whole one. */
    strokes?: number[];
  } | null;
  /**
   * Select a token and fly the map to it. The open panel stays put, so a DM
   * can work down a list; see `showToken` for a token on another map.
   * Zooms in on the token unless `keepZoom` asks only to centre on it.
   */
  focusToken(token: { id: string; q: number; r: number }, opts?: { keepZoom?: boolean }): void;
  /**
   * Route preview while a token is being dragged or sent (issue #130): the
   * explored route the server would walk, or `null` cells when the map has
   * no such route and the move would be a straight line. Written by the
   * engine, read by the hex readout.
   */
  routePreview: {
    cells: HexCoord[] | null;
    target: HexCoord;
    /** Hexes of effort along `cells` (terrain difficulty); null when there is no route. */
    effort?: number | null;
  } | null;
  /** Sense triangulation: visited hexes a clicked clue is observable from. */
  senseHighlight: { clueId: string; cells: HexCoord[] } | null;
  /** DM: the encounter log entry shown in the run-this-encounter popup. */
  encounterDialogEntry: LogEntry | null;
  /** Trail highlight: the full path (DM) or discovered cells (player) of a clicked trail. */
  trailHighlight: { trailId: string; cells: HexCoord[] } | null;
  /**
   * Region footprint highlight: the hexes of a clicked multi-hex content
   * (issue #69). `proposal` marks an auto-detect recommendation that has not
   * been applied yet (issue #113) — the engine tints it differently so a
   * suggestion never looks like the stored footprint.
   */
  areaHighlight: { contentId: string; cells: HexCoord[]; proposal?: boolean } | null;
  /**
   * Auto-detect result awaiting Accept/Cancel (issue #113). Set alongside a
   * `proposal` highlight; while it's up the region manager collapses to a
   * floating bar so the DM can see the map underneath.
   */
  areaProposal: { contentId: string; cells: HexCoord[] } | null;
  /** DM region manager dialog (opened from the Region tool panel). */
  regionManagerOpen: boolean;
  /**
   * DM "paint area" mode (armed from the content dialog): while set, dragging
   * the map brushes hexes into (or out of) `cells` instead of running the
   * active tool. The dialog owns the draft until it's saved, so this holds
   * live cells, not an id — a brand-new content item has no id yet.
   * `target` says which draft the cells belong to (issue #123): the content's
   * footprint, its vantage set, or one clue's vantage set.
   */
  areaPaint: { cells: HexCoord[]; target?: AreaPaintTarget } | null;
  /**
   * Region tool (issue #108): which existing content the brush paints into.
   * Unlike `areaPaint`, strokes here go straight to the server as
   * `content.area` deltas — no dialog, no save step.
   */
  regionTargetId: string | null;
  /** Region brush polarity: true removes hexes from the footprint. */
  regionErase: boolean;
  /** DM trail tool: cells of the trail being drawn, in click order. */
  trailDraft: HexCoord[];
  /** DM trail tool: id of the trail whose nodes are being edited (null = new). */
  editingTrailId: string | null;
  /** DM box-select: content ids selected for bulk enable/disable/quest. */
  contentSelection: string[] | null;
  /** Screen position (canvas coords) of the selected hex, for the pin popup. */
  pinPopup: { x: number; y: number; belowY: number; width: number; height: number } | null;
  /** The map this tab pinned (null = follow the party map). Set it through `viewMap`. */
  viewedMapId: string | null;
  /** DM view aid: dim location pins on hexes the party hasn't explored. */
  dimUnexplored: boolean;
  /** Tint the map to match the campaign clock's time of day. */
  dayNightTint: boolean;
  /** ❔ overlay: hexes where clues were sensed toward sources not yet located. */
  unresolvedClues: boolean;
  /** Held Alt/Option: a DM token drop teleports (no explored trail). */
  altTeleport: boolean;

  set<K extends keyof UiStore>(key: K, value: UiStore[K]): void;
  setTool(tool: Tool): void;
  selectHex(hex: HexCoord | null): void;
}

export const PANEL_WIDTH_MIN = 240;
export const PANEL_WIDTH_MAX = 640;
const PANEL_WIDTH_KEY = 'hexcrawl.panelWidth';

const PINNED_PANEL_KEY = 'hexcrawl.pinnedPanel';
const PINNED_WIDTH_KEY = 'hexcrawl.pinnedWidth';
const PANEL_IDS: BuiltinPanelId[] = ['information', 'character', 'movers', 'history', 'build', 'setup'];

function initialPinnedPanel(): PanelId | null {
  try {
    const stored = localStorage.getItem(PINNED_PANEL_KEY);
    // A plugin panel id is taken on trust: PanelShell ignores a pinned id
    // that is not among the panels this campaign actually has.
    return stored && ((PANEL_IDS as string[]).includes(stored) || stored.startsWith('plugin:'))
      ? (stored as PanelId)
      : null;
  } catch {
    return null;
  }
}

function initialPinnedWidth(): number {
  try {
    const stored = Number(localStorage.getItem(PINNED_WIDTH_KEY));
    if (Number.isFinite(stored) && stored >= PANEL_WIDTH_MIN && stored <= PANEL_WIDTH_MAX) {
      return stored;
    }
  } catch {
    // fall through
  }
  return 320;
}

export function persistPinnedPanel(panel: PanelId | null): void {
  try {
    if (panel) localStorage.setItem(PINNED_PANEL_KEY, panel);
    else localStorage.removeItem(PINNED_PANEL_KEY);
  } catch {
    // Best-effort convenience only.
  }
}

export function persistPinnedWidth(width: number): void {
  try {
    localStorage.setItem(PINNED_WIDTH_KEY, String(Math.round(width)));
  } catch {
    // Best-effort convenience only.
  }
}

const COLLAPSED_TOKEN_GROUPS_KEY = 'hexcrawl.collapsedTokenGroups';

/** Groups folded away in Build → Tokens: retinue ids, plus `loose` for the ungrouped. */
export function initialCollapsedTokenGroups(): string[] {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(COLLAPSED_TOKEN_GROUPS_KEY) ?? '[]');
    return Array.isArray(stored) ? stored.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

export function persistCollapsedTokenGroups(ids: string[]): void {
  try {
    localStorage.setItem(COLLAPSED_TOKEN_GROUPS_KEY, JSON.stringify(ids));
  } catch {
    // Best-effort convenience only.
  }
}

/** Text size presets (issue #126): percent of the base size. */
export const UI_SCALES = [90, 100, 115, 130, 150, 175] as const;
const UI_SCALE_KEY = 'hexcrawl.uiScale';

function initialUiScale(): number {
  try {
    const stored = Number(localStorage.getItem(UI_SCALE_KEY));
    if ((UI_SCALES as readonly number[]).includes(stored)) return stored;
  } catch {
    // Storage unavailable — default size.
  }
  return 100;
}

const UI_DENSITY_KEY = 'hexcrawl.uiDensity';

function initialUiDensity(): 'verbose' | 'compact' {
  try {
    return localStorage.getItem(UI_DENSITY_KEY) === 'compact' ? 'compact' : 'verbose';
  } catch {
    return 'verbose';
  }
}

export function persistUiDensity(density: 'verbose' | 'compact'): void {
  try {
    localStorage.setItem(UI_DENSITY_KEY, density);
  } catch {
    // Best-effort convenience only.
  }
}

/** True when buttons should carry words (the default). */
export const useVerbose = (): boolean => useUi((s) => s.uiDensity === 'verbose');

/** Apply a text-size preset to the document and remember it for next time. */
export function applyUiScale(scale: number): void {
  document.documentElement.style.fontSize = scale === 100 ? '' : `${scale}%`;
  try {
    localStorage.setItem(UI_SCALE_KEY, String(scale));
  } catch {
    // Best-effort convenience only.
  }
}

function initialPanelWidth(): number {
  try {
    const stored = Number(localStorage.getItem(PANEL_WIDTH_KEY));
    if (Number.isFinite(stored) && stored >= PANEL_WIDTH_MIN && stored <= PANEL_WIDTH_MAX) {
      return stored;
    }
  } catch {
    // Storage unavailable (private mode etc.) — fall through to the default.
  }
  return 320;
}

export function persistPanelWidth(width: number): void {
  try {
    localStorage.setItem(PANEL_WIDTH_KEY, String(Math.round(width)));
  } catch {
    // Best-effort convenience only.
  }
}

export const useUi = create<UiStore>((set) => ({
  tool: 'select',
  paintTerrain: 'plains',
  brushRadius: 0,
  edgeDifficulty: 'difficult',
  edgeBothWays: false,
  fogTarget: 'visible',
  markerGlyph: '⭐',
  markerIcon: 'story/objective',
  markerScale: 1,
  markerDmOnly: false,
  selectedHex: null,
  hoverHex: null,
  selectedTokenId: null,
  contentDialogHex: null,
  editingContentId: null,
  locationDialogContentId: null,
  mapManagerOpen: false,
  tokenManager: null,
  openPanel: 'information',
  pinnedPanel: initialPinnedPanel(),
  pinnedWidth: initialPinnedWidth(),
  panelWidth: initialPanelWidth(),
  uiScale: initialUiScale(),
  uiDensity: initialUiDensity(),
  measureStart: null,
  calibrateLine: null,
  spacePan: false,
  scaleLock: 'auto',
  currentScale: 0,
  movingContentId: null,
  movingTokenId: null,
  travelToTokenId: null,
  routeDraft: null,
  focusRequest: null,
  placing: null,
  pendingFocus: null,
  placeScaleBy: null,
  outlineDraft: null,
  routePreview: null,
  senseHighlight: null,
  encounterDialogEntry: null,
  trailHighlight: null,
  areaHighlight: null,
  areaProposal: null,
  regionManagerOpen: false,
  areaPaint: null,
  regionTargetId: null,
  regionErase: false,
  trailDraft: [],
  editingTrailId: null,
  contentSelection: null,
  pinPopup: null,
  viewedMapId: null,
  dimUnexplored: true,
  dayNightTint: true,
  unresolvedClues: false,
  altTeleport: false,

  set: (key, value) => set({ [key]: value } as Partial<UiStore>),
  setTool: (tool) => set({ tool, measureStart: null, calibrateLine: null }),
  // Selecting a hex is the deep link into the Information panel: a map click
  // (or a journal row) pops it open. Clearing the selection — Escape, mostly —
  // deliberately leaves the panels as they were, so Escape never opens one.
  focusToken: (token, opts) =>
    set((s) => ({
      selectedHex: { q: token.q, r: token.r },
      selectedTokenId: token.id,
      focusRequest: {
        q: token.q,
        r: token.r,
        nonce: (s.focusRequest?.nonce ?? 0) + 1,
        keepZoom: opts?.keepZoom,
      },
    })),
  selectHex: (hex) =>
    set((s) => ({
      selectedHex: hex,
      selectedTokenId: null,
      openPanel: hex && !s.tokenManager ? 'information' : s.openPanel,
    })),
}));
