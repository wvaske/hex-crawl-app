import React from 'react';
import { useSession } from '../stores/session.js';
import { useUi } from '../stores/ui.js';
import { send } from '../ws.js';
import { Button, Input } from '../ui/kit.js';

const BAR =
  'absolute top-3 left-1/2 -translate-x-1/2 z-40 bg-ink-900/95 border border-brass-500/50 rounded-lg shadow-xl backdrop-blur px-3 py-2 flex items-center gap-2 flex-wrap max-w-[calc(100%-1.5rem)] text-xs text-ink-200';

/**
 * Nested maps: the bar shown while a child map is laid over its parent.
 * Dragging and Shift+wheel happen on the canvas (CanvasEngine); this holds
 * the numbers, the see-through slider and Save.
 */
export function PlacementBar() {
  const placing = useUi((s) => s.placing);
  const setUi = useUi((s) => s.set);
  const maps = useSession((s) => s.state?.maps ?? []);
  if (!placing) return null;
  const child = maps.find((m) => m.id === placing.childId);
  const parent = maps.find((m) => m.id === placing.parentId);
  const resize = (factor: number) => setUi('placeScaleBy', factor);
  return (
    <div className={BAR}>
      <span className="text-brass-300">
        Aligning <b className="font-semibold">{child?.name ?? 'map'}</b> on{' '}
        <b className="font-semibold">{parent?.name ?? 'its parent'}</b>
      </span>
      <span className="text-ink-400">Drag to move · Shift+wheel to size</span>
      <span className="flex items-center gap-1">
        <Button size="sm" variant="ghost" onClick={() => resize(1 / 1.02)} title="Smaller (2%)">
          −
        </Button>
        <Input
          className="!w-20"
          type="number"
          step="any"
          min={0.0001}
          key={placing.scale.toPrecision(6)}
          defaultValue={Number(placing.scale.toPrecision(6))}
          title="Size of the child map on this one (parent pixels per child pixel)"
          onBlur={(e) => {
            const next = Number(e.target.value);
            if (Number.isFinite(next) && next > 0 && next !== placing.scale) resize(next / placing.scale);
          }}
          onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
        />
        <Button size="sm" variant="ghost" onClick={() => resize(1.02)} title="Larger (2%)">
          +
        </Button>
      </span>
      <label className="flex items-center gap-1" title="How see-through the child map is">
        See-through
        <input
          type="range"
          min={0.1}
          max={1}
          step={0.05}
          value={placing.opacity}
          onChange={(e) => setUi('placing', { ...placing, opacity: Number(e.target.value) })}
        />
      </label>
      <Button size="sm" variant="ghost" onClick={() => setUi('placing', null)}>
        Cancel
      </Button>
      <Button
        size="sm"
        variant="primary"
        onClick={() => {
          send({
            kind: 'map.nest',
            mapId: placing.childId,
            placement: {
              parentId: placing.parentId,
              x: placing.x,
              y: placing.y,
              scale: placing.scale,
            },
          });
          setUi('placing', null);
        }}
      >
        Save placement
      </Button>
    </div>
  );
}

/** Nested maps: the bar shown while the viewed map's outline is being drawn. */
export function OutlineBar() {
  const draft = useUi((s) => s.outlineDraft);
  const setUi = useUi((s) => s.set);
  const viewed = useSession((s) => s.state?.campaign.activeMapId);
  if (!draft || draft.mapId !== viewed) return null;
  const n = draft.points.length;
  return (
    <div className={BAR}>
      <span className="text-brass-300">
        {n === 0
          ? 'Drag along the edge of the map to outline it'
          : `${n} point${n === 1 ? '' : 's'}${n < 3 ? ' (at least 3)' : ''}`}
      </span>
      <span className="text-ink-400">
        Drag to draw, click for a corner · right-drag or Space to pan · the ends join up
      </span>
      <Button
        size="sm"
        variant="ghost"
        disabled={n === 0}
        title="Take back the last stroke or corner"
        onClick={() => {
          const strokes = draft.strokes ?? [];
          const last = Math.max(1, strokes[strokes.length - 1] ?? 1);
          setUi('outlineDraft', {
            ...draft,
            points: draft.points.slice(0, -last),
            strokes: strokes.slice(0, -1),
          });
        }}
      >
        Undo
      </Button>
      <Button
        size="sm"
        variant="ghost"
        disabled={n === 0}
        onClick={() => setUi('outlineDraft', { ...draft, points: [], strokes: [] })}
      >
        Start over
      </Button>
      <Button size="sm" variant="ghost" onClick={() => setUi('outlineDraft', null)}>
        Cancel
      </Button>
      <Button
        size="sm"
        variant="primary"
        disabled={n > 0 && n < 3}
        title={n === 0 ? 'Save with no points to remove the outline' : undefined}
        onClick={() => {
          send({ kind: 'map.nest', mapId: draft.mapId, outline: draft.points });
          setUi('outlineDraft', null);
        }}
      >
        {n === 0 ? 'Remove outline' : 'Save outline'}
      </Button>
    </div>
  );
}
