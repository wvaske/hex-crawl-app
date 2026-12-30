import {
  AlphaFilter,
  Application,
  Assets,
  Circle,
  Container,
  Graphics,
  Sprite,
  Text,
  type Texture,
} from 'pixi.js';
import { Viewport } from 'pixi-viewport';
import type {
  CampaignSettings,
  CampaignState,
  Content,
  ContentPlayerView,
  EdgeDifficulty,
  EdgeIndex,
  FogCell,
  HexCell,
  HexCoord,
  HexEdge,
  HexLayout,
  ImageLayer,
  MapInfo,
  Marker,
  Trail,
  TrailSign,
  SeatRole,
  Token,
} from '@hexcrawl/shared';
import {
  CONTENT_TYPE_GLYPHS,
  contentCells,
  MAX_SCALE_LEVEL,
  SUPER_SCALE,
  TERRAINS,
  exploredPassable,
  findRoute,
  journeyStepCost,
  planJourney,
  resolveTravelMode,
  roadIndex,
  hexEdgeCorners,
  hexLine,
  indexEdges,
  nearestEdgeDirection,
  pathBlocked,
  pathEffort,
  reverseEdge,
  stepCost,
  fineToIndex,
  fractionalIndex,
  hexCornerOffsets,
  hexDistance,
  hexKey,
  hexRange,
  hexToPixel,
  convertHex,
  isAncestor,
  outlineOn,
  simplifyPathTo,
  hexesInPixelRect,
  indexToFineCenter,
  isNight,
  MINUTES_PER_DAY,
  pixelToHex,
  superCornerOffsets,
  superIndexRange,
  superMembers,
  unresolvedClueCells,
} from '@hexcrawl/shared';
import { activeMap, useSession } from '../stores/session.js';
import { useUi, type Tool } from '../stores/ui.js';
import { send } from '../ws.js';
import { stickerUrl } from '../stickers.js';
import { isCoarsePointer } from '../ui/responsive.js';

const STROKE_FLUSH_MS = 180;
/** Base font pins are rasterized at; scaling maps this to world/screen size. */
const PIN_BASE_FONT = 32;
/** Minimum on-screen token diameter in px. */
const TOKEN_MIN_SCREEN = 26;
/**
 * Token disc radius as a fraction of the hex circumradius. Kept well inside
 * the hex (its inradius is 0.866) so the terrain-difficulty bars along the
 * edges — inset 0.13 from the edge, up to 0.15 wide — stay visible with a
 * token standing on the hex, party halo and name label included.
 */
const TOKEN_RADIUS = 0.42;
/** Zoom range expressed as an on-screen hex circumradius (px). */
const HEX_MAX_SCREEN = 240;
const HEX_MIN_SCREEN = 0.6;

/**
 * Text raster resolution for a glyph drawn at PIN_BASE_FONT that will show
 * `screenPx` tall on screen. Bucketed to powers of two so a zoom sweep
 * re-rasterizes every label a couple of times, not continuously; capped so a
 * fully zoomed-in map does not allocate giant textures per pin.
 */
function rasterResolution(screenPx: number): number {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const needed = (screenPx * dpr) / PIN_BASE_FONT;
  let res = 2;
  while (res < needed && res < 16) res *= 2;
  return res;
}
/**
 * How far the pointer must travel before a token grab becomes a drag (issue
 * #75). A mouse is precise; a fingertip is ~10mm wide and never lands still,
 * so on touch the token has to stay put until the move is clearly deliberate.
 */
const DRAG_THRESHOLD_MOUSE = 3;
const DRAG_THRESHOLD_TOUCH = 12;
/** Tag colour for a party note whose owner has no character colour. */
const NOTE_DEFAULT_TINT = 0x8fb4ff;

type PinContainer = Container & {
  __pin?: { worldSize: number; minScreen: number; maxScreen?: number; baseAlpha?: number };
};

interface TokenView {
  root: Container;
  body: Graphics;
  glyph: Text;
  /** Crest sprite (retinue markers); null until the sticker texture lands. */
  icon: Sprite | null;
  label: Text;
  token: Token;
  targetX: number;
  targetY: number;
  dragging: boolean;
  /** Shrink factor when sharing a hex with other tokens. */
  crowdScale: number;
}

/**
 * Owns the PixiJS scene. React never touches Pixi: the engine subscribes to
 * the session/ui stores and reconciles the display list imperatively.
 */
/** `MapInfo.outline` holds at most this many points (shared schema). */
const MAX_OUTLINE_POINTS = 2000;

export class CanvasEngine {
  private app = new Application();
  private viewport!: Viewport;
  private host!: HTMLElement;

  private imageLayerC = new Container();
  private terrainG = new Graphics();
  private gridG = new Graphics();
  // Terrain difficulty marks on hex edges, drawn over the grid.
  private edgesG = new Graphics();
  /** Nested maps: the margin mask outside this map's outline, child outlines, the outline draft. */
  private nestG = new Graphics();
  private nestLabelsC = new Container();
  /** Nested maps: the child map being aligned over this one. */
  private placeC = new Container();
  private placeOutlineG = new Graphics();
  private placeSprites = new Map<string, Sprite>();
  private placeKey = '';
  private placeDrag: { start: { x: number; y: number }; x: number; y: number } | null = null;
  /** An outline stroke in flight: screen start, and the world samples so far. */
  private outlineDown: { x: number; y: number; pts: { x: number; y: number }[] } | null = null;
  private outlineStrokeG = new Graphics();
  private pointerGlobal = { x: 0, y: 0 };
  private lastNestKey = '';
  private lastProjected: NonNullable<CampaignState['mapState']>['projected'] = [];
  // Fog is a dark sheet with the non-hidden hexes erased out of it. The erase
  // happens inside a filtered container (its own offscreen pass), so holes are
  // pixel-perfect — no polygon-with-holes triangulation, which produced sliver
  // artifacts between adjacent hexes.
  private fogC = new Container();
  private fogSheetG = new Graphics();
  private fogEraseG = new Graphics();
  private fogAlpha = new AlphaFilter({ alpha: 1 });
  // Light tint over *visible* hexes so the explored trail reads brightest.
  private exploredC = new Container();
  private exploredG = new Graphics();
  private exploredAlpha = new AlphaFilter({ alpha: 0.3 });
  private pinsC = new Container();
  // Day/night tint: a single generous rect above pins/terrain, below tokens,
  // redrawn whenever the view, clock or toggle changes. Cheap — no per-hex work.
  private tintG = new Graphics();
  private tokensC = new Container();
  private pendingC = new Container();
  /** Planned NPC journeys (DM only): dashed lines in each traveller's colour. */
  private routesG = new Graphics();
  private senseG = new Graphics();
  // ❔ overlay: wash + glyphs over hexes with sensed-but-unlocated clues.
  private unresolvedC = new Container();
  private trailHighlightG = new Graphics();
  private areaHighlightG = new Graphics();
  private highlightG = new Graphics();

  private tokens = new Map<string, TokenView>();
  private images = new Map<string, Sprite>();

  private layout: HexLayout | null = null;
  private layoutKey = '';
  private lastMap: MapInfo | null = null;
  private lastHexes: HexCell[] = [];
  private lastEdges: HexEdge[] = [];
  /** `lastEdges` indexed for the rules (route costs, impassable checks). */
  private edgeIndex: { source: HexEdge[]; index: EdgeIndex } | null = null;
  private lastFog: FogCell[] = [];
  private lastMarkers: Marker[] = [];
  private lastContents: (Content | ContentPlayerView)[] = [];
  private lastTrails: Trail[] = [];
  private lastTrailSigns: TrailSign[] = [];
  private lastImages: ImageLayer[] = [];
  private lastDiscoveriesRef: unknown = null;
  private lastTintKey = '';
  private role: SeatRole = 'player';
  private myCharacterId: string | null = null;

  private viewDirty = true;
  /** Current hex scale level (0=fine, 1=x sqrt7, 2=x7), derived from zoom. */
  private scaleLevel = 0;
  /** Last pointer position in world px; the calibration line previews to it. */
  private pointerWorld: { x: number; y: number } | null = null;
  private destroyed = false;
  private needsRecenter = false;
  private resizeObserver: ResizeObserver | null = null;
  private unsubs: (() => void)[] = [];

  /**
   * A brush stroke in progress. Terrain and fog paint cells; `region` paints
   * membership of a content footprint (issue #108) — either into the content
   * dialog's local draft (`contentId: null`, committed on save) or straight to
   * the server as `content.area` deltas.
   */
  private stroke: {
    mode: 'paint' | 'fog' | 'region';
    pending: Map<string, HexCoord>;
    timer: number;
    /** Region mode: the content being painted, or null for the dialog draft. */
    contentId?: string | null;
    /** Region mode: polarity, latched at stroke start so it can't flip mid-drag. */
    erase?: boolean;
  } | null = null;
  /**
   * A token grab in progress. It starts *armed* (`active: false`): the token
   * only follows the pointer once it has travelled past DRAG_THRESHOLD, so a
   * tap (or the wobble of a finger) selects the token instead of dispatching a
   * move, and a second finger landing on the map cancels it back into a pinch.
   */
  private drag: { view: TokenView; startX: number; startY: number; active: boolean } | null = null;
  private panning = false;
  /** DM shift+drag rubber band (world coords) for bulk content selection. */
  private boxSelect: { start: { x: number; y: number }; end: { x: number; y: number } } | null =
    null;
  /**
   * Fog states by hex key for route finding (issue #130), rebuilt only when
   * the fog snapshot changes — a hover-time BFS must not rebuild a
   * 100k-cell map each time.
   */
  private fogIndex: { source: FogCell[]; states: Map<string, FogCell['state']> } | null = null;

  async init(host: HTMLElement): Promise<void> {
    this.host = host;
    await this.app.init({
      background: 0x0b0d12,
      resizeTo: host,
      antialias: true,
      resolution: Math.min(window.devicePixelRatio, 2),
      autoDensity: true,
    });
    if (this.destroyed) {
      this.app.destroy(true);
      return;
    }
    host.appendChild(this.app.canvas);
    if (import.meta.env.DEV) {
      (window as unknown as { __engine: CanvasEngine }).__engine = this;
    }

    this.viewport = new Viewport({
      events: this.app.renderer.events,
      screenWidth: host.clientWidth,
      screenHeight: host.clientHeight,
    });
    this.viewport
      .drag({ mouseButtons: 'all' })
      .wheel({ smooth: 4 })
      .pinch()
      .decelerate({ friction: 0.9 })
      .clampZoom({ minScale: 0.05, maxScale: 6 });
    // The real limits follow the map's hex size (see `applyZoomLimits`).
    this.app.stage.addChild(this.viewport);

    this.fogEraseG.blendMode = 'erase';
    this.fogC.addChild(this.fogSheetG, this.fogEraseG);
    this.fogC.filters = [this.fogAlpha];
    this.exploredC.addChild(this.exploredG);
    this.exploredC.filters = [this.exploredAlpha];

    this.viewport.addChild(this.imageLayerC);
    this.viewport.addChild(this.terrainG);
    this.viewport.addChild(this.gridG);
    this.viewport.addChild(this.edgesG);
    this.viewport.addChild(this.placeC);
    this.viewport.addChild(this.nestG);
    this.viewport.addChild(this.nestLabelsC);
    this.viewport.addChild(this.outlineStrokeG);
    this.viewport.addChild(this.pinsC);
    this.viewport.addChild(this.tintG);
    this.viewport.addChild(this.routesG);
    this.viewport.addChild(this.tokensC);
    this.viewport.addChild(this.pendingC);
    this.viewport.addChild(this.exploredC);
    this.viewport.addChild(this.fogC);
    this.viewport.addChild(this.senseG);
    this.viewport.addChild(this.unresolvedC);
    this.viewport.addChild(this.trailHighlightG);
    this.viewport.addChild(this.areaHighlightG);
    this.viewport.addChild(this.highlightG);

    // Every layer except tokensC must be event-transparent: Pixi treats any
    // Graphics whose geometry covers the pointer as a hit-search terminator
    // even when non-interactive, which would steal pointerdown from tokens
    // under the fog/highlight overlays.
    for (const layer of [
      this.imageLayerC,
      this.terrainG,
      this.gridG,
      this.edgesG,
      this.placeC,
      this.nestG,
      this.nestLabelsC,
      this.outlineStrokeG,
      this.pinsC,
      this.tintG,
      this.routesG,
      this.pendingC,
      this.exploredC,
      this.fogC,
      this.senseG,
      this.unresolvedC,
      this.trailHighlightG,
      this.areaHighlightG,
      this.highlightG,
    ]) {
      layer.eventMode = 'none';
    }

    this.viewport.on('moved', () => {
      this.viewDirty = true;
      this.updatePinPopupPos();
    });
    this.app.renderer.on('resize', (w: number, h: number) => {
      this.viewport.resize(w, h);
      this.viewDirty = true;
    });
    // Pixi's resizeTo only reacts to window resizes; track the host element
    // directly so a 0-sized mount (layout not settled yet) recovers.
    this.resizeObserver = new ResizeObserver(() => {
      const w = host.clientWidth;
      const h = host.clientHeight;
      if (w > 0 && h > 0 && (this.viewport.screenWidth !== w || this.viewport.screenHeight !== h)) {
        this.app.renderer.resize(w, h);
        this.viewport.resize(w, h);
        this.viewDirty = true;
        if (this.needsRecenter) this.recenter();
      }
    });
    this.resizeObserver.observe(host);

    this.wireInteraction();

    this.app.ticker.add(() => this.tick());

    const sessionUnsub = useSession.subscribe((s, prev) => {
      if (s.version !== prev.version) this.applyState();
    });
    const uiUnsub = useUi.subscribe((u, prev) => {
      if (u.spacePan !== prev.spacePan) {
        this.updateDragMode();
        this.viewport.cursor = u.spacePan ? 'grab' : 'default';
      }
      if (
        u.movingContentId !== prev.movingContentId ||
        u.movingTokenId !== prev.movingTokenId ||
        u.routeDraft !== prev.routeDraft
      ) {
        this.viewport.cursor =
          u.movingContentId || u.movingTokenId || u.routeDraft ? 'crosshair' : 'default';
      }
      if (u.routeDraft !== prev.routeDraft) this.drawRoutes();
      if (u.placing !== prev.placing) {
        // The saved outline of the map being moved would only confuse.
        if (u.placing?.childId !== prev.placing?.childId) this.drawNesting();
        void this.syncPlacing();
        this.viewport.cursor = u.placing ? 'move' : 'default';
      }
      if (u.placeScaleBy !== null && u.placeScaleBy !== prev.placeScaleBy) {
        const c = this.viewport.center;
        this.scalePlacing(u.placeScaleBy, { x: c.x, y: c.y });
        useUi.getState().set('placeScaleBy', null);
      }
      if (u.outlineDraft !== prev.outlineDraft) {
        this.drawNesting();
        this.viewport.cursor = u.outlineDraft ? 'crosshair' : 'default';
      }
      if (u.focusRequest && u.focusRequest !== prev.focusRequest) {
        this.centerOnHex(u.focusRequest, u.focusRequest.keepZoom);
        useUi.getState().set('focusRequest', null);
      }
      if (u.scaleLock !== prev.scaleLock) {
        this.updateScaleLevel();
      }
      if (u.dimUnexplored !== prev.dimUnexplored) {
        this.drawPins();
      }
      if (u.dayNightTint !== prev.dayNightTint) {
        this.viewDirty = true;
      }
      if (u.senseHighlight !== prev.senseHighlight) {
        this.drawSenseHighlight();
      }
      if (u.unresolvedClues !== prev.unresolvedClues) {
        this.drawUnresolvedClues();
      }
      if (u.trailHighlight !== prev.trailHighlight) {
        this.drawTrailHighlight();
      }
      if (u.areaHighlight !== prev.areaHighlight || u.areaPaint !== prev.areaPaint) {
        this.drawAreaHighlight();
        if ((u.areaPaint !== null) !== (prev.areaPaint !== null)) {
          this.viewport.cursor = u.areaPaint ? 'crosshair' : 'default';
          this.drawHighlight(); // the brush ring follows the pointer in paint mode
        }
      }
      // A cancelled/accepted proposal hands the highlight back to the region
      // tool's own preview.
      if (u.areaProposal !== prev.areaProposal && u.areaProposal === null) {
        this.syncRegionHighlight();
      }
      if (u.tool !== prev.tool || u.regionTargetId !== prev.regionTargetId) {
        this.syncRegionHighlight();
        const crosshair = (t: Tool) => t === 'region' || t === 'calibrate' || t === 'edge';
        if (crosshair(u.tool) !== crosshair(prev.tool)) {
          this.viewport.cursor = crosshair(u.tool) ? 'crosshair' : 'default';
        }
      }
      if (u.selectedHex !== prev.selectedHex) {
        this.updatePinPopupPos();
      }
      if (
        u.tool !== prev.tool ||
        u.selectedHex !== prev.selectedHex ||
        u.hoverHex !== prev.hoverHex ||
        u.brushRadius !== prev.brushRadius ||
        u.measureStart !== prev.measureStart ||
        u.calibrateLine !== prev.calibrateLine ||
        u.selectedTokenId !== prev.selectedTokenId ||
        u.trailDraft !== prev.trailDraft
      ) {
        if (u.tool !== prev.tool) this.updateDragMode();
        this.drawHighlight();
      }
    });
    this.unsubs.push(sessionUnsub, uiUnsub);

    this.applyState();
    this.recenter();
    if (import.meta.env.DEV) {
      (window as unknown as { __engine?: CanvasEngine }).__engine = this;
    }
  }

  destroy(): void {
    this.destroyed = true;
    this.resizeObserver?.disconnect();
    for (const u of this.unsubs) u();
    if (this.app.renderer) {
      this.app.destroy(true, { children: true });
    }
  }

  // -- state application -----------------------------------------------------

  private applyState(): void {
    const session = useSession.getState();
    const state = session.state;
    this.role = session.role ?? 'player';
    this.myCharacterId =
      session.viewingAs?.characterId ??
      state?.seats.find((seat) => seat.id === session.seatId)?.characterId ?? null;
    const map = activeMap(state);

    if (!state || !map || !state.mapState) {
      this.clearAll();
      return;
    }

    const layoutKey = `${map.id}|${map.orientation}|${map.hexSize}|${map.originX}|${map.originY}`;
    const layoutChanged = layoutKey !== this.layoutKey;
    if (layoutChanged) {
      const isNewMap = this.lastMap?.id !== map.id;
      this.layoutKey = layoutKey;
      this.layout = {
        orientation: map.orientation,
        size: map.hexSize,
        origin: { x: map.originX, y: map.originY },
      };
      this.applyZoomLimits(map.hexSize);
      if (isNewMap) {
        this.tokensReset();
      }
    }
    const styleChanged =
      layoutChanged || JSON.stringify(map.gridStyle) !== JSON.stringify(this.lastMap?.gridStyle);
    this.lastMap = map;

    const ms = state.mapState;

    // Day/night tint tracks the clock and daylight settings, independent of
    // the map layers above — redraw the (cheap) tint rect when either moves.
    const tintKey = `${state.campaign.time.minutes}|${state.campaign.settings.sunriseHour}|${state.campaign.settings.sunsetHour}`;
    if (tintKey !== this.lastTintKey) {
      this.lastTintKey = tintKey;
      this.viewDirty = true;
    }

    if (layoutChanged || !hexCellsEqual(ms.hexes, this.lastHexes) || styleChanged) {
      this.lastHexes = ms.hexes;
      this.drawTerrain();
    }
    if (layoutChanged || !hexEdgesEqual(ms.edges, this.lastEdges)) {
      this.lastEdges = ms.edges;
      this.drawEdges();
    }
    if (layoutChanged || !fogCellsEqual(ms.fog, this.lastFog)) {
      this.lastFog = ms.fog;
      this.viewDirty = true; // fog drawn with view-dependent cover
      if (useUi.getState().dimUnexplored && this.role === 'dm') this.drawPins();
    }
    if (state.discoveries !== this.lastDiscoveriesRef) {
      this.lastDiscoveriesRef = state.discoveries;
      if (useUi.getState().dimUnexplored && this.role === 'dm') this.drawPins();
    }
    if (styleChanged) this.viewDirty = true;

    if (layoutChanged || !imagesEqual(ms.imageLayers, this.lastImages)) {
      this.lastImages = ms.imageLayers;
      void this.reconcileImages(ms.imageLayers);
    }

    this.reconcileTokens(ms.tokens, layoutChanged);
    this.drawPendingMoves(ms.pendingMoves);
    this.drawRoutes();

    // Outlines depend on every map's nesting, not just this one's.
    const nestKey =
      map.id + '|' + JSON.stringify(state.maps.map((m) => [m.id, m.name, m.placement, m.outline]));
    if (layoutChanged || nestKey !== this.lastNestKey) {
      this.lastNestKey = nestKey;
      this.drawNesting();
    }

    const projectedChanged = JSON.stringify(ms.projected) !== JSON.stringify(this.lastProjected);
    if (
      layoutChanged ||
      projectedChanged ||
      !markersEqual(ms.markers, this.lastMarkers) ||
      !contentsEqual(ms.contents, this.lastContents) ||
      JSON.stringify(ms.trails) !== JSON.stringify(this.lastTrails) ||
      JSON.stringify(ms.trailSigns) !== JSON.stringify(this.lastTrailSigns)
    ) {
      this.lastMarkers = ms.markers;
      this.lastContents = ms.contents;
      this.lastProjected = ms.projected;
      this.lastTrails = ms.trails;
      this.lastTrailSigns = ms.trailSigns;
      this.drawPins();
      // The brush target may have grown/shrunk (this snapshot, another DM, an
      // undo) — refresh its preview unless a stroke is mid-flight.
      if (useUi.getState().tool === 'region') this.syncRegionHighlight();
    }

    // Cheap when the toggle is off; when on, fog/discoveries/tokens all feed it.
    this.drawUnresolvedClues();
    this.drawHighlight();
    this.updatePinPopupPos();

    if (layoutChanged && this.lastMapIdForCenter !== map.id) {
      this.lastMapIdForCenter = map.id;
      this.recenter();
      // Arriving from another map at a particular spot ("Open <map>").
      const focus = useUi.getState().pendingFocus;
      if (focus) {
        useUi.getState().set('pendingFocus', null);
        if (focus.mapId === map.id) {
          if (focus.tokenId) {
            useUi.getState().focusToken({ id: focus.tokenId, q: focus.q, r: focus.r });
          } else {
            this.centerOnHex(focus);
            useUi.getState().selectHex({ q: focus.q, r: focus.r });
          }
        }
      }
      // Sense/trail/area-highlight cells belong to the previous map.
      useUi.getState().set('senseHighlight', null);
      this.drawSenseHighlight();
      useUi.getState().set('trailHighlight', null);
      this.drawTrailHighlight();
      useUi.getState().set('areaHighlight', null);
      this.drawAreaHighlight();
    }
  }

  private lastMapIdForCenter = '';

  /**
   * Zoom limits in terms of how big a hex may get on screen, not a fixed
   * scale factor. A fixed `maxScale: 6` was fine at 12px hexes (72px on
   * screen) and useless once the live maps moved to ~5px hexes (31px):
   * players could no longer zoom in on a hex. Now any map zooms in until a
   * hex is about HEX_MAX_SCREEN wide and out until it is HEX_MIN_SCREEN.
   */
  private applyZoomLimits(hexSize: number): void {
    const size = Math.max(1, hexSize);
    const maxScale = Math.max(6, HEX_MAX_SCREEN / size);
    const minScale = Math.min(0.05, HEX_MIN_SCREEN / size);
    this.viewport.plugins.remove('clamp-zoom');
    this.viewport.clampZoom({ minScale, maxScale });
  }

  private clearAll(): void {
    this.pendingC.removeChildren().forEach((c) => c.destroy({ children: true }));
    this.terrainG.clear();
    this.gridG.clear();
    this.fogSheetG.clear();
    this.fogEraseG.clear();
    this.exploredG.clear();
    this.senseG.clear();
    this.unresolvedC.removeChildren().forEach((c) => c.destroy({ children: true }));
    this.trailHighlightG.clear();
    this.areaHighlightG.clear();
    this.highlightG.clear();
    this.tintG.clear();
    this.pinsC.removeChildren().forEach((c) => c.destroy({ children: true }));
    this.tokensReset();
    for (const sprite of this.images.values()) sprite.destroy();
    this.images.clear();
    this.imageLayerC.removeChildren();
    this.layout = null;
    this.layoutKey = '';
    this.lastMap = null;
    this.lastHexes = [];
    this.lastEdges = [];
    this.edgesG.clear();
    this.lastFog = [];
    this.lastMarkers = [];
    this.lastContents = [];
    this.lastProjected = [];
    this.lastNestKey = '';
    this.nestG.clear();
    this.nestLabelsC.removeChildren().forEach((c) => c.destroy({ children: true }));
    this.lastTrails = [];
    this.lastTrailSigns = [];
    this.lastImages = [];
  }

  private tokensReset(): void {
    for (const view of this.tokens.values()) view.root.destroy({ children: true });
    this.tokens.clear();
    this.tokensC.removeChildren();
  }

  /** Center the viewport on the map's content. */
  recenter(): void {
    if (!this.layout) return;
    if (this.viewport.screenWidth <= 0 || this.viewport.screenHeight <= 0) {
      // Layout hasn't settled; the resize observer re-runs this.
      this.needsRecenter = true;
      return;
    }
    this.needsRecenter = false;
    const cells = this.lastHexes;
    if (cells.length > 0) {
      let minX = Infinity,
        minY = Infinity,
        maxX = -Infinity,
        maxY = -Infinity;
      for (const c of cells) {
        const p = hexToPixel(this.layout, c);
        minX = Math.min(minX, p.x);
        minY = Math.min(minY, p.y);
        maxX = Math.max(maxX, p.x);
        maxY = Math.max(maxY, p.y);
      }
      const cx = (minX + maxX) / 2;
      const cy = (minY + maxY) / 2;
      const w = maxX - minX + this.layout.size * 4;
      const h = maxY - minY + this.layout.size * 4;
      const scale = Math.min(this.viewport.screenWidth / w, this.viewport.screenHeight / h, 1.5);
      this.viewport.setZoom(Math.max(scale, 0.05), true);
      this.viewport.moveCenter(cx, cy);
    } else if (this.images.size > 0) {
      const sprite = [...this.images.values()][0]!;
      this.viewport.moveCenter(sprite.x + sprite.width / 2, sprite.y + sprite.height / 2);
    } else {
      this.viewport.setZoom(1, true);
      this.viewport.moveCenter(this.layout.origin.x, this.layout.origin.y);
    }
    this.viewDirty = true;
  }

  // -- drawing ---------------------------------------------------------------

  private corners(): { x: number; y: number }[] {
    return hexCornerOffsets(this.layout!);
  }

  private polyPoints(
    center: { x: number; y: number },
    corners: { x: number; y: number }[],
  ): number[] {
    const pts: number[] = [];
    for (const c of corners) {
      pts.push(center.x + c.x, center.y + c.y);
    }
    return pts;
  }

  private drawTerrain(): void {
    const g = this.terrainG;
    g.clear();
    if (!this.layout || !this.lastMap) return;
    const alpha = this.lastMap.gridStyle.terrainOpacity;
    if (alpha <= 0) return;
    const corners = this.corners();
    // Group by terrain to minimize fill switches.
    const byTerrain = new Map<string, HexCell[]>();
    for (const cell of this.lastHexes) {
      const list = byTerrain.get(cell.terrain) ?? [];
      list.push(cell);
      byTerrain.set(cell.terrain, list);
    }
    for (const [terrain, cells] of byTerrain) {
      const color = TERRAINS[terrain as keyof typeof TERRAINS]?.color ?? '#888888';
      for (const cell of cells) {
        const center = hexToPixel(this.layout, cell);
        g.poly(this.polyPoints(center, corners));
      }
      g.fill({ color, alpha });
    }
  }

  /**
   * Terrain difficulty on hex edges: a bar just inside the hex you would be
   * LEAVING, along the shared edge, with a chevron pointing the way the
   * penalty applies. Difficult is amber, very difficult orange, impassable a
   * heavy dark-red bar; an edge marked both ways reads as a double line.
   * World-space sizes, so the marks scale with the hexes.
   */
  private drawEdges(): void {
    const g = this.edgesG;
    g.clear();
    if (!this.layout || this.lastEdges.length === 0) return;
    const size = this.layout.size;
    const inset = size * 0.13;
    const trim = 0.14; // shorten each end so neighbouring bars don't fuse into a ring
    for (const edge of this.lastEdges) {
      const style = EDGE_STYLE[edge.difficulty];
      const center = hexToPixel(this.layout, edge);
      const [a, b] = hexEdgeCorners(this.layout, edge, edge.dir);
      const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      // Inward unit vector (edge midpoint → hex centre), scaled to the inset.
      const len = Math.hypot(center.x - mid.x, center.y - mid.y) || 1;
      const ix = ((center.x - mid.x) / len) * inset;
      const iy = ((center.y - mid.y) / len) * inset;
      const ax = a.x + (b.x - a.x) * trim + ix;
      const ay = a.y + (b.y - a.y) * trim + iy;
      const bx = b.x - (b.x - a.x) * trim + ix;
      const by = b.y - (b.y - a.y) * trim + iy;
      g.moveTo(ax, ay);
      g.lineTo(bx, by);
      g.stroke({ width: size * style.width, color: style.color, alpha: 0.95, cap: 'round' });
      // Chevron from the bar out to the edge: the direction that costs.
      const elen = Math.hypot(b.x - a.x, b.y - a.y) || 1;
      const ux = ((b.x - a.x) / elen) * size * 0.1;
      const uy = ((b.y - a.y) / elen) * size * 0.1;
      g.poly([
        mid.x + ix - ux,
        mid.y + iy - uy,
        mid.x + ix + ux,
        mid.y + iy + uy,
        mid.x - ix * 0.25,
        mid.y - iy * 0.25,
      ]);
      g.fill({ color: style.color, alpha: 0.95 });
    }
  }

  /** The current edges as the rules' index, rebuilt only when the snapshot's array changes. */
  private edges(): EdgeIndex {
    if (!this.edgeIndex || this.edgeIndex.source !== this.lastEdges) {
      this.edgeIndex = { source: this.lastEdges, index: indexEdges(this.lastEdges) };
    }
    return this.edgeIndex.index;
  }

  /**
   * Derive the hex scale level from zoom (with hysteresis) unless the user
   * locked a level. Fine hexes below ~15 screen px step up to the next scale.
   */
  private updateScaleLevel(): void {
    if (!this.layout) return;
    const lock = useUi.getState().scaleLock;
    let next: number;
    if (lock !== 'auto') {
      next = lock;
    } else {
      const zoom = this.viewport.scale.x;
      const fineWidth = 2 * this.layout.size * zoom;
      next = 0;
      // Step up while the current level's hexes are under the threshold.
      while (next < MAX_SCALE_LEVEL && fineWidth * Math.pow(SUPER_SCALE, next) < 15) next++;
      // Hysteresis: resist flapping right at the boundary.
      if (next !== this.scaleLevel) {
        const width = fineWidth * Math.pow(SUPER_SCALE, Math.min(next, this.scaleLevel));
        if (Math.abs(width - 15) < 1.5) next = this.scaleLevel;
      }
    }
    if (next !== this.scaleLevel) {
      this.scaleLevel = next;
      useUi.getState().set('currentScale', next as 0 | 1 | 2);
      this.viewDirty = true;
      this.drawPins();
    }
  }

  /** Enumerate coarse cell centers (fine axial) covering a pixel rect. */
  private superCellsInRect(
    level: number,
    minX: number,
    minY: number,
    maxX: number,
    maxY: number,
  ): { q: number; r: number }[] {
    const layout = this.layout!;
    const cornersPx = [
      { x: minX, y: minY },
      { x: maxX, y: minY },
      { x: minX, y: maxY },
      { x: maxX, y: maxY },
    ];
    let iMin = Infinity,
      iMax = -Infinity,
      jMin = Infinity,
      jMax = -Infinity;
    for (const pnt of cornersPx) {
      const fine = pixelToHex(layout, pnt);
      const f = fractionalIndex(fine.q, fine.r, level);
      iMin = Math.min(iMin, f.i);
      iMax = Math.max(iMax, f.i);
      jMin = Math.min(jMin, f.j);
      jMax = Math.max(jMax, f.j);
    }
    const out: { q: number; r: number }[] = [];
    for (let i = Math.floor(iMin) - 1; i <= Math.ceil(iMax) + 1; i++) {
      for (let j = Math.floor(jMin) - 1; j <= Math.ceil(jMax) + 1; j++) {
        out.push(indexToFineCenter({ q: i, r: j }, level));
      }
    }
    return out;
  }

  /** Grid lines + fog cover are viewport-dependent; redrawn when the view moves. */
  private drawViewDependent(): void {
    if (!this.layout || !this.lastMap) {
      this.gridG.clear();
      this.fogSheetG.clear();
      this.fogEraseG.clear();
      this.exploredG.clear();
      return;
    }
    const bounds = this.viewport.getVisibleBounds();
    const pad = this.layout.size * 2;
    const cells = hexesInPixelRect(
      this.layout,
      bounds.x - pad,
      bounds.y - pad,
      bounds.x + bounds.width + pad,
      bounds.y + bounds.height + pad,
    );
    const tooMany = cells.length > 12000;
    const corners = this.corners();

    // Grid lines: fine hexes at level 0, rotated superhex lattice above.
    const grid = this.gridG;
    grid.clear();
    const style = this.lastMap.gridStyle;
    if (style.lineOpacity > 0) {
      if (this.scaleLevel === 0) {
        if (!tooMany) {
          for (const cell of cells) {
            const center = hexToPixel(this.layout, cell);
            const pts = this.polyPoints(center, corners);
            grid.moveTo(pts[0]!, pts[1]!);
            for (let i = 2; i < pts.length; i += 2) grid.lineTo(pts[i]!, pts[i + 1]!);
            grid.closePath();
          }
        }
      } else {
        const superCorners = superCornerOffsets(this.layout, this.scaleLevel);
        const centers = this.superCellsInRect(
          this.scaleLevel,
          bounds.x - pad,
          bounds.y - pad,
          bounds.x + bounds.width + pad,
          bounds.y + bounds.height + pad,
        );
        for (const c of centers) {
          const center = hexToPixel(this.layout, c);
          const pts = this.polyPoints(center, superCorners);
          grid.moveTo(pts[0]!, pts[1]!);
          for (let i = 2; i < pts.length; i += 2) grid.lineTo(pts[i]!, pts[i + 1]!);
          grid.closePath();
        }
      }
      grid.stroke({
        width: (style.lineWidth * (this.scaleLevel > 0 ? 1.6 : 1)) / this.viewport.scale.x,
        color: style.lineColor,
        alpha: style.lineOpacity,
      });
    }

    // Fog cover: an opaque dark sheet; non-hidden hexes are erased out of it
    // (the container's filter isolates the erase to the fog layer). Erasing is
    // idempotent, so slightly-enlarged hexes overlap cleanly with no seams.
    const isDm = this.role === 'dm';
    this.fogAlpha.alpha = isDm ? 0.55 : 1;
    // Swapped per DM preference: explored (actually traversed) renders
    // brightest; visible gets a light tint.
    this.exploredAlpha.alpha = isDm ? 0.18 : 0.3;

    this.fogSheetG.clear();
    this.fogEraseG.clear();
    this.exploredG.clear();

    const margin = Math.max(bounds.width, bounds.height);
    this.fogSheetG.rect(
      bounds.x - margin,
      bounds.y - margin,
      bounds.width + margin * 2,
      bounds.height + margin * 2,
    );
    this.fogSheetG.fill({ color: 0x07080c });

    const holeCorners = corners.map((c) => ({ x: c.x * 1.03, y: c.y * 1.03 }));
    const minX = bounds.x - pad;
    const minY = bounds.y - pad;
    const maxX = bounds.x + bounds.width + pad;
    const maxY = bounds.y + bounds.height + pad;
    for (const f of this.lastFog) {
      const center = hexToPixel(this.layout, f);
      if (center.x < minX || center.x > maxX || center.y < minY || center.y > maxY) continue;
      this.fogEraseG.poly(this.polyPoints(center, holeCorners));
      if (f.state === 'visible') {
        this.exploredG.poly(this.polyPoints(center, holeCorners));
      }
    }
    this.fogEraseG.fill({ color: 0xffffff });
    this.exploredG.fill({ color: 0x0b0d12 });

    this.drawTint(bounds);
    this.updatePinScales();
  }

  /**
   * Day/night map tint (#58): a single rect covering the visible area
   * generously, tinted to match the campaign clock. Purely cosmetic — no
   * per-hex work, cheap to redraw on every view/clock/toggle change.
   */
  private drawTint(bounds: { x: number; y: number; width: number; height: number }): void {
    this.tintG.clear();
    if (!useUi.getState().dayNightTint) return;
    const state = useSession.getState().state;
    const time = state?.campaign.time;
    if (!time) return;
    const settings = state.campaign.settings;
    const tint = tintForClock(time.minutes, settings);
    if (!tint) return;
    const margin = Math.max(bounds.width, bounds.height);
    this.tintG.rect(
      bounds.x - margin,
      bounds.y - margin,
      bounds.width + margin * 2,
      bounds.height + margin * 2,
    );
    this.tintG.fill({ color: tint.color, alpha: tint.alpha });
  }

  /**
   * Scale pins and tokens: each occupies its intended world footprint, clamped
   * to a minimum on-screen size so nothing vanishes when zoomed out. Because
   * pins are rasterized at PIN_BASE_FONT with extra resolution, they stay
   * sharp as the player zooms in.
   */
  private updatePinScales(): void {
    if (!this.layout) return;
    const zoom = this.viewport.scale.x;
    for (const child of this.pinsC.children) {
      const meta = (child as PinContainer).__pin;
      if (!meta) continue;
      let effectiveWorld = Math.max(meta.worldSize, meta.minScreen / zoom);
      // Region labels also cap in SCREEN pixels: zooming into a region should
      // shrink its printed-map name out of the way, not fill the viewport —
      // and once the viewer is well inside the region, fade it back like an
      // atlas label so it stops competing with the hexes underneath.
      if (meta.maxScreen !== undefined) {
        const capWorld = Math.max(meta.maxScreen, meta.minScreen) / zoom;
        effectiveWorld = Math.min(effectiveWorld, capWorld);
        if (meta.baseAlpha !== undefined) {
          // overshoot 1x → unchanged; 4x past the cap → faded to 25%.
          const overshoot = meta.worldSize / capWorld;
          const t = Math.min(1, Math.max(0, (overshoot - 1) / 3));
          child.alpha = meta.baseAlpha * (1 - 0.75 * t);
        }
      }
      child.scale.set(effectiveWorld / PIN_BASE_FONT);
      // Re-rasterize when the zoom outgrows the bitmap (see rasterResolution).
      const res = rasterResolution(effectiveWorld * zoom);
      for (const part of (child as Container).children) {
        if (part instanceof Text && part.resolution !== res) part.resolution = res;
      }
    }
    // Party/NPC tokens: same guarantee — never smaller than a thumbprint.
    const tokenWorldDiameter = this.layout.size * TOKEN_RADIUS * 2;
    const tokenScale = Math.max(1, TOKEN_MIN_SCREEN / (tokenWorldDiameter * zoom));
    const tokenFont = this.layout.size * TOKEN_RADIUS * tokenScale * zoom;
    const tokenRes = rasterResolution(tokenFont);
    for (const view of this.tokens.values()) {
      view.root.scale.set(tokenScale * view.crowdScale);
      if (view.glyph.resolution !== tokenRes) view.glyph.resolution = tokenRes;
      if (view.label.resolution !== tokenRes) view.label.resolution = tokenRes;
    }
  }

  /**
   * The visited hexes a clicked sense can be observed from. Deliberately loud
   * — a strong gold fill, a dark halo and a thick bright rim — because it sits
   * over a busy painted map and dim fog, and a player clicking an old
   * observation needs to spot the cells at a glance, not hunt for a tint.
   */
  private drawSenseHighlight(): void {
    const g = this.senseG;
    g.clear();
    if (!this.layout) return;
    const highlight = useUi.getState().senseHighlight;
    if (!highlight) return;
    const corners = this.corners();
    const px = 1 / this.viewport.scale.x;
    const cellPolys = () => {
      for (const cell of highlight.cells) {
        g.poly(this.polyPoints(hexToPixel(this.layout!, cell), corners));
      }
    };
    cellPolys();
    g.fill({ color: 0xffd23f, alpha: 0.5 });
    // Dark halo under the rim so the gold reads on light terrain too.
    cellPolys();
    g.stroke({ width: 6 * px, color: 0x1a1200, alpha: 0.6 });
    cellPolys();
    g.stroke({ width: 3 * px, color: 0xffe680, alpha: 1 });
  }

  /**
   * ❔ overlay (top-bar toggle, both roles): a teal wash plus a glyph over the
   * visited hexes a clue was sensed from whose source nobody has located yet.
   * Players get their own senses, the DM the party-wide picture — the
   * knowledge boundary lives in `unresolvedClueCells`, this just draws it.
   */
  private drawUnresolvedClues(): void {
    this.unresolvedC.removeChildren().forEach((c) => c.destroy({ children: true }));
    if (!this.layout || !useUi.getState().unresolvedClues) return;
    const state = useSession.getState().state;
    if (!state) return;
    const cells = unresolvedClueCells(state, this.role);
    if (cells.length === 0) return;
    const corners = this.corners();
    const g = new Graphics();
    for (const cell of cells) g.poly(this.polyPoints(hexToPixel(this.layout, cell), corners));
    g.fill({ color: 0x4fc3d9, alpha: 0.22 });
    for (const cell of cells) g.poly(this.polyPoints(hexToPixel(this.layout, cell), corners));
    g.stroke({ width: 1.5 / this.viewport.scale.x, color: 0x4fc3d9, alpha: 0.7 });
    this.unresolvedC.addChild(g);
    // Rasterize the glyph at a comfortable size and scale it into the hex so
    // it stays crisp at any zoom (a 5px font would be a smudge).
    const GLYPH_FONT = 24;
    const scale = (this.layout.size * 0.95) / GLYPH_FONT;
    for (const cell of cells) {
      const glyph = new Text({
        text: '❔',
        style: { fontSize: GLYPH_FONT, align: 'center' },
        resolution: 3,
      });
      glyph.anchor.set(0.5);
      glyph.scale.set(scale);
      const p = hexToPixel(this.layout, cell);
      glyph.position.set(p.x, p.y);
      this.unresolvedC.addChild(glyph);
    }
  }

  /**
   * Highlight a clicked trail: soft fill over its cells plus a connecting
   * line in cell order. The DM gets the whole path; players get only the
   * cells passed in (their character's discovered signs) — the caller is
   * responsible for that knowledge boundary, this just draws what it's given.
   */
  private drawTrailHighlight(): void {
    const g = this.trailHighlightG;
    g.clear();
    if (!this.layout) return;
    const highlight = useUi.getState().trailHighlight;
    if (!highlight || highlight.cells.length === 0) return;
    const corners = this.corners();
    for (const cell of highlight.cells) {
      const center = hexToPixel(this.layout, cell);
      g.poly(this.polyPoints(center, corners));
    }
    g.fill({ color: 0x8b7fd4, alpha: 0.18 });
    if (highlight.cells.length > 1) {
      const pts = highlight.cells.map((c) => hexToPixel(this.layout!, c));
      for (let i = 0; i < pts.length; i++) {
        if (i === 0) g.moveTo(pts[i]!.x, pts[i]!.y);
        else g.lineTo(pts[i]!.x, pts[i]!.y);
      }
      g.stroke({ width: 2.5 / this.viewport.scale.x, color: 0x8b7fd4, alpha: 0.75 });
    }
    for (const cell of highlight.cells) {
      const center = hexToPixel(this.layout, cell);
      g.poly(this.polyPoints(center, corners));
    }
    g.stroke({ width: 1.5 / this.viewport.scale.x, color: 0x8b7fd4, alpha: 0.55 });
  }

  /**
   * Region footprint (issue #69): a wash over every hex of a clicked
   * multi-hex content, or — while the DM is painting — the live draft. The
   * draft wins so the DM always sees what they're editing.
   */
  private drawAreaHighlight(): void {
    const g = this.areaHighlightG;
    g.clear();
    if (!this.layout) return;
    const ui = useUi.getState();
    // An auto-detect recommendation (issue #113) is not the footprint yet, so
    // it gets its own amber wash and a heavier outline — Pixi's Graphics has
    // no dashed stroke, and weight reads at every zoom where dashes wouldn't.
    const proposal = ui.areaPaint === null && ui.areaHighlight?.proposal === true;
    // "Painting" (a warmer wash) covers both authoring modes: the dialog's
    // draft and the Region tool's live target.
    const painting =
      !proposal && (ui.areaPaint !== null || (ui.tool === 'region' && this.role === 'dm'));
    const cells = ui.areaPaint?.cells ?? ui.areaHighlight?.cells ?? [];
    if (cells.length === 0) return;
    const color = proposal ? 0xd9a441 : painting ? 0x6fae6a : 0x59a5c4;
    const corners = this.corners();
    for (const cell of cells) {
      const center = hexToPixel(this.layout, cell);
      g.poly(this.polyPoints(center, corners));
    }
    g.fill({ color, alpha: proposal ? 0.28 : painting ? 0.3 : 0.2 });
    for (const cell of cells) {
      const center = hexToPixel(this.layout, cell);
      g.poly(this.polyPoints(center, corners));
    }
    g.stroke({
      width: (proposal ? 2.5 : 1.5) / this.viewport.scale.x,
      color,
      alpha: proposal ? 0.95 : 0.6,
    });
  }

  /** The content item on this map with that id, if it's still there. */
  private findContent(contentId: string): Content | ContentPlayerView | null {
    return this.lastContents.find((c) => c.id === contentId) ?? null;
  }

  /**
   * Point the footprint highlight at the region tool's target (issue #108):
   * picking a tool or a target shows what the brush will paint into. A stroke
   * in progress owns the highlight — a snapshot landing mid-drag must not
   * yank the optimistic cells back.
   */
  private syncRegionHighlight(): void {
    if (this.stroke?.mode === 'region') return;
    const ui = useUi.getState();
    // A pending auto-detect proposal owns the highlight until it's accepted
    // or cancelled — a snapshot must not swap it back for the stored area.
    if (ui.areaProposal) return;
    if (ui.tool !== 'region' || this.role !== 'dm') {
      // Leaving the tool takes its own preview with it; a highlight the DM
      // opened from a panel (a different item) stays put.
      if (ui.areaHighlight && ui.areaHighlight.contentId === ui.regionTargetId) {
        ui.set('areaHighlight', null);
        this.drawAreaHighlight();
      }
      return;
    }
    const target = ui.regionTargetId ? this.findContent(ui.regionTargetId) : null;
    ui.set('areaHighlight', target ? { contentId: target.id, cells: contentCells(target) } : null);
    this.drawAreaHighlight();
  }

  /** Keep the selected-hex actions glued to the map for both roles. */
  private updatePinPopupPos(): void {
    const ui = useUi.getState();
    if (!this.layout || !ui.selectedHex) {
      if (ui.pinPopup) ui.set('pinPopup', null);
      return;
    }
    const p = hexToPixel(this.layout, ui.selectedHex);
    const sp = this.viewport.toScreen(p.x, p.y);
    const zoom = this.viewport.scale.x;
    const width = this.viewport.screenWidth;
    const height = this.viewport.screenHeight;
    if (sp.x < 0 || sp.x > width || sp.y < 0 || sp.y > height) {
      if (ui.pinPopup) ui.set('pinPopup', null);
      return;
    }
    const offset = this.layout.size * zoom * 0.95;
    ui.set('pinPopup', { x: sp.x, y: sp.y - offset, belowY: sp.y + offset, width, height });
  }

  private drawHighlight(): void {
    const g = this.highlightG;
    g.clear();
    if (!this.layout) return;
    const ui = useUi.getState();
    const corners = this.corners();
    const lineW = 2 / this.viewport.scale.x;

    const lvl = this.scaleLevel;
    const activeCorners = lvl === 0 ? corners : superCornerOffsets(this.layout, lvl);
    const cellCenter = (h: { q: number; r: number }) =>
      hexToPixel(this.layout!, lvl === 0 ? h : indexToFineCenter(fineToIndex(h, lvl), lvl));

    if (ui.selectedHex) {
      const center = cellCenter(ui.selectedHex);
      g.poly(this.polyPoints(center, activeCorners));
      g.stroke({ width: lineW * 1.5, color: 0xc9a24b, alpha: 1 });
    }
    if (ui.hoverHex && ui.tool !== 'calibrate') {
      const isBrush =
        (ui.tool === 'paint' ||
          ui.tool === 'fog' ||
          ui.tool === 'region' ||
          ui.areaPaint !== null) &&
        this.role === 'dm';
      let centers: { x: number; y: number }[];
      if (lvl === 0) {
        const cells = isBrush ? hexRange(ui.hoverHex, ui.brushRadius) : [ui.hoverHex];
        centers = cells.map((c) => hexToPixel(this.layout!, c));
      } else {
        const idx = fineToIndex(ui.hoverHex, lvl);
        const indices = isBrush ? superIndexRange(idx, ui.brushRadius) : [idx];
        centers = indices.map((i2) => hexToPixel(this.layout!, indexToFineCenter(i2, lvl)));
      }
      for (const center of centers) {
        g.poly(this.polyPoints(center, activeCorners));
      }
      g.stroke({ width: lineW, color: 0xffffff, alpha: 0.6 });
      if (isBrush) {
        for (const center of centers) {
          g.poly(this.polyPoints(center, activeCorners));
        }
        g.fill({ color: 0xffffff, alpha: 0.08 });
      }
    }
    // Edge tool: light up the edge of the hovered hex nearest the pointer —
    // the crossing a click would mark (leaving this hex that way).
    if (ui.tool === 'edge' && ui.hoverHex && this.pointerWorld && this.role === 'dm' && lvl === 0) {
      const dir = nearestEdgeDirection(this.layout, ui.hoverHex, this.pointerWorld);
      const [a, b] = hexEdgeCorners(this.layout, ui.hoverHex, dir);
      g.moveTo(a.x, a.y);
      g.lineTo(b.x, b.y);
      g.stroke({ width: lineW * 3, color: 0xffffff, alpha: 0.9, cap: 'round' });
    }
    if (ui.tool === 'measure' && ui.measureStart && ui.hoverHex) {
      const a = hexToPixel(this.layout, ui.measureStart);
      const b = hexToPixel(this.layout, ui.hoverHex);
      g.moveTo(a.x, a.y);
      g.lineTo(b.x, b.y);
      g.stroke({ width: lineW * 1.5, color: 0x8b7fd4, alpha: 0.9 });
    }

    // Route preview for a token in flight (issue #130): the explored path the
    // server will walk, drawn hex-centre to hex-centre with a light wash on
    // each hex; a missing route paints the destination in warning red.
    if (ui.routePreview) {
      const cells = ui.routePreview.cells;
      if (cells && cells.length > 1) {
        const pts = cells.map((c) => hexToPixel(this.layout!, c));
        for (let i = 0; i < pts.length; i++) {
          if (i === 0) g.moveTo(pts[i]!.x, pts[i]!.y);
          else g.lineTo(pts[i]!.x, pts[i]!.y);
        }
        g.stroke({ width: lineW * 2, color: 0xd9b44f, alpha: 0.9 });
        for (const c of cells) g.poly(this.polyPoints(hexToPixel(this.layout!, c), corners));
        g.fill({ color: 0xd9b44f, alpha: 0.12 });
      } else if (!cells) {
        const center = cellCenter(ui.routePreview.target);
        g.poly(this.polyPoints(center, activeCorners));
        g.stroke({ width: lineW * 2, color: 0xd96c4f, alpha: 0.9 });
      }
    }

    // Scale calibration: the line matched to a map image's scale bar. Free
    // world points, not hex-snapped — the bar has nothing to do with the grid
    // yet. Before the second click the line follows the pointer.
    if (ui.tool === 'calibrate' && ui.calibrateLine) {
      const a = ui.calibrateLine.a;
      const b = ui.calibrateLine.b ?? this.pointerWorld;
      const knob = 5 / this.viewport.scale.x;
      const tick = 9 / this.viewport.scale.x;
      if (b) {
        // End ticks perpendicular to the line make the endpoints easy to
        // line up against the bar's own ticks.
        const len = Math.hypot(b.x - a.x, b.y - a.y) || 1;
        const nx = (-(b.y - a.y) / len) * tick;
        const ny = ((b.x - a.x) / len) * tick;
        g.moveTo(a.x, a.y);
        g.lineTo(b.x, b.y);
        g.moveTo(a.x - nx, a.y - ny);
        g.lineTo(a.x + nx, a.y + ny);
        g.moveTo(b.x - nx, b.y - ny);
        g.lineTo(b.x + nx, b.y + ny);
        g.stroke({
          width: lineW * 1.5,
          color: 0xd9b44f,
          alpha: ui.calibrateLine.b ? 0.95 : 0.6,
        });
      }
      g.circle(a.x, a.y, knob);
      if (ui.calibrateLine.b) g.circle(b!.x, b!.y, knob);
      g.fill({ color: 0xd9b44f, alpha: 0.95 });
    }

    // Shift+drag rubber band for content selection.
    if (this.boxSelect) {
      const b = this.boxSelect;
      g.rect(
        Math.min(b.start.x, b.end.x),
        Math.min(b.start.y, b.end.y),
        Math.abs(b.end.x - b.start.x),
        Math.abs(b.end.y - b.start.y),
      );
      g.fill({ color: 0xd9b44f, alpha: 0.08 });
      g.rect(
        Math.min(b.start.x, b.end.x),
        Math.min(b.start.y, b.end.y),
        Math.abs(b.end.x - b.start.x),
        Math.abs(b.end.y - b.start.y),
      );
      g.stroke({ width: lineW * 1.5, color: 0xd9b44f, alpha: 0.9 });
    }

    // Trail tool: preview the path being drawn.
    if (ui.tool === 'trail' && ui.trailDraft.length) {
      const pts = ui.trailDraft.map((c) => hexToPixel(this.layout!, c));
      for (let i = 0; i < pts.length; i++) {
        if (i === 0) g.moveTo(pts[i]!.x, pts[i]!.y);
        else g.lineTo(pts[i]!.x, pts[i]!.y);
      }
      if (pts.length > 1) g.stroke({ width: lineW * 2, color: 0x8a6f4d, alpha: 0.85 });
      for (const p of pts) {
        g.circle(p.x, p.y, this.layout.size * 0.18);
      }
      g.fill({ color: 0x8a6f4d, alpha: 0.9 });
    }
  }

  /**
   * Pins are authored at a fixed base font (crisp rasterization) and scaled:
   * they occupy a real footprint in world space (cities at least a full hex),
   * never shrink below a readable on-screen minimum when zoomed out, and grow
   * naturally — still sharp — as players zoom in.
   */
  /**
   * Sticker id → rasterized SVG texture. SVGs load asynchronously, so the
   * first draw falls back to the marker's emoji glyph and `drawPins` is
   * replayed once the texture lands (each id is fetched at most once).
   */
  private stickerTextures = new Map<string, Texture>();
  private stickerLoading = new Set<string>();

  private stickerTexture(icon: string): Texture | null {
    const cached = this.stickerTextures.get(icon);
    if (cached) return cached;
    if (this.stickerLoading.has(icon)) return null;
    const url = stickerUrl(icon);
    if (!url) return null; // unknown id (older client/newer data): keep the glyph
    this.stickerLoading.add(icon);
    void Assets.load<Texture>(url)
      .then((texture) => {
        if (this.destroyed) return;
        this.stickerTextures.set(icon, texture);
        this.drawPins();
        // A token wearing this crest can swap its glyph for the sprite now.
        for (const view of this.tokens.values()) {
          if (view.token.icon === icon) this.styleTokenView(view, view.token);
        }
      })
      .catch(() => {
        /* leave the glyph fallback in place */
      });
    return null;
  }

  private buildPin(opts: {
    glyph: string;
    /** Sticker id; when its texture is loaded it replaces the glyph. */
    icon?: string;
    label?: string;
    chip: boolean;
    /** Player-placed party note: rounded-rect tag tinted with the owner's colour. */
    note?: boolean;
    tint?: number;
    dmOnly?: boolean;
    worldSize: number;
    minScreen: number;
  }): Container {
    const pin = new Container();
    if (opts.chip) {
      const chip = new Graphics();
      chip.circle(0, 0, PIN_BASE_FONT * 0.72);
      chip.fill({ color: 0x12151d, alpha: 0.88 });
      chip.stroke({ width: PIN_BASE_FONT * 0.07, color: 0xdcb968, alpha: 0.95 });
      pin.addChild(chip);
    }
    if (opts.note) {
      const tint = opts.tint ?? NOTE_DEFAULT_TINT;
      const w = PIN_BASE_FONT * 1.6;
      const h = PIN_BASE_FONT * 1.3;
      const tag = new Graphics();
      tag.roundRect(-w / 2, -h / 2, w, h, PIN_BASE_FONT * 0.32);
      tag.fill({ color: 0x12151d, alpha: 0.82 });
      tag.stroke({ width: PIN_BASE_FONT * 0.1, color: tint, alpha: 0.95 });
      pin.addChild(tag);
      // Owner-coloured dog-ear so a note reads as a note even at a glance.
      const corner = new Graphics();
      corner.circle(
        w / 2 - PIN_BASE_FONT * 0.12,
        -h / 2 + PIN_BASE_FONT * 0.12,
        PIN_BASE_FONT * 0.2,
      );
      corner.fill({ color: tint, alpha: 0.95 });
      pin.addChild(corner);
    }
    const sticker = opts.icon ? this.stickerTexture(opts.icon) : null;
    if (sticker) {
      const sprite = new Sprite(sticker);
      sprite.anchor.set(0.5);
      sprite.setSize(PIN_BASE_FONT * 1.2, PIN_BASE_FONT * 1.2);
      pin.addChild(sprite);
    } else {
      const text = new Text({
        text: opts.glyph,
        style: { fontSize: PIN_BASE_FONT, align: 'center' },
        resolution: 3,
      });
      text.anchor.set(0.5);
      pin.addChild(text);
    }
    if (opts.label) {
      const label = new Text({
        text: opts.label,
        style: {
          fontSize: PIN_BASE_FONT * 0.55,
          fill: 0xffffff,
          fontWeight: '600',
          stroke: { color: 0x000000, width: PIN_BASE_FONT * 0.14 },
          align: 'center',
        },
        resolution: 3,
      });
      label.anchor.set(0.5, 0);
      label.position.set(0, PIN_BASE_FONT * 0.8);
      pin.addChild(label);
    }
    if (opts.dmOnly) {
      const badge = new Text({
        text: '🚫',
        style: { fontSize: PIN_BASE_FONT * 0.42 },
        resolution: 2,
      });
      badge.anchor.set(0.5);
      badge.position.set(PIN_BASE_FONT * 0.55, -PIN_BASE_FONT * 0.5);
      pin.addChild(badge);
      pin.alpha = 0.7;
    }
    (pin as PinContainer).__pin = { worldSize: opts.worldSize, minScreen: opts.minScreen };
    return pin;
  }

  /** seatId → the colour of the character that seat plays (for party notes). */
  private seatTints(): Map<string, number> {
    const st = useSession.getState().state;
    const colors = new Map((st?.characters ?? []).map((c) => [c.id, c.color]));
    const tints = new Map<string, number>();
    for (const seat of st?.seats ?? []) {
      const hex = seat.characterId ? colors.get(seat.characterId) : undefined;
      if (hex) tints.set(seat.id, Number.parseInt(hex.replace('#', ''), 16));
    }
    return tints;
  }

  /** Disabled content: dimmed with a red X — staged, not live for players. */
  private markDisabled(pin: Container): void {
    pin.alpha *= 0.45;
    const x = new Text({
      text: '❌',
      style: { fontSize: PIN_BASE_FONT * 0.55 },
      resolution: 2,
    });
    x.anchor.set(0.5);
    x.position.set(0, 0);
    pin.addChild(x);
  }

  /**
   * Completed content: a green check badge. On a pin it sits on the icon's
   * lower-right shoulder; a region label (no icon) passes its own offset.
   */
  private markCompleted(pin: Container, x = PIN_BASE_FONT * 0.5, y = PIN_BASE_FONT * 0.42): void {
    const r = PIN_BASE_FONT * 0.34;
    const badge = new Graphics();
    badge.circle(0, 0, r);
    badge.fill({ color: 0x1f9d4d });
    badge.stroke({ width: r * 0.22, color: 0x0b1f12, alpha: 0.95 });
    badge.moveTo(-r * 0.48, r * 0.02);
    badge.lineTo(-r * 0.14, r * 0.36);
    badge.lineTo(r * 0.5, -r * 0.32);
    badge.stroke({ width: r * 0.3, color: 0xffffff, cap: 'round', join: 'round' });
    badge.position.set(x, y);
    pin.addChild(badge);
  }

  /** World-space midpoint of a footprint, for labelling a region across it. */
  private footprintCentroid(cells: HexCoord[]): { x: number; y: number } {
    let x = 0;
    let y = 0;
    for (const cell of cells) {
      const p = hexToPixel(this.layout!, cell);
      x += p.x;
      y += p.y;
    }
    return { x: x / cells.length, y: y / cells.length };
  }

  /** World-space horizontal extent of a footprint. */
  private footprintWidth(cells: HexCoord[]): number {
    let min = Infinity;
    let max = -Infinity;
    for (const cell of cells) {
      const p = hexToPixel(this.layout!, cell);
      min = Math.min(min, p.x);
      max = Math.max(max, p.x);
    }
    return max - min;
  }

  private drawPins(): void {
    this.pinsC.removeChildren().forEach((c) => c.destroy({ children: true }));
    if (!this.layout) return;
    const size = this.layout.size;
    const hexWidth = size * 2; // flat-top hex width; the "covers a hex" yardstick

    // DM aid: dim what the players cannot see. For locations the player
    // filter is discovery-based (a pin shows once a character has discovered
    // at least one clue), so that's the signal — not fog.
    const dimUnexplored = useUi.getState().dimUnexplored && this.role === 'dm';
    let discoveredClues: Set<string> | null = null;
    let fogByKey: Map<string, FogCell['state']> | null = null;
    if (dimUnexplored) {
      const st = useSession.getState().state;
      discoveredClues = new Set((st?.discoveries ?? []).map((d) => d.clueId));
      fogByKey = new Map(this.lastFog.map((f) => [hexKey(f.q, f.r), f.state]));
    }

    // Content of the maps nested under this one is drawn like our own, at
    // the hex it projects to. Its footprint is in the home map's hexes, so
    // an away item is treated as a single point here.
    const entries: {
      content: Content | ContentPlayerView;
      at: HexCoord;
      away: boolean;
    }[] = [
      ...this.lastContents.map((c) => ({ content: c, at: { q: c.q, r: c.r }, away: false })),
      ...this.lastProjected.map((p) => ({ content: p.content, at: { q: p.q, r: p.r }, away: true })),
    ];
    for (const { content: item, at, away } of entries) {
      const content = away ? { ...item, area: [] } : item;
      if (content.scaleVisibility < this.scaleLevel) continue;
      // A multi-hex region reads best labelled across the middle of its
      // footprint; single-hex content (and every pin) stays on its anchor.
      const anchor = hexToPixel(this.layout, at);
      const center =
        content.type === 'region' && content.area.length > 0
          ? this.footprintCentroid(contentCells(content))
          : anchor;

      // Regions render as printed-map style text labels, not pins.
      if (content.type === 'region') {
        const label = new Text({
          text: content.title,
          style: {
            fontFamily: 'Georgia, "Times New Roman", serif',
            fontStyle: 'italic',
            fontWeight: '600',
            fontSize: PIN_BASE_FONT,
            fill: 0x3d4633,
            stroke: { color: 0xf2eddd, width: PIN_BASE_FONT * 0.14 },
            align: 'center',
            letterSpacing: 2,
          },
          resolution: 3,
        });
        label.anchor.set(0.5);
        const pin = new Container();
        pin.addChild(label);
        // Bigger footprint for bigger regions; readable minimum when far out.
        // A painted area nudges the label up with the ground it covers, but
        // gently — a province-sized footprint should not shout (the 3x cap
        // made Forest of Wyrms comically large once its area was painted).
        const base = size * (content.scaleVisibility === 2 ? 2.6 : 1.8);
        const worldSize =
          content.area.length > 0
            ? Math.min(
                base * 1.8,
                Math.max(base, this.footprintWidth(contentCells(content)) * 0.35),
              )
            : base;
        pin.position.set(center.x, center.y);
        if (discoveredClues) {
          const known =
            'clues' in content && content.clues.some((cl) => discoveredClues.has(cl.id));
          pin.alpha *= known ? 1 : 0.25;
        }
        if (content.completed) {
          this.markCompleted(pin, -label.width / 2 - PIN_BASE_FONT * 0.55, 0);
        }
        if ('enabled' in content && content.enabled === false) this.markDisabled(pin);
        // baseAlpha captured after the dimming above: updatePinScales fades
        // the label further as the viewer zooms inside the region.
        (pin as PinContainer).__pin = {
          worldSize,
          minScreen: 15,
          maxScreen: 26,
          baseAlpha: pin.alpha,
        };
        this.pinsC.addChild(pin);
        continue;
      }

      const glyph = content.glyph || CONTENT_TYPE_GLYPHS[content.type];
      const isCity = content.type === 'settlement' && content.glyph === '🏰';
      // Cities cover at least a full hex; labeled places sit between; the rest
      // still get a solid footprint.
      const worldSize = isCity
        ? hexWidth * 1.15
        : content.showLabel
          ? hexWidth * 0.85
          : hexWidth * 0.6;
      const minScreen = isCity ? 36 : content.showLabel ? 28 : 21;
      const pin = this.buildPin({
        glyph,
        label: content.showLabel ? content.title : undefined,
        chip: true,
        worldSize,
        minScreen,
      });
      pin.position.set(center.x, center.y);
      if (discoveredClues) {
        const known = 'clues' in content && content.clues.some((cl) => discoveredClues.has(cl.id));
        pin.alpha *= known ? 1 : 0.25;
      }
      if (content.completed) this.markCompleted(pin);
      if ('enabled' in content && content.enabled === false) this.markDisabled(pin);
      this.pinsC.addChild(pin);
    }

    // Markers per hex, spread along the bottom.
    const byHex = new Map<string, Marker[]>();
    for (const m of this.lastMarkers) {
      const key = hexKey(m.q, m.r);
      const list = byHex.get(key) ?? [];
      list.push(m);
      byHex.set(key, list);
    }
    // Party notes (issue #74) get a tag in the placing player's colour.
    const noteTint = this.lastMarkers.some((m) => m.playerPlaced) ? this.seatTints() : null;
    for (const markers of byHex.values()) {
      markers.forEach((m, i) => {
        const center = hexToPixel(this.layout!, { q: m.q, r: m.r });
        const spread = (i - (markers.length - 1) / 2) * size * 0.7;
        // Sticker markers (issue #67) carry their own size multiplier; it
        // scales both the world footprint and the zoomed-out floor so a big
        // sticker stays big at every zoom.
        const scale = m.scale || 1;
        const pin = this.buildPin({
          glyph: m.glyph,
          icon: m.icon,
          chip: false,
          note: m.playerPlaced,
          tint: m.playerPlaced ? noteTint?.get(m.ownerSeatId ?? '') : undefined,
          label: m.playerPlaced && m.label ? truncateLabel(m.label) : undefined,
          dmOnly: m.dmOnly,
          worldSize: size * (m.playerPlaced ? 1.15 : 1.0) * scale,
          minScreen: (m.playerPlaced ? 21 : 19) * scale,
        });
        pin.position.set(center.x + spread, center.y + size * 0.55);
        if (fogByKey) {
          const fog = fogByKey.get(hexKey(m.q, m.r)) ?? 'hidden';
          const playerVisible = !m.dmOnly && fog !== 'hidden';
          pin.alpha *= playerVisible ? 1 : 0.35;
        }
        this.pinsC.addChild(pin);
      });
    }
    this.drawTrails();
    this.updatePinScales();
  }

  /**
   * Trail signs: footstep glyphs with push-direction arrows. Players see the
   * cells their character has discovered (server-computed signs); the DM sees
   * every cell plus a faint connecting line.
   */
  private drawTrails(): void {
    if (!this.layout) return;
    const size = this.layout.size;
    const signs: {
      q: number;
      r: number;
      glyph: string;
      forwardAngle: number | null;
      backwardAngle: number | null;
    }[] = [];
    // Roads: a travel way, drawn for everyone as a solid line (players hold
    // only the stretch on ground they know, so gaps in the fog stay gaps).
    for (const trail of this.lastTrails) {
      if (trail.kind !== 'road') continue;
      const line = new Graphics();
      const pts = trail.cells.map((c) => hexToPixel(this.layout!, c));
      for (let i = 0; i < pts.length; i++) {
        const adjacent = i > 0 && hexDistance(trail.cells[i - 1]!, trail.cells[i]!) === 1;
        if (i === 0 || !adjacent) line.moveTo(pts[i]!.x, pts[i]!.y);
        else line.lineTo(pts[i]!.x, pts[i]!.y);
      }
      line.stroke({ width: Math.max(2, size * 0.16), color: 0x2a2217, alpha: 0.55 });
      if (trail.secret) {
        // A secret road (#197) only ever reaches the DM: the same casing with
        // a broken violet centre, so it cannot be taken for a public road.
        const dash = Math.max(4, size * 0.22);
        for (let i = 1; i < pts.length; i++) {
          if (hexDistance(trail.cells[i - 1]!, trail.cells[i]!) !== 1) continue;
          const a = pts[i - 1]!;
          const b = pts[i]!;
          const len = Math.hypot(b.x - a.x, b.y - a.y);
          for (let d = 0; d < len; d += dash * 2) {
            const t0 = d / len;
            const t1 = Math.min(1, (d + dash) / len);
            line.moveTo(a.x + (b.x - a.x) * t0, a.y + (b.y - a.y) * t0);
            line.lineTo(a.x + (b.x - a.x) * t1, a.y + (b.y - a.y) * t1);
          }
        }
        line.stroke({ width: Math.max(1, size * 0.09), color: 0xc4a3ff, alpha: 0.95 });
        this.pinsC.addChild(line);
        continue;
      }
      for (let i = 0; i < pts.length; i++) {
        const adjacent = i > 0 && hexDistance(trail.cells[i - 1]!, trail.cells[i]!) === 1;
        if (i === 0 || !adjacent) line.moveTo(pts[i]!.x, pts[i]!.y);
        else line.lineTo(pts[i]!.x, pts[i]!.y);
      }
      line.stroke({ width: Math.max(1, size * 0.09), color: 0xd9c08a, alpha: 0.9 });
      this.pinsC.addChild(line);
    }
    if (this.role === 'dm') {
      for (const trail of this.lastTrails) {
        if (trail.kind === 'road') continue;
        // Connecting line for the DM only.
        const line = new Graphics();
        const pts = trail.cells.map((c) => hexToPixel(this.layout!, c));
        for (let i = 0; i < pts.length; i++) {
          if (i === 0) line.moveTo(pts[i]!.x, pts[i]!.y);
          else line.lineTo(pts[i]!.x, pts[i]!.y);
        }
        line.stroke({ width: Math.max(1.5, size * 0.06), color: 0x8a6f4d, alpha: 0.4 });
        this.pinsC.addChild(line);
        trail.cells.forEach((cell, i) => {
          const next = trail.cells[i + 1];
          const prev = trail.cells[i - 1];
          const angle = (a: { q: number; r: number }, b: { q: number; r: number }) => {
            const pa = hexToPixel(this.layout!, a);
            const pb = hexToPixel(this.layout!, b);
            return (Math.atan2(pb.y - pa.y, pb.x - pa.x) * 180) / Math.PI;
          };
          signs.push({
            q: cell.q,
            r: cell.r,
            glyph: trail.glyph,
            forwardAngle: next ? angle(cell, next) : null,
            backwardAngle: prev ? angle(cell, prev) : null,
          });
        });
      }
    } else {
      for (const s of this.lastTrailSigns) signs.push(s);
    }

    for (const s of signs) {
      const center = hexToPixel(this.layout, { q: s.q, r: s.r });
      const pin = new Container();
      const glyph = new Text({
        text: s.glyph,
        style: { fontSize: PIN_BASE_FONT * 0.7 },
        resolution: 3,
      });
      glyph.anchor.set(0.5);
      pin.addChild(glyph);
      if (s.forwardAngle !== null) {
        const arrow = new Text({
          text: '➤',
          style: { fontSize: PIN_BASE_FONT * 0.5, fill: 0xd9b44f },
          resolution: 3,
        });
        arrow.anchor.set(0.5);
        arrow.rotation = (s.forwardAngle * Math.PI) / 180;
        arrow.position.set(
          Math.cos(arrow.rotation) * PIN_BASE_FONT * 0.75,
          Math.sin(arrow.rotation) * PIN_BASE_FONT * 0.75,
        );
        pin.addChild(arrow);
      }
      if (s.backwardAngle !== null) {
        const back = new Text({
          text: '➤',
          style: { fontSize: PIN_BASE_FONT * 0.34, fill: 0xffffff },
          resolution: 3,
        });
        back.anchor.set(0.5);
        back.alpha = 0.45;
        back.rotation = (s.backwardAngle * Math.PI) / 180;
        back.position.set(
          Math.cos(back.rotation) * PIN_BASE_FONT * 0.7,
          Math.sin(back.rotation) * PIN_BASE_FONT * 0.7,
        );
        pin.addChild(back);
      }
      (pin as PinContainer).__pin = { worldSize: size * 0.9, minScreen: 17 };
      pin.position.set(center.x, center.y - size * 0.25);
      this.pinsC.addChild(pin);
    }
  }

  // -- images ----------------------------------------------------------------

  private async reconcileImages(layers: ImageLayer[]): Promise<void> {
    const wanted = new Set(layers.map((l) => l.id));
    for (const [id, sprite] of this.images) {
      if (!wanted.has(id)) {
        sprite.destroy();
        this.images.delete(id);
      }
    }
    for (const layer of layers) {
      let sprite = this.images.get(layer.id);
      if (!sprite) {
        try {
          const texture = await Assets.load(layer.path);
          if (this.destroyed) return;
          sprite = new Sprite(texture);
          this.images.set(layer.id, sprite);
          this.imageLayerC.addChild(sprite);
        } catch {
          continue;
        }
      }
      sprite.position.set(layer.x, layer.y);
      sprite.scale.set(layer.scale);
      sprite.alpha = layer.dmOnly && this.role === 'dm' ? layer.opacity * 0.6 : layer.opacity;
      sprite.visible = layer.visible;
      sprite.zIndex = layer.z;
    }
    this.imageLayerC.sortableChildren = true;
  }

  // -- tokens ----------------------------------------------------------------

  private reconcileTokens(tokens: Token[], jump: boolean): void {
    if (!this.layout) return;
    const wanted = new Map(tokens.map((t) => [t.id, t]));
    for (const [id, view] of this.tokens) {
      if (!wanted.has(id)) {
        view.root.destroy({ children: true });
        this.tokens.delete(id);
      }
    }
    // Tokens sharing a hex spread into a ring and shrink so all stay visible.
    const byHex = new Map<string, Token[]>();
    for (const t of tokens) {
      const key = hexKey(t.q, t.r);
      const list = byHex.get(key) ?? [];
      list.push(t);
      byHex.set(key, list);
    }
    const size = this.layout.size;
    for (const token of tokens) {
      let view = this.tokens.get(token.id);
      const group = byHex.get(hexKey(token.q, token.r))!;
      const n = group.length;
      const idx = group.findIndex((t) => t.id === token.id);
      const center = hexToPixel(this.layout, token);
      let offX = 0;
      let offY = 0;
      let crowd = 1;
      if (n > 1) {
        const angle = (2 * Math.PI * idx) / n - Math.PI / 2;
        // Spread stays inside the edge bars: offset + shrunken disc < ~0.65.
        const radius = size * (n === 2 ? 0.3 : 0.42);
        offX = Math.cos(angle) * radius;
        offY = Math.sin(angle) * radius;
        crowd = n === 2 ? 0.62 : n <= 4 ? 0.5 : 0.4;
      }
      const target = { x: center.x + offX, y: center.y + offY };
      if (!view) {
        view = this.createTokenView(token);
        this.tokens.set(token.id, view);
        view.root.position.set(target.x, target.y);
      } else if (visualChanged(view.token, token)) {
        this.styleTokenView(view, token);
      }
      view.token = token;
      view.crowdScale = crowd;
      view.targetX = target.x;
      view.targetY = target.y;
      if (jump && !view.dragging) view.root.position.set(target.x, target.y);
    }
    this.updatePinScales();
  }

  /**
   * Planned NPC journeys (retinue markers): every routed token's remaining
   * path as a dashed line in its colour, plus the DM's route draft in
   * progress (brighter, with the computed legs between the clicked
   * waypoints). Players never receive routes, so for them this is a no-op.
   */
  private drawRoutes(): void {
    const g = this.routesG;
    g.clear();
    if (!this.layout) return;
    const size = this.layout.size;
    const dashed = (pts: { x: number; y: number }[], color: number | string, alpha: number, w: number) => {
      const dash = Math.max(4, size * 0.45);
      for (let i = 1; i < pts.length; i++) {
        const a = pts[i - 1]!;
        const b = pts[i]!;
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const dist = Math.hypot(dx, dy) || 1;
        const n = Math.floor(dist / (dash * 1.7));
        for (let k = 0; k <= n; k++) {
          const t0 = (k * dash * 1.7) / dist;
          const t1 = Math.min(1, t0 + dash / dist);
          g.moveTo(a.x + dx * t0, a.y + dy * t0);
          g.lineTo(a.x + dx * t1, a.y + dy * t1);
        }
      }
      g.stroke({ width: w, color, alpha });
    };
    for (const view of this.tokens.values()) {
      const t = view.token;
      if (!t.route.length) continue;
      const pts = [t, ...t.route].map((h) => hexToPixel(this.layout!, h));
      dashed(pts, t.color, 0.85, Math.max(1.5, size * 0.1));
      const end = pts[pts.length - 1]!;
      g.circle(end.x, end.y, size * 0.22);
      g.fill({ color: t.color, alpha: 0.9 });
      g.circle(end.x, end.y, size * 0.22);
      g.stroke({ width: Math.max(1, size * 0.05), color: 0xffffff, alpha: 0.9 });
    }
    // Movers on a neighbouring map whose route runs onto this one (DM only).
    for (const inc of useSession.getState().state?.mapState?.incoming ?? []) {
      const pts = inc.cells.map((h) => hexToPixel(this.layout!, h));
      if (pts.length === 0) continue;
      dashed(pts, inc.color, 0.6, Math.max(1.5, size * 0.1));
      const start = pts[0]!;
      const end = pts[pts.length - 1]!;
      g.circle(start.x, start.y, size * 0.3);
      g.stroke({ width: Math.max(1, size * 0.07), color: inc.color, alpha: 0.9 });
      g.circle(end.x, end.y, size * 0.22);
      g.fill({ color: inc.color, alpha: 0.6 });
    }
    const draft = useUi.getState().routeDraft;
    if (draft) {
      const view = this.tokens.get(draft.tokenId);
      if (view) {
        const cells = this.draftRouteCells(view.token, draft.waypoints);
        const pts = cells.map((h) => hexToPixel(this.layout!, h));
        dashed(pts, 0xd9b44f, 0.95, Math.max(2, size * 0.14));
        for (const wp of draft.waypoints) {
          const p = hexToPixel(this.layout!, wp);
          g.circle(p.x, p.y, size * 0.26);
          g.fill({ color: 0xd9b44f, alpha: 0.95 });
        }
      }
    }
  }

  /** The hexes a route draft would walk, legs routed like the server will. */
  draftRouteCells(token: Token, waypoints: HexCoord[]): HexCoord[] {
    const settings = useSession.getState().state?.campaign.settings;
    const retinue = settings?.retinues.find((rn) => rn.id === token.retinueId);
    const mode = resolveTravelMode(
      token.travelMode ?? retinue?.travelMode ?? 'foot',
      settings?.customTravelModes ?? [],
    );
    return [
      { q: token.q, r: token.r },
      ...planJourney(this.journeyWorld(), mode.medium, token, waypoints),
    ];
  }

  /** Dashed declared-travel paths with a ghost token at the destination. */
  private drawPendingMoves(
    pending: {
      fromQ: number;
      fromR: number;
      toQ: number;
      toR: number;
      color: string;
      label: string;
    }[],
  ): void {
    this.pendingC.removeChildren().forEach((c) => c.destroy({ children: true }));
    if (!this.layout || !pending.length) return;
    const size = this.layout.size;
    for (const pm of pending) {
      const a = hexToPixel(this.layout, { q: pm.fromQ, r: pm.fromR });
      const b = hexToPixel(this.layout, { q: pm.toQ, r: pm.toR });
      const g = new Graphics();
      // dashed line
      const dx = b.x - a.x,
        dy = b.y - a.y;
      const dist = Math.hypot(dx, dy) || 1;
      const dash = Math.max(6, size * 0.6);
      const n = Math.floor(dist / (dash * 1.6));
      for (let i = 0; i <= n; i++) {
        const t0 = (i * dash * 1.6) / dist;
        const t1 = Math.min(1, t0 + dash / dist);
        g.moveTo(a.x + dx * t0, a.y + dy * t0);
        g.lineTo(a.x + dx * t1, a.y + dy * t1);
      }
      g.stroke({ width: Math.max(2, size * 0.12), color: pm.color, alpha: 0.9 });
      g.circle(b.x, b.y, size * TOKEN_RADIUS);
      g.fill({ color: pm.color, alpha: 0.35 });
      g.circle(b.x, b.y, size * TOKEN_RADIUS);
      g.stroke({ width: Math.max(1.5, size * 0.08), color: 0xffffff, alpha: 0.8 });
      this.pendingC.addChild(g);
      const label = new Text({
        text: `${pm.label}?`,
        style: {
          fontSize: 13,
          fill: 0xffffff,
          fontWeight: '700',
          stroke: { color: 0x000000, width: 3 },
        },
        resolution: 3,
      });
      label.anchor.set(0.5, 0);
      label.position.set(b.x, b.y + size * (TOKEN_RADIUS + 0.12));
      (label as unknown as PinContainer).__pin = { worldSize: size, minScreen: 14 };
      this.pendingC.addChild(label);
    }
  }

  private createTokenView(token: Token): TokenView {
    const root = new Container();
    const body = new Graphics();
    // Rasterized at PIN_BASE_FONT and scaled down to the hex, like pins:
    // a 2px world font rendered at 3x is a 6px bitmap, useless at high zoom.
    const glyph = new Text({ text: '', style: { fontSize: PIN_BASE_FONT }, resolution: 3 });
    glyph.anchor.set(0.5);
    const label = new Text({
      text: '',
      style: {
        fontSize: PIN_BASE_FONT,
        fill: 0xffffff,
        stroke: { color: 0x000000, width: PIN_BASE_FONT * 0.28 },
      },
      resolution: 3,
    });
    label.anchor.set(0.5, 0);
    root.addChild(body, glyph, label);
    this.tokensC.addChild(root);
    const view: TokenView = {
      root,
      body,
      glyph,
      icon: null,
      label,
      token,
      targetX: 0,
      targetY: 0,
      dragging: false,
      crowdScale: 1,
    };
    this.styleTokenView(view, token);
    this.wireTokenDrag(view);
    return view;
  }

  private styleTokenView(view: TokenView, token: Token): void {
    const size = (this.layout?.size ?? 40) * TOKEN_RADIUS;
    view.body.clear();
    view.body.circle(0, 0, size);
    view.body.fill({ color: token.color });
    view.body.stroke({ width: size * 0.09, color: token.kind === 'pc' ? 0xffffff : 0x22252e });
    if (token.kind === 'npc' && !token.playerVisible) {
      view.body.circle(0, 0, size);
      view.body.stroke({ width: size * 0.09, color: 0xd96c4f, alpha: 0.9 });
    }
    if (token.partyId) {
      // Halo marking a party member — the group moves as one.
      view.body.circle(0, 0, size * 1.18);
      view.body.stroke({ width: size * 0.07, color: 0xd9b44f, alpha: 0.75 });
    }
    // Text is rasterized at a fixed comfortable size and scaled down into the
    // token, not rendered at its world-unit size: a 3-mile hex makes the label
    // ~1px tall in world units, and a 1px raster blown up 30x at max zoom is
    // a smudge. `updatePinScales` bumps the raster resolution with the zoom
    // so the text stays crisp all the way to the zoom cap.
    const text = token.glyph || initials(token.label);
    view.glyph.text = text;
    view.glyph.style.fill = 0xffffff;
    view.glyph.scale.set((size * (token.glyph ? 1.0 : 0.75)) / PIN_BASE_FONT);
    // A crest (retinue marker) replaces the glyph once its texture is loaded;
    // until then — and for ids this client does not know — the glyph stands.
    const crest = token.icon ? this.stickerTexture(token.icon) : null;
    if (view.icon) {
      view.icon.destroy();
      view.icon = null;
    }
    if (crest) {
      const sprite = new Sprite(crest);
      sprite.anchor.set(0.5);
      sprite.setSize(size * 1.3, size * 1.3);
      view.root.addChildAt(sprite, view.root.getChildIndex(view.glyph) + 1);
      view.icon = sprite;
      view.glyph.visible = false;
    } else {
      view.glyph.visible = true;
    }
    if (token.route.length) {
      // Travelling: a dashed-looking double ring says "on the road".
      view.body.circle(0, 0, size * 1.32);
      view.body.stroke({ width: size * 0.06, color: token.color, alpha: 0.9 });
    }
    view.label.text = token.label;
    view.label.scale.set((size * 0.42) / PIN_BASE_FONT);
    view.label.position.set(0, size * 1.05);
    view.root.alpha = token.kind === 'npc' && !token.playerVisible ? 0.75 : 1;
    // Explicit grab target: hit-testing a bare Container depends on child
    // geometry, which is fragile; a hitArea makes the whole disc grabbable.
    // Touch gets a wider collar than the disc itself — the hit area scales
    // with the token, whose on-screen size is floored at TOKEN_MIN_SCREEN, so
    // this stays a ~44px target even zoomed all the way out.
    view.root.hitArea = new Circle(0, 0, size * (isCoarsePointer() ? 1.7 : 1.25));
  }

  private wireTokenDrag(view: TokenView): void {
    const root = view.root;
    root.eventMode = 'static';
    root.cursor = 'pointer';
    root.on('pointerdown', (e) => {
      if (e.button !== 0) return;
      const ui = useUi.getState();
      if (ui.spacePan) return; // space held: pan instead of dragging the token
      if (ui.tool !== 'select') return;
      if (!this.canMove(view.token)) {
        // Still allow selecting it.
        e.stopPropagation();
        useUi.getState().selectHex({ q: view.token.q, r: view.token.r });
        useUi.getState().set('selectedTokenId', view.token.id);
        return;
      }
      e.stopPropagation();
      // Armed, not dragging: the map stays put and the token stays home until
      // the pointer clears the threshold in `pointermove`.
      this.drag = { view, startX: e.global.x, startY: e.global.y, active: false };
      this.viewport.plugins.pause('drag');
      useUi.getState().set('selectedTokenId', view.token.id);
    });
  }

  private canMove(token: Token): boolean {
    if (this.role === 'dm') return true;
    return token.kind === 'pc' && !!token.characterId && token.characterId === this.myCharacterId;
  }

  // -- interaction -----------------------------------------------------------

  private updateDragMode(): void {
    const ui = useUi.getState();
    const panWithLeft = ui.spacePan || ui.tool === 'select' || this.role !== 'dm';
    this.viewport.plugins.remove('drag');
    this.viewport.drag({ mouseButtons: panWithLeft ? 'all' : 'middle-right' });
  }

  private worldHex(e: { global: { x: number; y: number } }): HexCoord | null {
    if (!this.layout) return null;
    const world = this.viewport.toWorld(e.global.x, e.global.y);
    return pixelToHex(this.layout, world);
  }

  private wireInteraction(): void {
    this.viewport.eventMode = 'static';

    this.viewport.on('pointerdown', (e) => {
      // A second finger while a token is held: that gesture is a pinch, not a
      // move. Hand the map back its token and let pixi-viewport zoom.
      if (this.drag && e.pointerType !== 'mouse') {
        this.cancelTokenDrag();
        return;
      }
      if (e.button !== 0) {
        this.panning = true;
        return;
      }
      const ui = useUi.getState();
      if (ui.spacePan) {
        // Space held: this drag pans, no tool action.
        this.panning = true;
        return;
      }
      const hex = this.worldHex(e);
      if (!hex) return;
      const isDm = this.role === 'dm';

      // Nested maps: while a child map is being aligned, a left drag moves
      // it (right/middle drag or Space still pans the view).
      if (ui.placing && isDm) {
        const world = this.viewport.toWorld(e.global.x, e.global.y);
        this.placeDrag = { start: { x: world.x, y: world.y }, x: ui.placing.x, y: ui.placing.y };
        this.viewport.plugins.pause('drag');
        return;
      }
      // Drawing this map's outline: drag to draw the edge freehand, click
      // for a single corner. The stroke is only pointer samples while it is
      // in flight (no per-hex work, nothing in the store); `finish` thins it
      // and appends it to the draft in one go. Right/middle drag or Space pans.
      if (ui.outlineDraft && isDm) {
        const world = this.viewport.toWorld(e.global.x, e.global.y);
        this.outlineDown = { x: e.global.x, y: e.global.y, pts: [{ x: world.x, y: world.y }] };
        this.viewport.plugins.pause('drag');
        return;
      }

      // DM shift+drag with the select tool: rubber-band content selection.
      if (isDm && ui.tool === 'select' && e.shiftKey) {
        const world = this.viewport.toWorld(e.global.x, e.global.y);
        this.boxSelect = { start: { x: world.x, y: world.y }, end: { x: world.x, y: world.y } };
        this.viewport.plugins.pause('drag');
        this.drawHighlight();
        return;
      }

      // Armed "paint area" mode: drag the brush over footprint membership
      // until the dialog's Done (or Escape) ends it. Nothing is sent until
      // save — the dialog owns this draft (a new item has no id yet).
      if (ui.areaPaint && isDm) {
        this.beginStroke('region', hex, null);
        return;
      }

      // Armed "move content" mode: next click relocates the entry.
      if (ui.movingContentId && isDm) {
        send({ kind: 'content.move', contentId: ui.movingContentId, q: hex.q, r: hex.r });
        useUi.getState().set('movingContentId', null);
        this.viewport.cursor = 'default';
        useSession
          .getState()
          .pushToast({ kind: 'info', title: 'Moved', text: 'Location updated.' });
        return;
      }

      // Route drafting (retinue markers): each click adds a waypoint to the
      // journey being planned in the Tokens/Movers panel; Done there sends
      // it. A player only gets a draft for a group they command (the server
      // checks the orders again). A `send` draft goes out on the first click.
      if (ui.routeDraft) {
        const draft = ui.routeDraft;
        // The draft is kept in the mover's own map's hexes. A click on a
        // different (connected) map is restated there, so a destination can
        // be picked on the map it is actually on.
        const st = useSession.getState().state;
        const viewedId = this.lastMap?.id ?? '';
        const homeId =
          this.tokens.get(draft.tokenId)?.token.mapId ??
          st?.movers.find((m) => m.tokenId === draft.tokenId)?.mapId ??
          viewedId;
        const wp =
          homeId === viewedId
            ? { q: hex.q, r: hex.r }
            : convertHex(new Map((st?.maps ?? []).map((m) => [m.id, m])), viewedId, homeId, hex);
        if (!wp) {
          useSession.getState().pushToast({
            kind: 'error',
            title: 'Not connected',
            text: 'This map is not placed alongside the one they are on.',
          });
          return;
        }
        if (draft.send) {
          useUi.getState().set('routeDraft', null);
          send({ kind: 'token.route', tokenId: draft.tokenId, waypoints: [wp] });
          useSession.getState().pushToast({ kind: 'info', title: 'Sent', text: 'They set out as the clock runs.' });
          return;
        }
        const last = draft.waypoints[draft.waypoints.length - 1];
        if (!last || last.q !== wp.q || last.r !== wp.r) {
          useUi.getState().set('routeDraft', { ...draft, waypoints: [...draft.waypoints, wp] });
        }
        return;
      }

      // Armed "send token here" mode (from the sidebar): next click is the
      // destination — same rules as a drag, without the long mouse travel.
      if (ui.movingTokenId) {
        const view = this.tokens.get(ui.movingTokenId);
        useUi.getState().set('movingTokenId', null);
        this.clearRoutePreview();
        this.viewport.cursor = 'default';
        if (view && this.canMove(view.token)) {
          if (!(hex.q === view.token.q && hex.r === view.token.r)) {
            this.dispatchMove(view.token, hex);
          }
        }
        return;
      }

      switch (ui.tool) {
        case 'select':
          this.panning = true;
          useUi.getState().selectHex(hex);
          break;
        case 'paint':
          if (!isDm) return;
          this.beginStroke('paint', hex);
          break;
        case 'fog':
          if (!isDm) return;
          this.beginStroke('fog', hex);
          break;
        case 'marker': {
          if (!isDm || !this.lastMap) return;
          send({
            kind: 'marker.place',
            marker: {
              mapId: this.lastMap.id,
              q: hex.q,
              r: hex.r,
              // `glyph` stays the non-SVG fallback even when a sticker is
              // chosen; `icon` wins wherever the sticker library is available.
              glyph: ui.markerGlyph,
              icon: ui.markerIcon,
              scale: ui.markerScale,
              label: '',
              dmOnly: ui.markerDmOnly,
            },
          });
          break;
        }
        case 'content':
          if (!isDm) return;
          useUi.getState().set('contentDialogHex', hex);
          useUi.getState().set('editingContentId', null);
          break;
        case 'trail': {
          if (!isDm) return;
          const draft = useUi.getState().trailDraft;
          const idx = draft.findIndex((c) => c.q === hex.q && c.r === hex.r);
          if (idx >= 0) {
            // Clicking an existing node removes it (neighbors reconnect).
            useUi.getState().set(
              'trailDraft',
              draft.filter((_, i) => i !== idx),
            );
          } else if (draft.length < 2) {
            useUi.getState().set('trailDraft', [...draft, hex]);
          } else {
            // Insert into whichever segment grows the least — so clicking
            // between two nodes bends that segment, and clicking past the
            // end extends the trail.
            let best = draft.length; // append
            let bestCost = hexDistance(draft[draft.length - 1]!, hex);
            const prependCost = hexDistance(hex, draft[0]!);
            if (prependCost < bestCost) {
              best = 0;
              bestCost = prependCost;
            }
            for (let i = 0; i < draft.length - 1; i++) {
              const a = draft[i]!;
              const b = draft[i + 1]!;
              const cost = hexDistance(a, hex) + hexDistance(hex, b) - hexDistance(a, b);
              if (cost < bestCost) {
                best = i + 1;
                bestCost = cost;
              }
            }
            const next = [...draft];
            next.splice(best, 0, hex);
            useUi.getState().set('trailDraft', next);
          }
          this.drawHighlight();
          break;
        }
        case 'region': {
          // Region brush (issue #108): drag over the map to grow (or erase)
          // the chosen region's footprint. Without a target there's nothing
          // to paint into — the toolbar panel says so.
          if (!isDm || !ui.regionTargetId) return;
          if (!this.findContent(ui.regionTargetId)) return;
          this.beginStroke('region', hex, ui.regionTargetId);
          break;
        }
        case 'edge': {
          // Terrain difficulty: the click lands in a hex, near one of its
          // edges; the mark is "leaving this hex across that edge" (and the
          // reverse crossing too when the panel says both ways).
          if (!isDm || !this.lastMap || !this.layout || this.scaleLevel !== 0) return;
          const world = this.viewport.toWorld(e.global.x, e.global.y);
          const dir = nearestEdgeDirection(this.layout, hex, world);
          const edges = [{ q: hex.q, r: hex.r, dir, difficulty: ui.edgeDifficulty }];
          if (ui.edgeBothWays) {
            edges.push({ ...reverseEdge({ q: hex.q, r: hex.r, dir }), difficulty: ui.edgeDifficulty });
          }
          send({ kind: 'edge.set', mapId: this.lastMap.id, edges });
          break;
        }
        case 'measure':
          if (ui.measureStart && hexDistance(ui.measureStart, hex) > 0) {
            useUi.getState().set('measureStart', null);
          } else {
            useUi.getState().set('measureStart', hex);
          }
          break;
        case 'calibrate': {
          // First click anchors the line, second finishes it, a third starts
          // over. Free pixels rather than hex centres: the scale bar is on
          // the image, and the grid is what we're about to fit to it.
          if (!isDm) return;
          const world = this.viewport.toWorld(e.global.x, e.global.y);
          const p = { x: world.x, y: world.y };
          const line = ui.calibrateLine;
          if (!line || line.b) {
            useUi.getState().set('calibrateLine', { a: p, b: null });
          } else {
            useUi.getState().set('calibrateLine', { a: line.a, b: p });
          }
          break;
        }
      }
    });

    this.viewport.on('pointermove', (e) => {
      this.pointerGlobal = { x: e.global.x, y: e.global.y };
      if (this.outlineDown) {
        const pts = this.outlineDown.pts;
        const world = this.viewport.toWorld(e.global.x, e.global.y);
        const last = pts[pts.length - 1]!;
        const gap = 2 / this.viewport.scale.x;
        if (Math.hypot(world.x - last.x, world.y - last.y) >= gap) {
          pts.push({ x: world.x, y: world.y });
          const g = this.outlineStrokeG;
          g.clear();
          g.poly(pts.flatMap((p) => [p.x, p.y]), false).stroke({
            color: 0xe0b860,
            width: 3 / this.viewport.scale.x,
          });
        }
        return;
      }
      if (this.placeDrag) {
        const placing = useUi.getState().placing;
        const world = this.viewport.toWorld(e.global.x, e.global.y);
        if (placing) {
          useUi.getState().set('placing', {
            ...placing,
            x: this.placeDrag.x + world.x - this.placeDrag.start.x,
            y: this.placeDrag.y + world.y - this.placeDrag.start.y,
          });
        }
        return;
      }
      if (this.boxSelect) {
        const world = this.viewport.toWorld(e.global.x, e.global.y);
        this.boxSelect.end = { x: world.x, y: world.y };
        this.drawHighlight();
      }
      {
        const world = this.viewport.toWorld(e.global.x, e.global.y);
        this.pointerWorld = { x: world.x, y: world.y };
        const ui0 = useUi.getState();
        if (ui0.tool === 'calibrate' && ui0.calibrateLine && !ui0.calibrateLine.b) {
          this.drawHighlight();
        }
        // The edge tool's highlight moves within a hex, not just between hexes.
        if (ui0.tool === 'edge' && this.role === 'dm') this.drawHighlight();
      }
      const hex = this.worldHex(e);
      const ui = useUi.getState();
      if (hex && (!ui.hoverHex || ui.hoverHex.q !== hex.q || ui.hoverHex.r !== hex.r)) {
        useUi.getState().set('hoverHex', hex);
        if (this.stroke && hex) this.strokeApply(hex);
        // A token in flight previews the route the drop would walk.
        const flying = this.drag?.active
          ? this.drag.view.token
          : ui.movingTokenId
            ? this.tokens.get(ui.movingTokenId)?.token
            : undefined;
        if (flying) this.previewRoute(flying, hex);
        else if (ui.routePreview) useUi.getState().set('routePreview', null);
      }
      if (this.drag) {
        if (!this.drag.active) {
          const threshold = e.pointerType === 'mouse' ? DRAG_THRESHOLD_MOUSE : DRAG_THRESHOLD_TOUCH;
          const travelled = Math.hypot(
            e.global.x - this.drag.startX,
            e.global.y - this.drag.startY,
          );
          if (travelled < threshold) return;
          this.drag.active = true;
          this.drag.view.dragging = true;
          if (hex) this.previewRoute(this.drag.view.token, hex);
        }
        const world = this.viewport.toWorld(e.global.x, e.global.y);
        this.drag.view.root.position.set(world.x, world.y);
      }
    });

    const finish = (e?: { global: { x: number; y: number } }) => {
      // A tap never sends a pointermove, so take the release point itself.
      if (e?.global) this.pointerGlobal = { x: e.global.x, y: e.global.y };
      this.panning = false;
      if (this.placeDrag) {
        this.placeDrag = null;
        this.viewport.plugins.resume('drag');
      }
      if (this.outlineDown) {
        const down = this.outlineDown;
        this.outlineDown = null;
        this.outlineStrokeG.clear();
        this.viewport.plugins.resume('drag');
        const draft = useUi.getState().outlineDraft;
        if (draft) {
          const moved = Math.hypot(this.pointerGlobal.x - down.x, this.pointerGlobal.y - down.y);
          // A click is one corner; a drag is a stroke, thinned to the points
          // that carry its shape (about 2px of slack on screen).
          const added =
            moved < 6 && down.pts.length < 4
              ? [down.pts[0]!]
              : simplifyPathTo(
                  down.pts,
                  2 / this.viewport.scale.x,
                  Math.max(2, MAX_OUTLINE_POINTS - draft.points.length),
                );
          // A stroke picked up where the last one ended would double that corner.
          const tail = draft.points[draft.points.length - 1];
          const join = 4 / this.viewport.scale.x;
          const fresh = added
            .map((p) => ({ x: Math.round(p.x), y: Math.round(p.y) }))
            .filter((p, i) => !(i === 0 && tail && Math.hypot(p.x - tail.x, p.y - tail.y) <= join));
          const points = [...draft.points, ...fresh].slice(0, MAX_OUTLINE_POINTS);
          useUi.getState().set('outlineDraft', {
            ...draft,
            points,
            strokes: [...(draft.strokes ?? []), points.length - draft.points.length],
          });
        }
      }
      if (this.stroke) this.endStroke();
      if (this.drag) this.endTokenDrag();
      if (this.boxSelect) this.endBoxSelect();
    };
    this.viewport.on('pointerup', finish);
    this.viewport.on('pointerupoutside', finish);

    // Shift+wheel sizes the child map being aligned, about the pointer. The
    // listener sits on the host in the capture phase so it runs before
    // pixi-viewport's own wheel zoom on the canvas.
    this.host.addEventListener(
      'wheel',
      (e) => {
        if (!e.shiftKey || !useUi.getState().placing) return;
        e.preventDefault();
        e.stopPropagation();
        const rect = this.host.getBoundingClientRect();
        const world = this.viewport.toWorld(e.clientX - rect.left, e.clientY - rect.top);
        // Shift turns a vertical wheel into a horizontal one in some browsers.
        const delta = e.deltaY || e.deltaX;
        this.scalePlacing(Math.exp(-delta * 0.0015), { x: world.x, y: world.y });
      },
      { capture: true, passive: false },
    );
  }

  // -- nested maps -----------------------------------------------------------

  /** Resize the child map being aligned, keeping `pivot` (world) fixed under it. */
  private scalePlacing(factor: number, pivot: { x: number; y: number }): void {
    const placing = useUi.getState().placing;
    if (!placing || !Number.isFinite(factor) || factor <= 0) return;
    const scale = Math.min(10000, Math.max(0.0001, placing.scale * factor));
    const f = scale / placing.scale;
    useUi.getState().set('placing', {
      ...placing,
      scale,
      x: pivot.x - (pivot.x - placing.x) * f,
      y: pivot.y - (pivot.y - placing.y) * f,
    });
  }

  /** Mirror `ui.placing` into the overlay: the child's images, see-through, over this map. */
  private async syncPlacing(): Promise<void> {
    const placing = useUi.getState().placing;
    if (!placing) {
      this.placeKey = '';
      this.placeSprites.clear();
      this.placeC.removeChildren().forEach((c) => c.destroy({ children: true }));
      this.placeOutlineG = new Graphics();
      return;
    }
    const key = placing.childId + '|' + placing.layers.map((l) => l.id).join(',');
    if (key !== this.placeKey) {
      this.placeKey = key;
      this.placeSprites.clear();
      this.placeC.removeChildren().forEach((c) => c.destroy({ children: true }));
      this.placeOutlineG = new Graphics();
      for (const layer of [...placing.layers].sort((a, b) => a.z - b.z)) {
        if (!layer.visible) continue;
        try {
          const texture = await Assets.load(layer.path);
          if (this.destroyed || this.placeKey !== key) return;
          const sprite = new Sprite(texture);
          sprite.position.set(layer.x, layer.y);
          sprite.scale.set(layer.scale);
          this.placeSprites.set(layer.id, sprite);
          this.placeC.addChild(sprite);
        } catch {
          continue;
        }
      }
      this.placeC.addChild(this.placeOutlineG);
    }
    const now = useUi.getState().placing;
    if (!now || now.childId !== placing.childId) return;
    if (now.fresh) {
      // First placement: put the middle of the child under the middle of the
      // view, so there is something to grab.
      const b = this.placeC.getLocalBounds();
      const c = this.viewport.center;
      useUi.getState().set('placing', {
        ...now,
        fresh: false,
        x: c.x - (b.x + b.width / 2) * now.scale,
        y: c.y - (b.y + b.height / 2) * now.scale,
      });
      return;
    }
    this.placeC.position.set(now.x, now.y);
    this.placeC.scale.set(now.scale);
    for (const sprite of this.placeSprites.values()) sprite.alpha = now.opacity;
    const g = this.placeOutlineG;
    g.clear();
    const b = this.placeC.getLocalBounds();
    const w = 2 / (now.scale * this.viewport.scale.x);
    if (now.outline.length >= 3) {
      g.poly(now.outline.flatMap((p) => [p.x, p.y])).stroke({ color: 0xe0b860, width: w, alpha: 0.95 });
    } else if (b.width > 0) {
      g.rect(b.x, b.y, b.width, b.height).stroke({ color: 0xe0b860, width: w, alpha: 0.8 });
    }
  }

  /**
   * This map's outline (everything outside it is margin, dimmed), the
   * outlines of the maps nested under it, and the outline being drawn.
   */
  private drawNesting(): void {
    const g = this.nestG;
    g.clear();
    this.nestLabelsC.removeChildren().forEach((c) => c.destroy({ children: true }));
    const state = useSession.getState().state;
    const map = this.lastMap;
    if (!state || !map || !this.layout) return;
    const size = this.layout.size;
    const draft = useUi.getState().outlineDraft;
    const drafting = draft && draft.mapId === map.id ? draft.points : null;
    const own = drafting ?? map.outline;

    if (own.length >= 3) {
      const flat = own.flatMap((p) => [p.x, p.y]);
      const xs = own.map((p) => p.x);
      const ys = own.map((p) => p.y);
      const pad = Math.max(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys)) * 4 + size * 400;
      g.rect(Math.min(...xs) - pad, Math.min(...ys) - pad, Math.max(...xs) - Math.min(...xs) + pad * 2, Math.max(...ys) - Math.min(...ys) + pad * 2)
        .fill({ color: 0x0b0d10, alpha: drafting ? 0.4 : 0.62 })
        .poly(flat)
        .cut();
      g.poly(flat).stroke({ color: 0xe0b860, width: size * 0.12, alpha: 0.9 });
    }
    if (drafting) {
      if (drafting.length >= 2 && drafting.length < 3) {
        g.moveTo(drafting[0]!.x, drafting[0]!.y).lineTo(drafting[1]!.x, drafting[1]!.y).stroke({ color: 0xe0b860, width: size * 0.12 });
      }
      for (const p of drafting) g.circle(p.x, p.y, size * 0.22).fill({ color: 0xe0b860 });
    }

    // Other maps of the same tree: child maps (where each lies on this one)
    // and neighbours (the ground past this map's border that another map
    // covers). A map above this one is not drawn: it surrounds everything.
    const maps = new Map(state.maps.map((m) => [m.id, m]));
    for (const child of state.maps) {
      if (child.id === map.id || isAncestor(maps, child.id, map.id)) continue;
      if (child.id === useUi.getState().placing?.childId) continue;
      const outline = outlineOn(maps, child.id, map.id);
      if (outline.length < 3) continue;
      const nested = isAncestor(maps, map.id, child.id);
      const flat = outline.flatMap((p) => [p.x, p.y]);
      const tone = nested ? 0x7fd0c0 : 0xa9b8f0;
      g.poly(flat)
        .fill({ color: tone, alpha: nested ? 0.05 : 0.12 })
        .stroke({ color: tone, width: size * 0.1, alpha: 0.75 });
      const top = outline.reduce((a, b) => (b.y < a.y ? b : a));
      const label = new Text({
        text: nested ? child.name : `→ ${child.name}`,
        style: {
          fontFamily: 'Georgia, "Times New Roman", serif',
          fontStyle: 'italic',
          fontSize: PIN_BASE_FONT,
          fill: nested ? 0xbfe9df : 0xd6defa,
          stroke: { color: 0x10201c, width: PIN_BASE_FONT * 0.16 },
        },
        resolution: 3,
      });
      label.anchor.set(0.5, 1);
      label.scale.set((size * 0.9) / PIN_BASE_FONT);
      label.position.set(top.x, top.y - size * 0.3);
      this.nestLabelsC.addChild(label);
    }
  }

  /** Resolve the rubber band into a bulk content selection. */
  private endBoxSelect(): void {
    const box = this.boxSelect;
    this.boxSelect = null;
    this.updateDragMode();
    this.drawHighlight();
    if (!box || !this.layout) return;
    const minX = Math.min(box.start.x, box.end.x);
    const maxX = Math.max(box.start.x, box.end.x);
    const minY = Math.min(box.start.y, box.end.y);
    const maxY = Math.max(box.start.y, box.end.y);
    if (maxX - minX < 4 && maxY - minY < 4) return; // just a shift-click
    const ids: string[] = [];
    for (const content of this.lastContents) {
      const p = hexToPixel(this.layout, { q: content.q, r: content.r });
      if (p.x >= minX && p.x <= maxX && p.y >= minY && p.y <= maxY) ids.push(content.id);
    }
    useUi.getState().set('contentSelection', ids.length ? ids : null);
  }

  private beginStroke(mode: 'paint' | 'fog', hex: HexCoord): void;
  private beginStroke(mode: 'region', hex: HexCoord, contentId: string | null): void;
  private beginStroke(
    mode: 'paint' | 'fog' | 'region',
    hex: HexCoord,
    contentId: string | null = null,
  ): void {
    this.viewport.plugins.pause('drag');
    this.stroke = {
      mode,
      pending: new Map(),
      timer: 0,
      contentId,
      erase: useUi.getState().regionErase,
    };
    this.strokeApply(hex);
  }

  private strokeApply(hex: HexCoord): void {
    if (!this.stroke || !this.lastMap) return;
    const ui = useUi.getState();
    const lvl = this.scaleLevel;
    const cells =
      lvl === 0
        ? hexRange(hex, ui.brushRadius)
        : superIndexRange(fineToIndex(hex, lvl), ui.brushRadius).flatMap((idx) =>
            superMembers(idx, lvl),
          );
    const fresh: HexCoord[] = [];
    for (const cell of cells) {
      const key = hexKey(cell.q, cell.r);
      if (!this.stroke.pending.has(key)) {
        this.stroke.pending.set(key, cell);
        fresh.push(cell);
      }
    }
    if (!fresh.length) return;
    const session = useSession.getState();
    if (this.stroke.mode === 'paint') {
      session.optimisticPaint(this.lastMap.id, fresh, ui.paintTerrain);
    } else if (this.stroke.mode === 'fog') {
      session.optimisticFog(this.lastMap.id, fresh, ui.fogTarget);
    } else {
      this.regionStrokePreview(fresh);
    }
    const now = performance.now();
    if (now - this.stroke.timer > STROKE_FLUSH_MS) {
      this.flushStroke(false);
      this.stroke.timer = now;
    }
  }

  /**
   * Show a region stroke the moment the brush passes: the dialog's draft and
   * the tool's footprint highlight are the same wash on screen, so both get
   * the cells before any server round trip.
   */
  private regionStrokePreview(fresh: HexCoord[]): void {
    const stroke = this.stroke;
    if (!stroke) return;
    const ui = useUi.getState();
    const target = stroke.contentId ? this.findContent(stroke.contentId) : null;
    const source = stroke.contentId ? ui.areaHighlight?.cells : ui.areaPaint?.cells;
    const cells = new Map<string, HexCoord>();
    for (const cell of source ?? []) cells.set(hexKey(cell.q, cell.r), cell);
    // The anchor hex is a member no matter what the brush does to it.
    const anchorKey = target ? hexKey(target.q, target.r) : null;
    for (const cell of fresh) {
      const key = hexKey(cell.q, cell.r);
      if (stroke.erase) {
        if (key !== anchorKey) cells.delete(key);
      } else {
        cells.set(key, cell);
      }
    }
    const next = [...cells.values()];
    if (stroke.contentId) {
      ui.set('areaHighlight', { contentId: stroke.contentId, cells: next });
    } else {
      ui.set('areaPaint', { ...(ui.areaPaint ?? {}), cells: next });
    }
  }

  private flushStroke(final: boolean): void {
    if (!this.stroke || !this.lastMap) return;
    const cells = [...this.stroke.pending.values()];
    if (cells.length) {
      const ui = useUi.getState();
      if (this.stroke.mode === 'paint') {
        send({ kind: 'terrain.paint', mapId: this.lastMap.id, cells, terrain: ui.paintTerrain });
      } else if (this.stroke.mode === 'fog') {
        send({ kind: 'fog.set', mapId: this.lastMap.id, cells, state: ui.fogTarget });
      } else if (this.stroke.contentId) {
        // The dialog's draft (contentId === null) is committed by its save;
        // the region tool paints an existing item, one delta per flush.
        send(
          this.stroke.erase
            ? { kind: 'content.area', contentId: this.stroke.contentId, remove: cells }
            : { kind: 'content.area', contentId: this.stroke.contentId, add: cells },
        );
      }
    }
    if (final) this.stroke = null;
    else if (this.stroke) this.stroke.pending.clear();
  }

  private endStroke(): void {
    this.flushStroke(true);
    this.updateDragMode();
  }

  /**
   * Give up a token grab without moving anything — the pointer never cleared
   * the drag threshold (a tap), or a second finger arrived and this gesture is
   * really a pinch.
   */
  private cancelTokenDrag(): void {
    const drag = this.drag;
    this.drag = null;
    this.updateDragMode();
    this.clearRoutePreview();
    if (!drag || !this.layout) return;
    drag.view.dragging = false;
    // `targetX/Y` is where the sync loop wants this token (hex centre plus any
    // crowd offset) — snapping to it undoes a partial drag exactly.
    drag.view.root.position.set(drag.view.targetX, drag.view.targetY);
  }

  private endTokenDrag(): void {
    if (this.drag && !this.drag.active) {
      // A tap: select the token and open its hex in the Information panel;
      // nothing moves.
      const token = this.drag.view.token;
      this.cancelTokenDrag();
      const ui = useUi.getState();
      ui.selectHex({ q: token.q, r: token.r });
      ui.set('selectedTokenId', token.id);
      return;
    }
    const drag = this.drag;
    this.drag = null;
    this.updateDragMode();
    this.clearRoutePreview();
    if (!drag || !this.layout) return;
    drag.view.dragging = false;
    const dropHex = pixelToHex(this.layout, {
      x: drag.view.root.position.x,
      y: drag.view.root.position.y,
    });
    const token = drag.view.token;
    const outcome =
      dropHex.q === token.q && dropHex.r === token.r ? 'denied' : this.dispatchMove(token, dropHex);
    if (outcome !== 'moved') {
      // Snap home: the move became a request (ghost shows the destination)
      // or didn't happen at all.
      const p = hexToPixel(this.layout, token);
      drag.view.targetX = p.x;
      drag.view.targetY = p.y;
    }
  }

  /**
   * Send `token` toward a destination hex, honoring the same rules as a drag:
   * players on approval maps declare a request, step-mode limits players to
   * one hex, and a DM holding Alt teleports (no explored trail).
   */
  private dispatchMove(token: Token, dropHex: HexCoord): 'moved' | 'requested' | 'denied' {
    const map = this.lastMap;
    // DM-approved travel: the move becomes a request; a ghost shows the
    // declared destination until the DM resolves it.
    if (this.role !== 'dm' && map?.moveApproval) {
      send({ kind: 'move.request', tokenId: token.id, q: dropHex.q, r: dropHex.r });
      useSession.getState().pushToast({
        kind: 'info',
        title: 'Travel declared',
        text: 'Waiting for the DM to resolve your move.',
      });
      return 'requested';
    }
    // Step-mode limit for players (server validates too): one hex into the
    // unknown, any distance along an explored route (issue #130).
    if (this.role !== 'dm' && map?.moveMode === 'step' && hexDistance(token, dropHex) > 1) {
      const routed = map.routeExplored && this.routeFor(token, dropHex) !== null;
      if (!routed) {
        useSession.getState().pushToast({
          kind: 'info',
          title: map.routeExplored ? 'No explored route' : 'One hex at a time',
          text: map.routeExplored
            ? 'Step one hex at a time into unexplored land, or pick a destination you can reach through explored hexes.'
            : 'This map only allows single-hex steps.',
        });
        return 'denied';
      }
    }
    // An impassable edge stops players here as it does on the server: a routed
    // path never crosses one, so this only bites a step or a straight line.
    if (this.role !== 'dm') {
      const far = hexDistance(token, dropHex) > 1;
      const walk =
        (far && map?.routeExplored ? this.routeFor(token, dropHex) : null) ??
        hexLine(token, dropHex);
      if (pathBlocked(this.edges(), walk)) {
        useSession.getState().pushToast({
          kind: 'info',
          title: 'Impassable',
          text: 'There is no way across that edge on foot.',
        });
        return 'denied';
      }
    }
    const teleport = this.role === 'dm' && useUi.getState().altTeleport;
    useSession.getState().optimisticTokenMove(token.id, dropHex.q, dropHex.r);
    // Party members shift by the same offset; the server moves them for real.
    if (token.partyId) {
      const dq = dropHex.q - token.q;
      const dr = dropHex.r - token.r;
      for (const other of this.tokens.values()) {
        if (other.token.id !== token.id && other.token.partyId === token.partyId) {
          useSession
            .getState()
            .optimisticTokenMove(other.token.id, other.token.q + dq, other.token.r + dr);
        }
      }
    }
    send({ kind: 'token.move', tokenId: token.id, q: dropHex.q, r: dropHex.r, teleport });
    if (teleport) {
      useSession.getState().pushToast({
        kind: 'info',
        title: 'Teleported',
        text: `${token.label || 'Token'} moved without leaving a trail.`,
      });
    }
    // Landing selects the destination, so the inspect tab shows the new hex.
    if (token.kind === 'pc') useUi.getState().selectHex(dropHex);
    return 'moved';
  }

  /**
   * Shortest route through explored/visible fog from a token to a hex, or
   * null when the destination is not reachable over known ground (issue
   * #130). Mirrors the server's `exploredRoute`; the fog a viewer holds is
   * exactly what the server would route over for them.
   */
  routeFor(from: HexCoord, to: HexCoord): HexCoord[] | null {
    const world = this.journeyWorld();
    return findRoute(from, to, exploredPassable(world.fogAt), {
      stepCost: (a, b) => journeyStepCost(world, a, b),
    });
  }

  private terrainIndex: { source: HexCell[]; terrain: Map<string, HexCell['terrain']> } | null = null;
  private roadsIndex: { source: Trail[]; roads: Set<string> } | null = null;

  /**
   * The map as the journey planner sees it (shared `rules/journey.ts`):
   * fog, terrain and roads indexed by hex key, cached against the snapshot
   * arrays they came from — the same weights the server routes with.
   */
  private journeyWorld(): {
    terrainAt: (h: HexCoord) => HexCell['terrain'] | undefined;
    fogAt: (h: HexCoord) => FogCell['state'] | undefined;
    roadAt: (h: HexCoord) => boolean;
    edges: ReturnType<CanvasEngine['edges']>;
  } {
    if (!this.fogIndex || this.fogIndex.source !== this.lastFog) {
      const states = new Map<string, FogCell['state']>();
      for (const f of this.lastFog) states.set(hexKey(f.q, f.r), f.state);
      this.fogIndex = { source: this.lastFog, states };
    }
    if (!this.terrainIndex || this.terrainIndex.source !== this.lastHexes) {
      const terrain = new Map<string, HexCell['terrain']>();
      for (const h of this.lastHexes) terrain.set(hexKey(h.q, h.r), h.terrain);
      this.terrainIndex = { source: this.lastHexes, terrain };
    }
    if (!this.roadsIndex || this.roadsIndex.source !== this.lastTrails) {
      this.roadsIndex = { source: this.lastTrails, roads: roadIndex(this.lastTrails) };
    }
    const fog = this.fogIndex.states;
    const terrain = this.terrainIndex.terrain;
    const roads = this.roadsIndex.roads;
    return {
      terrainAt: (h) => terrain.get(hexKey(h.q, h.r)),
      fogAt: (h) => fog.get(hexKey(h.q, h.r)),
      roadAt: (h) => roads.has(hexKey(h.q, h.r)),
      edges: this.edges(),
    };
  }

  /** Publish the route a drop on `hex` would walk (or that there is none). */
  private previewRoute(token: Token, hex: HexCoord): void {
    const ui = useUi.getState();
    const map = this.lastMap;
    const far = hexDistance(token, hex) > 1;
    const teleporting = ui.altTeleport && this.role === 'dm';
    // A single step only previews when its edge is marked — the readout then
    // says what the climb will cost before the token is dropped.
    if (!teleporting && !far && stepCost(this.edges(), token, hex) !== 1) {
      const cells = [{ q: token.q, r: token.r }, hex];
      ui.set('routePreview', { cells, target: hex, effort: pathEffort(this.edges(), cells) });
      this.drawHighlight();
      return;
    }
    if (!map?.routeExplored || !far || teleporting) {
      if (ui.routePreview) ui.set('routePreview', null);
      this.drawHighlight();
      return;
    }
    const cells = this.routeFor(token, hex);
    ui.set('routePreview', {
      cells,
      target: hex,
      effort: cells ? pathEffort(this.edges(), cells) : null,
    });
    this.drawHighlight();
  }

  private clearRoutePreview(): void {
    const ui = useUi.getState();
    if (ui.routePreview) {
      ui.set('routePreview', null);
      this.drawHighlight();
    }
  }

  /** Center on a PC at a playable scale, rather than fitting the whole map (#157). */
  centerOnParty(): void {
    const pcs = [...this.tokens.values()].filter((v) => v.token.kind === 'pc');
    const selected = useUi.getState().selectedTokenId;
    const view = pcs.find((v) => v.token.characterId === this.myCharacterId && this.myCharacterId !== null)
      ?? pcs.find((v) => v.token.id === selected)
      ?? pcs[0];
    if (view) this.centerOnToken(view.token);
    else this.recenter();
  }

  private centerOnToken(token: Token): void {
    this.centerOnHex(token);
  }

  /** Pan and zoom to a hex at a playable scale (sidebar "jump to" rows). */
  centerOnHex(hex: HexCoord, keepZoom = false): void {
    if (!this.layout) return;
    const p = hexToPixel(this.layout, hex);
    if (keepZoom) {
      this.viewport.moveCenter(p.x, p.y);
      this.viewDirty = true;
      return;
    }
    const selectedScale = useUi.getState().scaleLock;
    const level = selectedScale === 'auto' ? 0 : selectedScale;
    // The selected hex spans 120px. Auto deliberately starts at the finest
    // scale; no fixed zoom cap, which made tiny source-map hexes unreadable.
    const scale = 120 / (2 * this.layout.size * Math.pow(SUPER_SCALE, level));
    this.viewport.setZoom(scale, true);
    this.viewport.moveCenter(p.x, p.y);
    this.viewDirty = true;
  }

  /** Center and zoom the view on the viewer's own PC token ("Go to me"). */
  centerOnMyToken(): void {
    if (!this.layout) return;
    const view = [...this.tokens.values()].find(
      (v) =>
        v.token.kind === 'pc' &&
        v.token.characterId !== null &&
        v.token.characterId === this.myCharacterId,
    );
    if (!view) {
      useSession.getState().pushToast({
        kind: 'info',
        title: 'No token',
        text: 'Your character has no token on this map.',
      });
      return;
    }
    this.centerOnToken(view.token);
  }

  // -- ticker ----------------------------------------------------------------

  private tick(): void {
    this.updateScaleLevel();
    if (this.viewDirty) {
      this.viewDirty = false;
      this.updatePinPopupPos();
      this.drawViewDependent();
      this.drawHighlight();
    }
    // Ease tokens toward their targets.
    for (const view of this.tokens.values()) {
      if (view.dragging) continue;
      const dx = view.targetX - view.root.position.x;
      const dy = view.targetY - view.root.position.y;
      if (Math.abs(dx) + Math.abs(dy) < 0.5) {
        view.root.position.set(view.targetX, view.targetY);
      } else {
        view.root.position.set(view.root.position.x + dx * 0.25, view.root.position.y + dy * 0.25);
      }
    }
  }
}

// -- day/night tint ------------------------------------------------------------

/**
 * Tint color/alpha for the campaign clock: deep blue at night, a warm dusk/
 * dawn wash in the hour to either side of sunset/sunrise, nothing by day.
 */
function tintForClock(
  minutes: number,
  settings: Pick<CampaignSettings, 'sunriseHour' | 'sunsetHour'>,
): { color: number; alpha: number } | null {
  if (isNight(minutes, settings)) return { color: 0x1a2244, alpha: 0.28 };
  const sunrise = settings.sunriseHour ?? 6;
  const sunset = settings.sunsetHour ?? 20;
  const hour = (Math.max(0, Math.floor(minutes)) % MINUTES_PER_DAY) / 60;
  const inDusk = hour >= sunset - 1 && hour < sunset;
  const inDawn = hour >= sunrise && hour < sunrise + 1;
  if (inDusk || inDawn) return { color: 0xd9822b, alpha: 0.12 };
  return null;
}

// -- diff helpers ------------------------------------------------------------

function hexCellsEqual(a: HexCell[], b: HexCell[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!,
      y = b[i]!;
    if (x.q !== y.q || x.r !== y.r || x.terrain !== y.terrain) return false;
  }
  return true;
}

function hexEdgesEqual(a: HexEdge[], b: HexEdge[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!,
      y = b[i]!;
    if (x.q !== y.q || x.r !== y.r || x.dir !== y.dir || x.difficulty !== y.difficulty) return false;
  }
  return true;
}

/** Edge mark colours and bar widths (as a fraction of the hex size). */
const EDGE_STYLE: Record<EdgeDifficulty, { color: number; width: number }> = {
  difficult: { color: 0xe3b341, width: 0.08 },
  very_difficult: { color: 0xe0702f, width: 0.1 },
  impassable: { color: 0x8f1d1d, width: 0.15 },
};

function fogCellsEqual(a: FogCell[], b: FogCell[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!,
      y = b[i]!;
    if (x.q !== y.q || x.r !== y.r || x.state !== y.state) return false;
  }
  return true;
}

/**
 * `shallowEqual` walks every key of the marker, so fields added to
 * `MarkerSchema` (playerPlaced / ownerSeatId, icon / scale) are diffed without
 * touching this comparator — unlike the explicit-field ones below.
 */
function markersEqual(a: Marker[], b: Marker[]): boolean {
  return a.length === b.length && a.every((m, i) => shallowEqual(m, b[i]!));
}

/** Party-note captions render on the map; keep them to a glance. */
function truncateLabel(label: string): string {
  return label.length > 24 ? label.slice(0, 23) + '…' : label;
}

/** Cheap identity for a content footprint, for the pin redraw diff. */
function areaKey(area: { q: number; r: number }[]): string {
  return area.map((c) => `${c.q},${c.r}`).join('|');
}

function contentsEqual(
  a: (Content | ContentPlayerView)[],
  b: (Content | ContentPlayerView)[],
): boolean {
  if (a.length !== b.length) return false;
  return a.every((c, i) => {
    const o = b[i]!;
    return (
      c.id === o.id &&
      c.q === o.q &&
      c.r === o.r &&
      c.glyph === o.glyph &&
      c.type === o.type &&
      c.title === o.title &&
      c.showLabel === o.showLabel &&
      c.completed === o.completed &&
      areaKey(c.area) === areaKey(o.area) &&
      ('enabled' in c ? c.enabled : true) === ('enabled' in o ? o.enabled : true) &&
      ('knownLocation' in c ? c.knownLocation : false) ===
        ('knownLocation' in o ? o.knownLocation : false)
    );
  });
}

function imagesEqual(a: ImageLayer[], b: ImageLayer[]): boolean {
  return a.length === b.length && a.every((l, i) => shallowEqual(l, b[i]!));
}

function shallowEqual(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  for (const key of Object.keys(a)) {
    if (a[key] !== b[key]) return false;
  }
  return true;
}

function visualChanged(a: Token, b: Token): boolean {
  return (
    a.label !== b.label ||
    a.color !== b.color ||
    a.glyph !== b.glyph ||
    a.kind !== b.kind ||
    a.playerVisible !== b.playerVisible ||
    a.partyId !== b.partyId ||
    a.icon !== b.icon ||
    (a.route.length > 0) !== (b.route.length > 0)
  );
}

function initials(label: string): string {
  return label
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]!.toUpperCase())
    .join('');
}
