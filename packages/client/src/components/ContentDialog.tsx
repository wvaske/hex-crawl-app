import React, { useState } from 'react';
import {
  CONTENT_TYPES,
  CONTENT_TYPE_GLYPHS,
  CORE_SKILLS,
  isFullContent,
  type Content,
  type ContentType,
  type Gate,
  type HexCoord,
} from '@hexcrawl/shared';
import { activeMap, useSession } from '../stores/session.js';
import { useUi, type AreaPaintTarget } from '../stores/ui.js';
import { send } from '../ws.js';
import { Button, Dialog, Field, Input, Select, TextArea, cx, Lbl } from '../ui/kit.js';
import { RegionBrushControls } from './Toolbar.js';

interface ClueDraft {
  id: string | null;
  text: string;
  gate: Gate;
  indicatesDirection: boolean;
  indicatesDistance: boolean;
  revealsLocation: boolean;
  /** Vantage hexes: perceivable only from these (issue #123). */
  observeFrom: HexCoord[];
}

/** DM editor for hex content and its gated clues. */
export function ContentDialog() {
  const hex = useUi((s) => s.contentDialogHex)!;
  const editingId = useUi((s) => s.editingContentId);
  const setUi = useUi((s) => s.set);
  const state = useSession((s) => s.state);
  const map = activeMap(state);

  // The item may live on a more detailed map nested under this one (it is
  // shown here by projection). It is still the one record: saving writes its
  // home map and hex, which the dialog must not replace with this map's.
  const existing =
    editingId && state?.mapState
      ? ([...state.mapState.contents, ...state.mapState.projected.map((p) => p.content)].find(
          (c) => c.id === editingId && isFullContent(c),
        ) as Content | undefined)
      : undefined;
  const awayMap =
    existing && map && existing.mapId !== map.id
      ? (state?.maps.find((m) => m.id === existing.mapId) ?? null)
      : null;

  const [title, setTitle] = useState(existing?.title ?? '');
  const [type, setType] = useState<ContentType>(existing?.type ?? 'landmark');
  const [glyph, setGlyph] = useState(existing?.glyph ?? '');
  const [dmNotes, setDmNotes] = useState(existing?.dmNotes ?? '');
  const [showLabel, setShowLabel] = useState(existing?.showLabel ?? false);
  const [scaleVisibility, setScaleVisibility] = useState(existing?.scaleVisibility ?? 1);
  const [wikiPage, setWikiPage] = useState(existing?.wikiPage ?? '');
  const [enabled, setEnabled] = useState(existing?.enabled ?? true);
  const [knownLocation, setKnownLocation] = useState(existing?.knownLocation ?? false);
  const [completed, setCompleted] = useState(existing?.completed ?? false);
  const [quest, setQuest] = useState(existing?.quest ?? '');
  const [area, setArea] = useState<HexCoord[]>(existing?.area ?? []);
  const [observeFrom, setObserveFrom] = useState<HexCoord[]>(existing?.observeFrom ?? []);
  const areaPaint = useUi((s) => s.areaPaint);
  const [clues, setClues] = useState<ClueDraft[]>(
    existing?.clues.map((c) => ({
      id: c.id,
      text: c.text,
      gate: c.gate,
      indicatesDirection: c.indicatesDirection,
      indicatesDistance: c.indicatesDistance,
      revealsLocation: c.revealsLocation,
      observeFrom: c.observeFrom,
    })) ?? [],
  );

  // Painting lives in the ui store (the engine writes the toggles); the draft
  // comes back here whenever the mode ends — Done, Escape, or otherwise — so
  // no route out of paint mode silently drops the work. The target says
  // which draft the cells belong to (issue #123).
  const painted = React.useRef<{ cells: HexCoord[]; target: AreaPaintTarget } | null>(null);
  React.useEffect(() => {
    if (areaPaint) {
      painted.current = { cells: areaPaint.cells, target: areaPaint.target ?? { kind: 'area' } };
    } else if (painted.current) {
      const { cells, target } = painted.current;
      painted.current = null;
      if (target.kind === 'area') setArea(cells);
      else if (target.kind === 'observe') setObserveFrom(cells);
      else setClues((prev) => prev.map((c, i) => (i === target.index ? { ...c, observeFrom: cells } : c)));
    }
  }, [areaPaint]);

  const close = () => {
    setUi('areaPaint', null);
    setUi('contentDialogHex', null);
    setUi('editingContentId', null);
  };

  // Painting hands the map over to the DM: the modal would swallow the
  // clicks, so it collapses to a floating bar until they're done. The
  // component stays mounted, so the rest of the draft survives untouched.
  // Hexes are painted on the item's own map: this map's grid is a different one.
  const paintHere = (): boolean => {
    if (!awayMap) return true;
    useSession.getState().pushToast({
      kind: 'info',
      title: 'Paint on its own map',
      text: `This item lives on the ${awayMap.name} map. Open that map to paint its hexes.`,
    });
    return false;
  };
  const startPaint = () => paintHere() && setUi('areaPaint', { cells: area, target: { kind: 'area' } });
  const startObservePaint = () =>
    paintHere() && setUi('areaPaint', { cells: observeFrom, target: { kind: 'observe' } });
  const startCluePaint = (index: number) =>
    paintHere() &&
    setUi('areaPaint', { cells: clues[index]?.observeFrom ?? [], target: { kind: 'clue', index } });

  if (!map) return null;

  if (areaPaint) {
    const target = areaPaint.target ?? { kind: 'area' };
    const what =
      target.kind === 'area'
        ? 'the area of'
        : target.kind === 'observe'
          ? 'the vantage hexes of'
          : `the vantage hexes of clue ${target.index + 1} on`;
    return (
      <div className="fixed bottom-20 md:bottom-6 left-1/2 -translate-x-1/2 z-50 flex items-center gap-3 flex-wrap justify-center max-w-[calc(100vw-1.5rem)] bg-ink-850/95 border border-brass-500/60 rounded-xl shadow-2xl px-4 py-2.5 backdrop-blur">
        <span className="text-sm text-ink-100">
          Painting {what} <span className="font-medium">{title.trim() || 'this content'}</span>
        </span>
        <span className="text-xs text-ink-400">
          {areaPaint.cells.length} {target.kind === 'area' ? 'extra ' : ''}hex
          {areaPaint.cells.length === 1 ? '' : 'es'} · drag to paint
        </span>
        <RegionBrushControls compact />
        <Button size="sm" variant="ghost" onClick={() => setUi('areaPaint', { cells: [], target })}>
          Clear
        </Button>
        <Button size="sm" variant="primary" onClick={() => setUi('areaPaint', null)}>
          Done
        </Button>
      </div>
    );
  }

  const anchor = awayMap && existing ? { q: existing.q, r: existing.r } : hex;
  const save = () => {
    if (!title.trim()) return;
    send({
      kind: 'content.upsert',
      content: {
        id: existing?.id ?? null,
        mapId: awayMap && existing ? existing.mapId : map.id,
        q: anchor.q,
        r: anchor.r,
        // The anchor is always a member; only the extra hexes travel here.
        area: area.filter((c) => !(c.q === anchor.q && c.r === anchor.r)),
        type,
        title: title.trim(),
        dmNotes,
        glyph,
        showLabel,
        scaleVisibility,
        wikiPage: wikiPage.trim(),
        enabled,
        knownLocation,
        completed,
        quest: quest.trim(),
        observeFrom,
        clues: clues
          .filter((c) => c.text.trim())
          .map((c, i) => ({
            id: c.id,
            text: c.text.trim(),
            gate: c.gate,
            sortOrder: i,
            indicatesDirection: c.indicatesDirection,
            indicatesDistance: c.indicatesDistance,
            revealsLocation: c.revealsLocation,
            observeFrom: c.observeFrom,
          })),
      },
    });
    close();
  };

  return (
    <Dialog
      title={
        awayMap
          ? `Edit content — on the ${awayMap.name} map`
          : `${existing ? 'Edit' : 'New'} content — hex ${hex.q}, ${hex.r}`
      }
      onClose={close}
      wide
    >
      <div className="space-y-3">
        <div className="grid grid-cols-1 sm:grid-cols-[1fr_8rem_4rem] gap-2">
          <Field label="Title">
            <Input value={title} onChange={(e) => setTitle(e.target.value)} autoFocus placeholder="The Sunken Barrow" maxLength={120} />
          </Field>
          <Field label="Type">
            <Select value={type} onChange={(e) => setType(e.target.value as ContentType)}>
              {CONTENT_TYPES.map((t) => (
                <option key={t} value={t}>
                  {CONTENT_TYPE_GLYPHS[t]} {t}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Glyph">
            <Input value={glyph} onChange={(e) => setGlyph(e.target.value)} placeholder={CONTENT_TYPE_GLYPHS[type]} maxLength={8} />
          </Field>
        </div>
        <Field label="DM notes (never shown to players)">
          <TextArea rows={3} value={dmNotes} onChange={(e) => setDmNotes(e.target.value)} placeholder="Stat blocks, secrets, plans…" />
        </Field>
        <label className="flex items-center gap-2 text-sm text-ink-200 cursor-pointer">
          <input type="checkbox" checked={showLabel} onChange={(e) => setShowLabel(e.target.checked)} />
          Always show the name on the map (major towns and the like)
        </label>
        <label className="flex items-center gap-2 text-sm text-ink-200 cursor-pointer">
          <input
            type="checkbox"
            checked={knownLocation}
            onChange={(e) => setKnownLocation(e.target.checked)}
          />
          Location known to players
          <span className="text-xs text-ink-400">(pin always shown; clues stay gated)</span>
        </label>
        <label className="flex items-center gap-2 text-sm text-ink-200 cursor-pointer">
          <input type="checkbox" checked={completed} onChange={(e) => setCompleted(e.target.checked)} />
          Complete
          <span className="text-xs text-ink-400">(green checkmark on the pin)</span>
        </label>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 items-end">
          <label className="flex items-center gap-2 text-sm text-ink-200 cursor-pointer pb-1.5">
            <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
            Enabled
            <span className="text-xs text-ink-400">(off = doesn't exist for players yet)</span>
          </label>
          <Field label="Quest tag (group for bulk enable/disable)">
            <Input value={quest} onChange={(e) => setQuest(e.target.value)} placeholder="varram-hunt" maxLength={120} />
          </Field>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
          <Field label="Visible at hex scales">
            <Select
              value={scaleVisibility}
              onChange={(e) => setScaleVisibility(Number(e.target.value))}
            >
              <option value={0}>Fine hexes only (searching)</option>
              <option value={1}>Fine + regional</option>
              <option value={2}>Every zoom level (cities, roads)</option>
            </Select>
          </Field>
          <Field label="Wiki page (players can read more)">
            <Input
              value={wikiPage}
              onChange={(e) => setWikiPage(e.target.value)}
              placeholder="Elturel"
              maxLength={300}
            />
          </Field>
        </div>

        <div className="border border-ink-700 rounded-lg p-2.5">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-[0.6875rem] uppercase tracking-wider text-ink-400 font-semibold">
              Area
            </span>
            <span className="text-xs text-ink-300">
              {area.length === 0
                ? 'single hex'
                : `${area.length + 1} hexes (anchor + ${area.length})`}
            </span>
            <Button size="sm" variant="ghost" className="ml-auto" onClick={startPaint}>
              🖌 Paint area
            </Button>
            {area.length > 0 && (
              <Button size="sm" variant="ghost" onClick={() => setArea([])}>
                Clear area
              </Button>
            )}
          </div>
          <p className="text-[0.6875rem] text-ink-400 mt-1">
            A multi-hex region is explored if the party reaches <em>any</em> of its hexes: gates,
            searches and distances all use the nearest one.
          </p>
        </div>

        <div className="border border-ink-700 rounded-lg p-2.5">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-[0.6875rem] uppercase tracking-wider text-ink-400 font-semibold">
              Vantage hexes
            </span>
            <span className="text-xs text-ink-300">
              {observeFrom.length === 0
                ? 'by distance (each clue’s "within N hexes")'
                : `${observeFrom.length} hex${observeFrom.length === 1 ? '' : 'es'} — clues perceivable only from there`}
            </span>
            <Button size="sm" variant="ghost" className="ml-auto" onClick={startObservePaint}>
              👁 Paint vantage
            </Button>
            {observeFrom.length > 0 && (
              <Button size="sm" variant="ghost" onClick={() => setObserveFrom([])}>
                Clear
              </Button>
            )}
          </div>
          <p className="text-[0.6875rem] text-ink-400 mt-1">
            Restrict every clue here to specific hexes instead of a radius — the ridge you can see
            the tower from, the bend where the smell drifts. A clue can set its own hexes below,
            which override these.
          </p>
        </div>

        <div>
          <div className="flex items-center justify-between mb-1.5">
            <span className="text-[0.6875rem] uppercase tracking-wider text-ink-400 font-semibold">
              Clues — what players can learn
            </span>
            <Button
              size="sm"
              variant="ghost"
              onClick={() =>
                setClues([
                  ...clues,
                  {
                    id: null,
                    text: '',
                    gate: { kind: 'skill', skill: 'perception', dc: 12, maxDistance: 1, mode: 'passive' },
                    indicatesDirection: false,
                    indicatesDistance: false,
                    revealsLocation: true,
                    observeFrom: [],
                  },
                ])
              }
            >
              + Add clue
            </Button>
          </div>
          {clues.length === 0 && (
            <p className="text-xs text-ink-400 italic mb-2">
              Without clues, this content is only visible to you. Add clues so characters can
              discover it — automatically on arrival, via passive skills at a distance, or when you
              choose.
            </p>
          )}
          <div className="space-y-2">
            {clues.map((clue, i) => (
              <ClueEditor
                key={i}
                clue={clue}
                inheritedVantage={observeFrom.length}
                onPaintVantage={() => startCluePaint(i)}
                onChange={(next) => setClues(clues.map((c, j) => (j === i ? next : c)))}
                onRemove={() => setClues(clues.filter((_, j) => j !== i))}
              />
            ))}
          </div>
        </div>

        <div className="flex gap-2 pt-1">
          <Button variant="primary" onClick={save} disabled={!title.trim()}>
            {existing ? 'Save changes' : 'Create content'}
          </Button>
          <Button variant="ghost" onClick={close}>
            Cancel
          </Button>
          {existing && (
            <Button
              variant="danger"
              className="ml-auto"
              onClick={() => {
                if (confirm(`Delete "${existing.title}"?`)) {
                  send({ kind: 'content.delete', contentId: existing.id });
                  close();
                }
              }}
            >
              Delete
            </Button>
          )}
        </div>
      </div>
    </Dialog>
  );
}

function ClueEditor({
  clue,
  inheritedVantage,
  onPaintVantage,
  onChange,
  onRemove,
}: {
  clue: ClueDraft;
  /** Size of the content-level vantage set this clue inherits (0 = none). */
  inheritedVantage: number;
  onPaintVantage: () => void;
  onChange: (c: ClueDraft) => void;
  onRemove: () => void;
}) {
  const gate = clue.gate;
  const setGateKind = (kind: 'auto' | 'skill' | 'manual') => {
    if (kind === 'skill') {
      onChange({
        ...clue,
        gate: { kind: 'skill', skill: 'perception', dc: 12, maxDistance: 1, mode: 'passive' },
      });
    } else {
      onChange({ ...clue, gate: { kind } });
    }
  };

  return (
    <div className="bg-ink-900 border border-ink-700 rounded-lg p-2.5">
      <div className="flex gap-2 items-start">
        <TextArea
          rows={2}
          className="!text-xs"
          value={clue.text}
          onChange={(e) => onChange({ ...clue, text: e.target.value })}
          placeholder="What the character learns, in player-facing words…"
        />
        <button className="text-ink-400 hover:text-ember-500 cursor-pointer text-sm mt-1 whitespace-nowrap" onClick={onRemove}>
          ✕<Lbl>Remove</Lbl>
        </button>
      </div>
      <div className="flex items-center gap-1.5 mt-2 flex-wrap">
        {(['auto', 'skill', 'manual'] as const).map((k) => (
          <button
            key={k}
            onClick={() => setGateKind(k)}
            className={cx(
              'px-2 py-0.5 rounded-full text-[0.6875rem] cursor-pointer border capitalize',
              gate.kind === k
                ? 'border-brass-500 bg-brass-500/15 text-brass-300'
                : 'border-ink-700 text-ink-300 hover:bg-ink-700',
            )}
            title={
              k === 'auto'
                ? 'Revealed when a character enters this hex'
                : k === 'skill'
                  ? 'Gated by a skill check at a distance'
                  : 'Only you can reveal it'
            }
          >
            {k}
          </button>
        ))}
        {gate.kind === 'skill' && (
          <>
            <select
              className="bg-ink-900 border border-ink-600 rounded px-1 py-0.5 text-[0.6875rem] text-ink-100 cursor-pointer"
              value={gate.skill}
              onChange={(e) => onChange({ ...clue, gate: { ...gate, skill: e.target.value } })}
            >
              {CORE_SKILLS.map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </select>
            <label className="text-[0.6875rem] text-ink-400">
              DC{' '}
              <input
                type="number"
                min={1}
                max={40}
                className="w-12 bg-ink-900 border border-ink-600 rounded px-1 py-0.5 text-[0.6875rem] text-ink-100"
                value={gate.dc}
                onChange={(e) =>
                  onChange({ ...clue, gate: { ...gate, dc: clampInt(e.target.value, 1, 40, gate.dc) } })
                }
              />
            </label>
            <label className="text-[0.6875rem] text-ink-400">
              within{' '}
              <input
                type="number"
                min={0}
                max={30}
                className="w-12 bg-ink-900 border border-ink-600 rounded px-1 py-0.5 text-[0.6875rem] text-ink-100"
                value={gate.maxDistance}
                onChange={(e) =>
                  onChange({
                    ...clue,
                    gate: { ...gate, maxDistance: clampInt(e.target.value, 0, 30, gate.maxDistance) },
                  })
                }
              />{' '}
              hexes
            </label>
            <select
              className="bg-ink-900 border border-ink-600 rounded px-1 py-0.5 text-[0.6875rem] text-ink-100 cursor-pointer"
              value={gate.mode}
              onChange={(e) =>
                onChange({ ...clue, gate: { ...gate, mode: e.target.value as 'passive' | 'active' } })
              }
              title="Passive: opens automatically when the passive score qualifies. Active: only when you trigger a roll."
            >
              <option value="passive">passive</option>
              <option value="active">active roll</option>
            </select>
          </>
        )}
        <button
          onClick={() => onChange({ ...clue, indicatesDirection: !clue.indicatesDirection })}
          className={cx(
            'px-2 py-0.5 rounded-full text-[0.6875rem] cursor-pointer border',
            clue.indicatesDirection
              ? 'border-brass-500 bg-brass-500/15 text-brass-300'
              : 'border-ink-700 text-ink-300 hover:bg-ink-700',
          )}
          title='Append the sensed compass bearing when delivered, e.g. "… — to the north-east" (computed from where the character stands toward this hex)'
        >
          🧭 direction
        </button>
        <button
          onClick={() => onChange({ ...clue, indicatesDistance: !clue.indicatesDistance })}
          aria-pressed={clue.indicatesDistance}
          className={cx(
            'px-2 py-0.5 rounded-full text-[0.6875rem] cursor-pointer border',
            clue.indicatesDistance
              ? 'border-brass-500 bg-brass-500/15 text-brass-300'
              : 'border-ink-700 text-ink-300 hover:bg-ink-700',
          )}
          title="Include distance to the nearest source hex, e.g. 2 hexes away; independent of direction and location reveal"
        >
          📏 Distance
        </button>
        <button
          onClick={() => onChange({ ...clue, revealsLocation: !clue.revealsLocation })}
          className={cx(
            'px-2 py-0.5 rounded-full text-[0.6875rem] cursor-pointer border',
            clue.revealsLocation
              ? 'border-brass-500 bg-brass-500/15 text-brass-300'
              : 'border-ink-700 text-ink-300 hover:bg-ink-700',
          )}
          title="On: discovering this clue on the hex reveals the pin. Off: info-only — the item stays hidden until some location-revealing clue (or check) finds it."
        >
          📍 location
        </button>
        <button
          onClick={onPaintVantage}
          className={cx(
            'px-2 py-0.5 rounded-full text-[0.6875rem] cursor-pointer border',
            clue.observeFrom.length > 0
              ? 'border-brass-500 bg-brass-500/15 text-brass-300'
              : 'border-ink-700 text-ink-300 hover:bg-ink-700',
          )}
          title={
            clue.observeFrom.length > 0
              ? `Perceivable only from ${clue.observeFrom.length} chosen hex(es) — click to repaint them`
              : inheritedVantage > 0
                ? `Inherits the content's ${inheritedVantage} vantage hex(es) — click to paint this clue's own`
                : 'Paint the hexes this clue can be perceived from (replaces "within N hexes")'
          }
        >
          👁 {clue.observeFrom.length > 0 ? `${clue.observeFrom.length} hexes` : 'vantage'}
        </button>
        {clue.observeFrom.length > 0 && (
          <button
            onClick={() => onChange({ ...clue, observeFrom: [] })}
            className="text-[0.6875rem] text-ink-400 hover:text-ember-500 cursor-pointer"
            title="Back to the distance rule"
          >
            clear
          </button>
        )}
      </div>
    </div>
  );
}

function clampInt(v: string, min: number, max: number, fallback: number): number {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}
