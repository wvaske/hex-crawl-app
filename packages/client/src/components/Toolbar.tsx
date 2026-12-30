import React, { useState } from 'react';
import {
  CONTENT_TYPE_GLYPHS,
  EDGE_DIFFICULTIES,
  EDGE_DIFFICULTY_LABELS,
  HEX_SCALE_PRESETS,
  TERRAINS,
  TERRAIN_IDS,
  clampHexSize,
  contentCells,
  hexKey,
  hexSizeFromScaleBar,
  hexWidthAcrossFlats,
  hexesInPixelRect,
  isFullContent,
  type Content,
  type EdgeDifficulty,
  type FogState,
  type HexCoord,
  type Gate,
  type TrailNote,
} from '@hexcrawl/shared';
import { activeMap, useSession } from '../stores/session.js';
import { useUi, type Tool } from '../stores/ui.js';
import { send } from '../ws.js';
import { Button, Input, Select, cx, Lbl } from '../ui/kit.js';
import { STICKER_CATEGORIES, stickerUrl } from '../stickers.js';

const TOOLS: { tool: Tool; icon: string; name: string; hint: string }[] = [
  { tool: 'select', icon: '➤', name: 'Select (V)', hint: 'Click hexes, drag tokens, pan' },
  { tool: 'paint', icon: '🖌️', name: 'Terrain (B)', hint: 'Paint terrain (drag)' },
  { tool: 'fog', icon: '🌫️', name: 'Fog (F)', hint: 'Reveal / hide hexes' },
  { tool: 'marker', icon: '📍', name: 'Marker (M)', hint: 'Place effect markers' },
  { tool: 'content', icon: '📖', name: 'Content (C)', hint: 'Add hex content' },
  { tool: 'trail', icon: '👣', name: 'Trail (T)', hint: 'Draw a footstep trail cell by cell' },
  { tool: 'region', icon: '🗺️', name: 'Region (G)', hint: 'Paint area footprints' },
  {
    tool: 'edge',
    icon: '⛰️',
    name: 'Edges (E)',
    hint: 'Mark hex edges as difficult, very difficult or impassable to cross',
  },
  { tool: 'measure', icon: '📏', name: 'Measure (R)', hint: 'Measure distances' },
  {
    tool: 'calibrate',
    icon: '📐',
    name: 'Scale (K)',
    hint: "Fit the hex size to a map image's scale bar",
  },
];

export function Toolbar() {
  const ui = useUi();

  return (
    <div className="absolute left-3 top-3 z-30 flex flex-col gap-2 max-h-[calc(100%-1.5rem)]">
      <div className="bg-ink-900/95 border border-ink-700 rounded-lg p-1.5 flex flex-col gap-1 shadow-xl backdrop-blur">
        {TOOLS.map((t) => (
          <button
            key={t.tool}
            onClick={() => ui.setTool(t.tool)}
            title={`${t.name} — ${t.hint}`}
            className={cx(
              'px-2.5 py-1.5 rounded-md text-left text-xs font-medium transition-colors cursor-pointer whitespace-nowrap',
              ui.tool === t.tool
                ? 'bg-brass-500/25 ring-1 ring-brass-500 text-brass-300'
                : 'hover:bg-ink-700 text-ink-300',
            )}
          >
            {t.name}
          </button>
        ))}
      </div>

      {(ui.tool === 'paint' || ui.tool === 'fog') && (
        <div className="bg-ink-900/95 border border-ink-700 rounded-lg p-2 shadow-xl backdrop-blur w-44 overflow-y-auto">
          {ui.tool === 'paint' && (
            <>
              <p className="text-[0.625rem] uppercase tracking-wider text-ink-400 font-semibold mb-1.5">
                Terrain
              </p>
              <div className="grid grid-cols-4 gap-1 mb-2">
                {TERRAIN_IDS.map((id) => (
                  <button
                    key={id}
                    onClick={() => ui.set('paintTerrain', id)}
                    title={TERRAINS[id].label}
                    className={cx(
                      'h-8 rounded cursor-pointer border transition-transform hover:scale-105',
                      ui.paintTerrain === id ? 'border-white ring-1 ring-white' : 'border-ink-600',
                    )}
                    style={{ background: TERRAINS[id].color }}
                  />
                ))}
                <button
                  onClick={() => ui.set('paintTerrain', null)}
                  title="Eraser"
                  className={cx(
                    'h-8 rounded cursor-pointer border flex items-center justify-center text-xs bg-ink-800',
                    ui.paintTerrain === null ? 'border-white ring-1 ring-white' : 'border-ink-600',
                  )}
                >
                  ⌫<Lbl>Erase</Lbl>
                </button>
              </div>
              {ui.paintTerrain && (
                <p className="text-xs text-ink-300 mb-2">{TERRAINS[ui.paintTerrain].label}</p>
              )}
            </>
          )}
          {ui.tool === 'fog' && (
            <>
              <p className="text-[0.625rem] uppercase tracking-wider text-ink-400 font-semibold mb-1.5">
                Set hexes to
              </p>
              <div className="flex flex-col gap-1 mb-2">
                {(
                  [
                    [
                      'visible',
                      '☀️ Visible',
                      'Players see everything here (light tint; creatures shown)',
                    ],
                    [
                      'explored',
                      '🌘 Explored',
                      'Where the party has been — renders brightest, no creatures shown',
                    ],
                    ['hidden', '⬛ Hidden', 'Players see nothing'],
                  ] as [FogState, string, string][]
                ).map(([state, label, hint]) => (
                  <button
                    key={state}
                    onClick={() => ui.set('fogTarget', state)}
                    title={hint}
                    className={cx(
                      'text-left text-xs px-2 py-1.5 rounded cursor-pointer border',
                      ui.fogTarget === state
                        ? 'border-brass-500 bg-brass-500/15 text-brass-300'
                        : 'border-ink-700 hover:bg-ink-700 text-ink-200',
                    )}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <ApplyFogToAll />
            </>
          )}
          <p className="text-[0.625rem] uppercase tracking-wider text-ink-400 font-semibold mb-1">
            Brush size
          </p>
          <div className="flex gap-1">
            {([0, 1, 2] as const).map((r) => (
              <button
                key={r}
                onClick={() => ui.set('brushRadius', r)}
                className={cx(
                  'flex-1 py-1 rounded text-xs cursor-pointer border',
                  ui.brushRadius === r
                    ? 'border-brass-500 bg-brass-500/15 text-brass-300'
                    : 'border-ink-700 hover:bg-ink-700 text-ink-200',
                )}
              >
                {r === 0 ? '1' : r === 1 ? '7' : '19'}
              </button>
            ))}
          </div>
        </div>
      )}

      {ui.tool === 'marker' && <StickerPicker />}

      {ui.tool === 'trail' && <TrailOptions />}

      {ui.tool === 'region' && <RegionOptions />}

      {ui.tool === 'edge' && <EdgeOptions />}

      {ui.tool === 'measure' && (
        <div className="bg-ink-900/95 border border-ink-700 rounded-lg p-2 shadow-xl backdrop-blur w-44 text-xs text-ink-300">
          Click a hex to set the start point, then hover. Click again to clear.
        </div>
      )}

      {ui.tool === 'calibrate' && <CalibrateOptions />}
    </div>
  );
}

const EDGE_CHOICES: [EdgeDifficulty | null, string, string][] = [
  ['difficult', '▲ Difficult', 'Crossing costs one extra hex of effort'],
  ['very_difficult', '▲▲ Very difficult', 'Crossing costs two extra hexes of effort'],
  ['impassable', '⛔ Impassable', 'Cannot be walked; the DM can still teleport across'],
  [null, '⌫ Clear', 'Remove the mark from the crossing'],
];

/**
 * Edge tool (terrain difficulty): what a click marks a crossing as, and
 * whether it marks the reverse crossing too. The crossing itself is chosen
 * on the canvas — the edge of the hovered hex nearest the pointer, meaning
 * "leaving this hex that way".
 */
function EdgeOptions() {
  const difficulty = useUi((s) => s.edgeDifficulty);
  const bothWays = useUi((s) => s.edgeBothWays);
  return (
    <div className="bg-ink-900/95 border border-ink-700 rounded-lg p-2 shadow-xl backdrop-blur w-52 space-y-2">
      <div>
        <p className="text-[0.625rem] uppercase tracking-wider text-ink-400 font-semibold mb-1">
          Mark the crossing as
        </p>
        <div className="flex flex-col gap-1">
          {EDGE_CHOICES.map(([value, label, hint]) => (
            <button
              key={value ?? 'clear'}
              onClick={() => useUi.getState().set('edgeDifficulty', value)}
              title={hint}
              className={cx(
                'text-left text-xs px-2 py-1.5 rounded cursor-pointer border',
                difficulty === value
                  ? 'border-brass-500 bg-brass-500/15 text-brass-300'
                  : 'border-ink-700 hover:bg-ink-700 text-ink-200',
              )}
            >
              {label}
            </button>
          ))}
        </div>
      </div>
      <div>
        <p className="text-[0.625rem] uppercase tracking-wider text-ink-400 font-semibold mb-1">
          Direction
        </p>
        <div className="flex gap-1">
          {(
            [
              [false, 'One way', 'Only leaving the hex you click, across the edge you click near'],
              [true, 'Both ways', 'The crossing in both directions — a wall, not a slope'],
            ] as [boolean, string, string][]
          ).map(([value, label, hint]) => (
            <button
              key={label}
              onClick={() => useUi.getState().set('edgeBothWays', value)}
              title={hint}
              className={cx(
                'flex-1 py-1 rounded text-xs cursor-pointer border',
                bothWays === value
                  ? 'border-brass-500 bg-brass-500/15 text-brass-300'
                  : 'border-ink-700 hover:bg-ink-700 text-ink-200',
              )}
            >
              {label}
            </button>
          ))}
        </div>
      </div>
      <p className="text-[0.6875rem] text-ink-400">
        Click inside a hex near one of its edges: the mark is for leaving that hex across that
        edge. Going the other way stays normal unless marked too. To mark a whole region's border
        at once, use the Region tool (G).
      </p>
    </div>
  );
}

/**
 * Region tool: mark every crossing of the footprint's border at once (the
 * canyon whose walls are hard to climb), then fix the exceptions — the one
 * gentle slope out — with the Edge tool.
 */
function BorderDifficulty({ contentId }: { contentId: string }) {
  const [side, setSide] = useState<'leaving' | 'entering' | 'both'>('leaving');
  const [difficulty, setDifficulty] = useState<EdgeDifficulty | null>('difficult');
  return (
    <div>
      <p className="text-[0.625rem] uppercase tracking-wider text-ink-400 font-semibold mb-1">
        Border difficulty
      </p>
      <div className="flex gap-1 mb-1">
        <select
          className="flex-1 min-w-0 bg-ink-950 border border-ink-600 rounded px-1 py-1 text-xs text-ink-100 cursor-pointer"
          value={side}
          onChange={(e) => setSide(e.target.value as 'leaving' | 'entering' | 'both')}
          title="Which crossings of the border to mark"
        >
          <option value="leaving">Leaving</option>
          <option value="entering">Entering</option>
          <option value="both">Both ways</option>
        </select>
        <select
          className="flex-1 min-w-0 bg-ink-950 border border-ink-600 rounded px-1 py-1 text-xs text-ink-100 cursor-pointer"
          value={difficulty ?? ''}
          onChange={(e) => setDifficulty((e.target.value || null) as EdgeDifficulty | null)}
          title="What to mark them as"
        >
          {EDGE_DIFFICULTIES.map((d) => (
            <option key={d} value={d}>
              {EDGE_DIFFICULTY_LABELS[d]}
            </option>
          ))}
          <option value="">Clear</option>
        </select>
      </div>
      <button
        className="w-full px-2 py-1 rounded text-xs cursor-pointer border border-ink-600 text-ink-200 hover:bg-ink-700"
        title="Mark every crossing of this region's border; undo reverts the whole apply"
        onClick={() => send({ kind: 'content.applyEdges', contentId, side, difficulty })}
      >
        {difficulty === null ? 'Clear border marks' : 'Apply to border'}
      </button>
      <p className="text-[0.6875rem] text-ink-400 mt-1">
        Leaving = climbing out is hard, coming in is not. Fix single crossings afterwards with the
        Edges tool (E).
      </p>
    </div>
  );
}

/**
 * Scale calibration: size the hex grid from a map image's own scale bar.
 * The DM clicks both ends of the bar on the canvas, types the distance the
 * bar is labelled with, and the panel solves for the hex size that puts the
 * map's miles-per-hex across each hex's flats. Nothing is sent until Apply.
 */
function CalibrateOptions() {
  const line = useUi((s) => s.calibrateLine);
  const setUi = useUi((s) => s.set);
  const state = useSession((s) => s.state);
  const pushToast = useSession((s) => s.pushToast);
  const map = activeMap(state);
  const [barMiles, setBarMiles] = useState('');
  // null = keep the map's current miles per hex.
  const [milesOverride, setMilesOverride] = useState<number | null>(null);
  const [customMiles, setCustomMiles] = useState(false);
  if (!map || !state?.mapState) return null;

  const milesPerHex = milesOverride ?? map.milesPerHex;
  const barPx = line?.b ? Math.hypot(line.b.x - line.a.x, line.b.y - line.a.y) : null;
  const barMilesNum = Number(barMiles);
  const raw = barPx !== null ? hexSizeFromScaleBar(barPx, barMilesNum, milesPerHex) : null;
  const size = raw !== null ? Math.round(clampHexSize(raw) * 100) / 100 : null;
  const clamped = raw !== null && size !== null && Math.abs(size - raw) > 0.5;
  const hexesAlongBar = barMilesNum > 0 && milesPerHex > 0 ? barMilesNum / milesPerHex : null;
  const ms = state.mapState;
  const hasGridData =
    ms.hexes.length + ms.fog.length + ms.contents.length + ms.tokens.length + ms.markers.length > 0;
  const isPreset = HEX_SCALE_PRESETS.some((p) => p.miles === milesPerHex);
  const showCustom = customMiles || !isPreset;

  const apply = () => {
    if (size === null) return;
    const patch: Record<string, unknown> = { hexSize: size };
    if (milesOverride !== null && milesOverride !== map.milesPerHex)
      patch.milesPerHex = milesOverride;
    send({ kind: 'map.update', mapId: map.id, patch });
    pushToast({
      kind: 'info',
      title: 'Grid fitted to the map',
      text: `Hex size ${size} px — ${milesPerHex} mi across each hex.`,
    });
    setUi('calibrateLine', null);
  };

  return (
    <div className="bg-ink-900/95 border border-ink-700 rounded-lg p-2 shadow-xl backdrop-blur w-56 text-xs text-ink-300 space-y-2 overflow-y-auto">
      <p className="text-[0.625rem] uppercase tracking-wider text-ink-400 font-semibold">
        Fit grid to scale bar
      </p>
      <ol className="list-decimal list-inside space-y-0.5 text-ink-300">
        <li className={cx(line && 'text-ink-500')}>Click one end of the map's scale bar.</li>
        <li className={cx((!line || line.b) && 'text-ink-500')}>Click the other end.</li>
        <li>Enter the distance the bar shows.</li>
      </ol>
      <div className="flex items-center justify-between">
        <span className="text-ink-400">Line</span>
        <span className="text-ink-100 font-medium">
          {barPx !== null ? `${Math.round(barPx)} px` : line ? 'drawing…' : '—'}
        </span>
      </div>
      <label className="block">
        <span className="block text-[0.625rem] text-ink-400">Bar distance (miles)</span>
        <Input
          type="number"
          min={0}
          step="any"
          value={barMiles}
          placeholder="e.g. 50"
          onChange={(e) => setBarMiles(e.target.value)}
        />
      </label>
      <label className="block">
        <span className="block text-[0.625rem] text-ink-400">Miles per hex</span>
        <Select
          value={showCustom ? 'custom' : String(milesPerHex)}
          onChange={(e) => {
            if (e.target.value === 'custom') {
              setCustomMiles(true);
            } else {
              setCustomMiles(false);
              setMilesOverride(Number(e.target.value));
            }
          }}
        >
          {HEX_SCALE_PRESETS.map((p) => (
            <option key={p.miles} value={p.miles} title={p.hint}>
              {p.label}
            </option>
          ))}
          <option value="custom">Custom…</option>
        </Select>
        {showCustom && (
          <Input
            type="number"
            min={0}
            step="any"
            className="mt-1"
            key={`cm-${milesPerHex}`}
            defaultValue={milesPerHex}
            onBlur={(e) => {
              const n = Number(e.target.value);
              if (Number.isFinite(n) && n > 0) setMilesOverride(n);
            }}
          />
        )}
      </label>
      {size !== null && (
        <div className="rounded-md border border-ink-700 bg-ink-850 px-2 py-1.5 space-y-0.5">
          <div className="flex items-center justify-between">
            <span className="text-ink-400">Hex size</span>
            <span className="text-brass-300 font-medium">{size} px</span>
          </div>
          <div className="flex items-center justify-between">
            <span className="text-ink-400">Across flats</span>
            <span className="text-ink-100">{Math.round(hexWidthAcrossFlats(size))} px</span>
          </div>
          {hexesAlongBar !== null && (
            <div className="flex items-center justify-between">
              <span className="text-ink-400">Hexes along bar</span>
              <span className="text-ink-100">{Math.round(hexesAlongBar * 10) / 10}</span>
            </div>
          )}
          {clamped && (
            <p className="text-ember-500">
              Out of range (4–512 px), so it was clamped. Change the image layer's scale first.
            </p>
          )}
        </div>
      )}
      {hasGridData && (
        <p className="text-ember-500/90">
          This map already has painted hexes, fog, tokens or content. They keep their hex
          coordinates, so they'll shift against the image — calibrate before you paint.
        </p>
      )}
      <div className="flex gap-1.5">
        <Button
          size="sm"
          variant="primary"
          className="flex-1"
          disabled={size === null}
          onClick={apply}
        >
          Apply
        </Button>
        <Button
          size="sm"
          variant="ghost"
          disabled={!line}
          onClick={() => setUi('calibrateLine', null)}
        >
          Redraw
        </Button>
      </div>
    </div>
  );
}

/**
 * Brush size (1/7/19 hexes) and add/erase polarity for region painting
 * (issue #108). Shared by the Region tool's panel and the content dialog's
 * floating paint bar so the two modes feel like one brush — `brushRadius` is
 * literally the terrain painter's, so a size chosen there carries over.
 */
export function RegionBrushControls({ compact = false }: { compact?: boolean }) {
  const brushRadius = useUi((s) => s.brushRadius);
  const regionErase = useUi((s) => s.regionErase);
  const set = useUi((s) => s.set);

  return (
    <div
      className={cx(
        'gap-1',
        // In the toolbar panel the two rows stack (it's only 13rem wide); in
        // the dialog's floating bar they sit inline with the other controls.
        compact ? 'flex items-center' : 'flex flex-col w-full',
      )}
    >
      <div className="flex items-center gap-1">
        {([0, 1, 2] as const).map((r) => (
          <button
            key={r}
            onClick={() => set('brushRadius', r)}
            title={`Brush: ${r === 0 ? '1 hex' : r === 1 ? '7 hexes' : '19 hexes'}`}
            className={cx(
              'py-1 rounded text-xs cursor-pointer border',
              compact ? 'px-2' : 'flex-1',
              brushRadius === r
                ? 'border-brass-500 bg-brass-500/15 text-brass-300'
                : 'border-ink-700 hover:bg-ink-700 text-ink-200',
            )}
          >
            {r === 0 ? '1' : r === 1 ? '7' : '19'}
          </button>
        ))}
      </div>
      <div className={cx('flex items-center gap-1', compact && 'ml-1')}>
        {([false, true] as const).map((erase) => (
          <button
            key={String(erase)}
            onClick={() => set('regionErase', erase)}
            title={
              erase
                ? 'Erase: drag to take hexes out of the footprint'
                : 'Add: drag to bring hexes into the footprint'
            }
            className={cx(
              'px-2 py-1 rounded text-xs cursor-pointer border',
              !compact && 'flex-1',
              regionErase === erase
                ? erase
                  ? 'border-ember-500 bg-ember-500/15 text-ember-500'
                  : 'border-brass-500 bg-brass-500/15 text-brass-300'
                : 'border-ink-700 hover:bg-ink-700 text-ink-200',
            )}
          >
            {erase ? '⌫ Remove' : '+ Add'}
          </button>
        ))}
      </div>
    </div>
  );
}

/**
 * Region tool panel (issue #108): pick an existing content item and paint its
 * multi-hex footprint straight onto the map — no dialog round trip. Regions
 * (and anything that already has an area) sort to the top of the target list,
 * because those are what a DM paints; every item is still reachable, since any
 * content type can carry an area.
 */
function RegionOptions() {
  const targetId = useUi((s) => s.regionTargetId);
  const state = useSession((s) => s.state);
  const map = activeMap(state);
  const contents = (state?.mapState?.contents ?? []).filter(isFullContent) as Content[];

  const options = [...contents].sort((a, b) => {
    const rank = (c: Content) => (c.type === 'region' ? 0 : c.area.length > 0 ? 1 : 2);
    return rank(a) - rank(b) || a.title.localeCompare(b.title);
  });
  const target = options.find((c) => c.id === targetId) ?? null;
  const targetCells = target ? contentCells(target).length : 0;

  if (!map) return null;

  return (
    <div className="bg-ink-900/95 border border-ink-700 rounded-lg p-2 shadow-xl backdrop-blur w-52 overflow-y-auto space-y-2">
      <p className="text-[0.625rem] uppercase tracking-wider text-ink-400 font-semibold">
        Paint the area of
      </p>
      {options.length === 0 ? (
        <p className="text-[0.6875rem] text-ink-400">
          No content on this map yet. Create a region with the Content tool (C), then come back here
          to paint its footprint.
        </p>
      ) : (
        <select
          className="w-full bg-ink-950 border border-ink-600 rounded px-1 py-1 text-xs text-ink-100 cursor-pointer"
          value={targetId ?? ''}
          onChange={(e) => useUi.getState().set('regionTargetId', e.target.value || null)}
          title="Which content item this brush paints into"
        >
          <option value="">Choose a region…</option>
          {options.map((c) => (
            <option key={c.id} value={c.id}>
              {c.glyph || CONTENT_TYPE_GLYPHS[c.type]} {c.title} ({contentCells(c).length} hex
              {contentCells(c).length === 1 ? '' : 'es'})
            </option>
          ))}
        </select>
      )}
      {target ? (
        <p className="text-[0.6875rem] text-ink-300">
          <span className="text-brass-300 font-medium">{targetCells}</span> hex
          {targetCells === 1 ? '' : 'es'} — drag on the map to paint. The anchor hex always belongs
          to the region.
        </p>
      ) : (
        options.length > 0 && (
          <p className="text-[0.6875rem] text-ink-400">Pick a target before painting.</p>
        )
      )}
      <div>
        <p className="text-[0.625rem] uppercase tracking-wider text-ink-400 font-semibold mb-1">
          Brush
        </p>
        <RegionBrushControls />
      </div>
      {target && <BorderDifficulty contentId={target.id} />}
      <button
        className="w-full px-2 py-1 rounded text-xs cursor-pointer border border-ink-600 text-ink-200 hover:bg-ink-700"
        title="Auto-detect footprints, fill terrain, rename (issue #113)"
        onClick={() => useUi.getState().set('regionManagerOpen', true)}
      >
        ⚙ Manage regions…
      </button>
    </div>
  );
}

/**
 * Marker sticker picker (issue #67): category tabs + a name search over the
 * vendored SVG library, with the legacy emoji set kept as its own category so
 * older markers stay reachable. Picking a sticker stores its id in
 * `ui.markerIcon`; picking an emoji clears the id and stores the glyph — the
 * canvas prefers `icon` when it is set.
 */
function StickerPicker() {
  const ui = useUi();
  const [category, setCategory] = useState(STICKER_CATEGORIES[0]!.id);
  const [query, setQuery] = useState('');

  const q = query.trim().toLowerCase();
  // A search spans every category; otherwise show just the selected tab.
  const groups = q
    ? STICKER_CATEGORIES.map((c) => ({
        ...c,
        stickers: c.stickers.filter((s) => s.name.toLowerCase().includes(q)),
        glyphs: (c.glyphs ?? []).filter((g) => g.name.toLowerCase().includes(q)),
      })).filter((c) => c.stickers.length > 0 || (c.glyphs ?? []).length > 0)
    : STICKER_CATEGORIES.filter((c) => c.id === category);

  return (
    <div className="bg-ink-900/95 border border-ink-700 rounded-lg p-2 shadow-xl backdrop-blur w-60 overflow-y-auto">
      <div className="flex flex-wrap gap-0.5 mb-1.5">
        {STICKER_CATEGORIES.map((c) => (
          <button
            key={c.id}
            onClick={() => {
              setCategory(c.id);
              setQuery('');
            }}
            className={cx(
              'px-1.5 py-0.5 rounded text-[0.625rem] cursor-pointer border',
              !q && category === c.id
                ? 'border-brass-500 bg-brass-500/15 text-brass-300'
                : 'border-ink-700 hover:bg-ink-700 text-ink-300',
            )}
          >
            {c.label}
          </button>
        ))}
      </div>
      <input
        className="w-full bg-ink-950 border border-ink-600 rounded px-2 py-1 text-xs text-ink-100 mb-1.5"
        placeholder="Search stickers…"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
      />
      {groups.length === 0 && (
        <p className="text-[0.6875rem] text-ink-400 mb-2">No sticker matches.</p>
      )}
      {groups.map((group) => (
        <div key={group.id} className="mb-2">
          {q && (
            <p className="text-[0.625rem] uppercase tracking-wider text-ink-400 font-semibold mb-1">
              {group.label}
            </p>
          )}
          <div className="grid grid-cols-6 gap-0.5">
            {group.stickers.map((s) => (
              <button
                key={s.id}
                onClick={() => ui.set('markerIcon', s.id)}
                title={s.name}
                className={cx(
                  'h-8 rounded flex items-center justify-center cursor-pointer p-1',
                  ui.markerIcon === s.id
                    ? 'bg-brass-500/25 ring-1 ring-brass-500'
                    : 'hover:bg-ink-700',
                )}
              >
                <img
                  src={stickerUrl(s.id)}
                  alt={s.name}
                  className="w-full h-full object-contain"
                  draggable={false}
                />
              </button>
            ))}
            {(group.glyphs ?? []).map((g) => (
              <button
                key={g.glyph}
                onClick={() => {
                  ui.set('markerIcon', '');
                  ui.set('markerGlyph', g.glyph);
                }}
                title={g.name}
                className={cx(
                  'h-8 rounded flex items-center justify-center cursor-pointer text-sm',
                  !ui.markerIcon && ui.markerGlyph === g.glyph
                    ? 'bg-brass-500/25 ring-1 ring-brass-500'
                    : 'hover:bg-ink-700',
                )}
              >
                {g.glyph}
              </button>
            ))}
          </div>
        </div>
      ))}
      <label className="block text-[0.625rem] uppercase tracking-wider text-ink-400 font-semibold mb-1">
        Size — {ui.markerScale.toFixed(1)}×
      </label>
      <input
        type="range"
        min={0.5}
        max={3}
        step={0.1}
        value={ui.markerScale}
        onChange={(e) => ui.set('markerScale', Number(e.target.value))}
        className="w-full cursor-pointer accent-brass-500 mb-1"
      />
      <label className="flex items-center gap-2 text-xs text-ink-200 cursor-pointer mt-1">
        <input
          type="checkbox"
          checked={ui.markerDmOnly}
          onChange={(e) => ui.set('markerDmOnly', e.target.checked)}
        />
        DM-only marker
      </label>
    </div>
  );
}

/**
 * Trail tool options: click cells in order to draw the path, then save.
 * A saved trail "pushes": each walked cell tells its finder the way onward
 * and back, never the whole route.
 */
const TRAIL_SKILLS = ['survival', 'nature', 'perception', 'investigation'] as const;

/** A trail note as the tool edits it (#197): its gate flattened into three fields. */
interface NoteDraft {
  id?: string;
  text: string;
  /** 'manual' and skills outside the tool's list only come from a stored gate. */
  skill: string;
  dc: string;
  mode: 'passive' | 'active';
  /**
   * The gate as stored, kept until the DM changes who can tell. The three
   * fields above cannot say everything a gate can (a manual gate, a reach
   * beyond the hex), and saving an unrelated edit must not rewrite it.
   */
  gate?: Gate;
}

const FIRST_ROUTE_NOTE = 'An unmarked travel route crosses your path.';

function noteDraft(n: TrailNote): NoteDraft {
  if (n.gate.kind !== 'skill') {
    return { id: n.id, text: n.text, skill: n.gate.kind, dc: '12', mode: 'passive', gate: n.gate };
  }
  return { id: n.id, text: n.text, skill: n.gate.skill, dc: String(n.gate.dc), mode: n.gate.mode, gate: n.gate };
}

function TrailOptions() {
  const draft = useUi((s) => s.trailDraft);
  const editingTrailId = useUi((s) => s.editingTrailId);
  const state = useSession((s) => s.state);
  const map = activeMap(state);
  const trails = state?.mapState?.trails ?? [];
  const [name, setName] = useState('');
  const [skill, setSkill] = useState<'auto' | (typeof TRAIL_SKILLS)[number]>('auto');
  const [dc, setDc] = useState('12');
  const [kind, setKind] = useState<'tracks' | 'road'>('tracks');
  const [secret, setSecret] = useState(false);
  const [notes, setNotes] = useState<NoteDraft[]>([]);

  if (!map) return null;
  // A public road is terrain: no gate, nothing to read. Tracks and secret
  // roads are found, and can say more to a sharper eye.
  const found = kind === 'tracks' || secret;
  const editing = editingTrailId ? trails.find((t) => t.id === editingTrailId) : undefined;

  const reset = () => {
    useUi.getState().set('trailDraft', []);
    useUi.getState().set('editingTrailId', null);
    setName('');
    setSkill('auto');
    setDc('12');
    setKind('tracks');
    setSecret(false);
    setNotes([]);
  };

  const startEdit = (trailId: string) => {
    const t = trails.find((x) => x.id === trailId);
    if (!t) return;
    useUi.getState().set('editingTrailId', t.id);
    useUi.getState().set('trailDraft', [...t.cells]);
    setName(t.name);
    setKind(t.kind);
    setSecret(t.kind === 'road' && t.secret);
    setNotes(t.notes.map(noteDraft));
    if (t.gate.kind === 'skill') {
      setSkill(
        (TRAIL_SKILLS as readonly string[]).includes(t.gate.skill)
          ? (t.gate.skill as (typeof TRAIL_SKILLS)[number])
          : 'survival',
      );
      setDc(String(t.gate.dc));
    } else {
      setSkill('auto');
    }
  };

  const save = () => {
    if (draft.length < 2 || !name.trim()) return;
    const clampDc = (v: string) => Math.min(40, Math.max(1, Math.round(Number(v) || 12)));
    const dcNum = clampDc(dc);
    send({
      kind: 'trail.upsert',
      trail: {
        id: editingTrailId,
        mapId: map.id,
        name: name.trim(),
        glyph: editing?.glyph ?? (kind === 'road' && !secret ? '🛣️' : '👣'),
        dmNotes: editing?.dmNotes ?? '',
        gate:
          skill === 'auto' || !found
            ? { kind: 'auto' }
            : { kind: 'skill', skill, dc: dcNum, maxDistance: 0, mode: 'passive' },
        cells: draft,
        kind,
        secret: kind === 'road' && secret,
        notes: found
          ? notes
              .filter((n) => n.text.trim())
              .map((n) => ({
                id: n.id,
                text: n.text.trim(),
                // Untouched: exactly the gate it had.
                gate:
                  n.gate ??
                  (n.skill === 'auto'
                    ? { kind: 'auto' as const }
                    : n.skill === 'manual'
                      ? { kind: 'manual' as const }
                      : { kind: 'skill' as const, skill: n.skill, dc: clampDc(n.dc), maxDistance: 0, mode: n.mode }),
              }))
          : [],
      },
    });
    reset();
  };

  return (
    <div className="bg-ink-900/95 border border-ink-700 rounded-lg p-2 shadow-xl backdrop-blur w-52 overflow-y-auto space-y-2">
      <p className="text-[0.625rem] uppercase tracking-wider text-ink-400 font-semibold">
        {editing ? `Editing: ${editing.name}` : 'New trail'} — {draft.length} cell
        {draft.length === 1 ? '' : 's'}
      </p>
      <div className="flex gap-1">
        {(['tracks', 'road'] as const).map((k) => (
          <button
            key={k}
            onClick={() => setKind(k)}
            className={cx(
              'flex-1 py-0.5 rounded text-[0.6875rem] cursor-pointer border capitalize',
              kind === k
                ? 'border-brass-500 bg-brass-500/15 text-brass-300'
                : 'border-ink-700 hover:bg-ink-700 text-ink-300',
            )}
          >
            {k === 'tracks' ? '👣 Tracks' : '🛣️ Road'}
          </button>
        ))}
      </div>
      <p className="text-[0.6875rem] text-ink-400">
        {kind === 'road' && secret
          ? 'A secret road: only groups that know the secret roads travel it. Players never see it as a road. A character who crosses it finds that stretch, like tracks.'
          : kind === 'road'
            ? 'Click hexes in order along the road. Travellers prefer roads, and players see the stretch on ground they know.'
            : 'Click hexes in order; click the last cell again to step back. Walkers learn only the direction onward and back.'}
      </p>
      {kind === 'road' && (
        <label className="flex items-center gap-1.5 text-[0.6875rem] text-ink-200 cursor-pointer">
          <input
            type="checkbox"
            checked={secret}
            onChange={(e) => {
              setSecret(e.target.checked);
              // Start a secret road with the plainest thing a finder learns.
              if (e.target.checked && notes.length === 0) {
                setNotes([{ text: FIRST_ROUTE_NOTE, skill: 'auto', dc: '12', mode: 'passive' }]);
              }
            }}
          />
          Secret road
        </label>
      )}
      <input
        className="w-full bg-ink-950 border border-ink-600 rounded px-2 py-1 text-xs text-ink-100"
        placeholder="Trail name…"
        value={name}
        maxLength={120}
        onChange={(e) => setName(e.target.value)}
      />
      {found && (
      <div className="flex items-center gap-1.5 text-[0.6875rem] text-ink-300">
        <select
          className="flex-1 bg-ink-950 border border-ink-600 rounded px-1 py-0.5 cursor-pointer capitalize"
          value={skill}
          onChange={(e) => setSkill(e.target.value as typeof skill)}
          title="How each cell is noticed: obvious (walking on it), or a passive skill DC"
        >
          <option value="auto">Obvious (auto)</option>
          {TRAIL_SKILLS.map((s) => (
            <option key={s} value={s}>
              {s} check
            </option>
          ))}
        </select>
        {skill !== 'auto' && (
          <input
            type="number"
            min={1}
            max={40}
            className="w-12 bg-ink-950 border border-ink-600 rounded px-1 py-0.5"
            value={dc}
            onChange={(e) => setDc(e.target.value)}
            title={`Passive ${skill} DC to notice each cell (searchable via Search this hex too)`}
          />
        )}
      </div>
      )}
      {found && (
        <div className="space-y-1.5 border-t border-ink-700 pt-1.5">
          <p
            className="text-[0.625rem] uppercase tracking-wider text-ink-400 font-semibold"
            title="What a character who has found a stretch can tell about it. Each note has its own check, so a sharper eye reads more. Passive notes are read on the spot; search notes need a Search this hex roll."
          >
            Notes for the finder
          </p>
          {notes.map((n, i) => {
            // Editing the text keeps the stored gate; changing who can tell
            // replaces it with what the fields now say.
            const patch = (p: Partial<NoteDraft>) =>
              setNotes(
                notes.map((x, k) =>
                  k === i ? { ...x, ...p, gate: 'text' in p ? x.gate : undefined } : x,
                ),
              );
            const listed = (TRAIL_SKILLS as readonly string[]).includes(n.skill);
            return (
              <div key={i} className="space-y-1 rounded border border-ink-700 p-1">
                <textarea
                  className="w-full bg-ink-950 border border-ink-600 rounded px-1.5 py-1 text-xs text-ink-100"
                  rows={2}
                  maxLength={500}
                  placeholder="What they can tell…"
                  value={n.text}
                  onChange={(e) => patch({ text: e.target.value })}
                />
                <div className="flex items-center gap-1 text-[0.6875rem] text-ink-300">
                  <select
                    className="flex-1 min-w-0 bg-ink-950 border border-ink-600 rounded px-1 py-0.5 cursor-pointer capitalize"
                    value={n.skill}
                    onChange={(e) => patch({ skill: e.target.value })}
                    title="Who can tell: anyone who finds the stretch, a skill check, or nobody until the DM says so"
                  >
                    <option value="auto">Anyone</option>
                    {TRAIL_SKILLS.map((s) => (
                      <option key={s} value={s}>
                        {s}
                      </option>
                    ))}
                    {!listed && n.skill !== 'auto' && n.skill !== 'manual' && (
                      <option value={n.skill}>{n.skill}</option>
                    )}
                    <option value="manual">Nobody (DM only)</option>
                  </select>
                  {n.skill !== 'auto' && n.skill !== 'manual' && (
                    <>
                      <input
                        type="number"
                        min={1}
                        max={40}
                        className="w-10 bg-ink-950 border border-ink-600 rounded px-1 py-0.5"
                        value={n.dc}
                        onChange={(e) => patch({ dc: e.target.value })}
                        title="DC"
                      />
                      <select
                        className="bg-ink-950 border border-ink-600 rounded px-1 py-0.5 cursor-pointer"
                        value={n.mode}
                        onChange={(e) => patch({ mode: e.target.value as NoteDraft['mode'] })}
                        title="Passive: read on the spot from the passive score. Search: needs a rolled Search this hex."
                      >
                        <option value="passive">passive</option>
                        <option value="active">search</option>
                      </select>
                    </>
                  )}
                  <button
                    className="text-ink-400 hover:text-ember-500 cursor-pointer px-0.5"
                    title="Remove this note"
                    onClick={() => setNotes(notes.filter((_, k) => k !== i))}
                  >
                    ✕
                  </button>
                </div>
              </div>
            );
          })}
          {notes.length < 12 && (
            <button
              className="w-full py-0.5 rounded text-[0.6875rem] cursor-pointer text-ink-300 border border-ink-600 hover:bg-ink-700"
              onClick={() => setNotes([...notes, { text: '', skill: 'survival', dc: '12', mode: 'passive' }])}
            >
              + Add a note
            </button>
          )}
        </div>
      )}
      <div className="flex gap-1.5">
        <button
          className="flex-1 py-1 rounded text-xs cursor-pointer bg-brass-500/20 text-brass-300 border border-brass-500/50 disabled:opacity-40"
          disabled={draft.length < 2 || !name.trim()}
          onClick={save}
        >
          {editing ? 'Save changes' : 'Save trail'}
        </button>
        <button
          className="px-2 py-1 rounded text-xs cursor-pointer text-ink-300 border border-ink-600 hover:bg-ink-700"
          onClick={reset}
        >
          {editing ? 'Cancel' : 'Clear'}
        </button>
      </div>
      {trails.length > 0 && (
        <div className="border-t border-ink-700 pt-1.5 space-y-1">
          {trails.map((t) => (
            <div key={t.id} className="flex items-center gap-1.5 text-xs text-ink-200">
              <span className="truncate flex-1">
                {t.glyph} {t.name}
                <span className="text-ink-400">
                  {' '}
                  · {t.cells.length} ·{' '}
                  {t.kind === 'road' && !t.secret
                    ? 'road'
                    : `${t.secret ? 'secret · ' : ''}${t.gate.kind === 'skill' ? `${t.gate.skill} ${t.gate.dc}` : 'auto'}`}
                </span>
              </span>
              <button
                className="text-ink-400 hover:text-brass-300 cursor-pointer"
                title="Edit this trail: nodes load into the draft; adjust, then Save changes"
                onClick={() => startEdit(t.id)}
              >
                ✎<Lbl>Edit</Lbl>
              </button>
              <button
                className="text-ink-400 hover:text-ember-500 cursor-pointer"
                title="Delete trail"
                onClick={() => send({ kind: 'trail.delete', trailId: t.id })}
              >
                ✕<Lbl>Delete</Lbl>
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * Apply the selected fog state to every hex on the map: painted terrain,
 * cells that already have a fog state, and the full footprint of any map
 * images. Commands are chunked to respect the per-command cell limit.
 */
function ApplyFogToAll() {
  const fogTarget = useUi((s) => s.fogTarget);
  const [busy, setBusy] = useState(false);

  const apply = async () => {
    const session = useSession.getState();
    const state = session.state;
    const map = activeMap(state);
    if (!state?.mapState || !map || busy) return;
    setBusy(true);
    try {
      const layout = {
        orientation: map.orientation,
        size: map.hexSize,
        origin: { x: map.originX, y: map.originY },
      };
      const cells = new Map<string, HexCoord>();
      const add = (c: HexCoord) => cells.set(hexKey(c.q, c.r), { q: c.q, r: c.r });
      for (const h of state.mapState.hexes) add(h);
      for (const f of state.mapState.fog) add(f);
      for (const layer of state.mapState.imageLayers) {
        try {
          const size = await imageNaturalSize(layer.path);
          for (const c of hexesInPixelRect(
            layout,
            layer.x,
            layer.y,
            layer.x + size.width * layer.scale,
            layer.y + size.height * layer.scale,
          )) {
            add(c);
            if (cells.size > 60000) throw new Error('too-large');
          }
        } catch (err) {
          if (err instanceof Error && err.message === 'too-large') {
            session.pushToast({
              kind: 'error',
              title: 'Map too large',
              text: 'That image spans over 60,000 hexes — fog the areas you need with the brush instead.',
            });
            return;
          }
          // Image failed to load; skip its footprint.
        }
      }
      if (
        cells.size > 0 &&
        !confirm(
          `Set ${cells.size.toLocaleString()} hexes to "${fogTarget}"? This replaces the fog state of the whole map (you can Undo afterwards).`,
        )
      ) {
        return;
      }
      if (cells.size === 0) {
        session.pushToast({
          kind: 'info',
          title: 'Nothing to fog',
          text: 'Paint terrain or upload a map image first.',
        });
        return;
      }
      const all = [...cells.values()];
      session.optimisticFog(map.id, all, fogTarget);
      // One command = one undo step (the server accepts large cell batches).
      send({ kind: 'fog.set', mapId: map.id, cells: all, state: fogTarget });
      session.pushToast({
        kind: 'info',
        title: 'Fog updated',
        text: `Set ${all.length.toLocaleString()} hex${all.length === 1 ? '' : 'es'} to ${fogTarget}.`,
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <button
      onClick={() => void apply()}
      disabled={busy}
      className="w-full mb-2 px-2 py-1.5 rounded text-xs cursor-pointer border border-ink-600 bg-ink-800 hover:bg-ink-700 text-ink-100 disabled:opacity-50"
      title="Set every hex on this map (terrain, fogged cells, and map-image area) to the selected state"
    >
      {busy ? 'Applying…' : '⬢ Apply to entire map'}
    </button>
  );
}

const imageSizeCache = new Map<string, { width: number; height: number }>();

function imageNaturalSize(path: string): Promise<{ width: number; height: number }> {
  const cached = imageSizeCache.get(path);
  if (cached) return Promise.resolve(cached);
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const size = { width: img.naturalWidth, height: img.naturalHeight };
      imageSizeCache.set(path, size);
      resolve(size);
    };
    img.onerror = () => reject(new Error(`Failed to load ${path}`));
    img.src = path;
  });
}
