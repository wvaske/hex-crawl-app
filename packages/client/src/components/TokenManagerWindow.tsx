import React, { useEffect, useRef, useState } from 'react';
import type {
  Character,
  CommandInput,
  GroupController,
  GroupKind,
  GroupVisibility,
  MapInfo,
  MoverSummary,
  Retinue,
  Token,
  TravelPace,
} from '@hexcrawl/shared';
import {
  GROUP_KINDS,
  GROUP_KIND_LABEL,
  GROUP_VISIBILITIES,
  GROUP_VISIBILITY_LABEL,
  PACE_LABEL,
  formatDuration,
  groupPlayerVisibility,
  nextSeriesLabel,
  journeyMph,
  minutesPerHex,
  resolveTravelMode,
} from '@hexcrawl/shared';
import { useSession } from '../stores/session.js';
import { useUi, type TokenManagerView } from '../stores/ui.js';
import { useIsMobile } from '../ui/responsive.js';
import { showToken, viewMap } from '../viewMap.js';
import { send } from '../ws.js';
import { Button, EmptyNote, Field, Input, Lbl, Section, Select, Toggle, cx } from '../ui/kit.js';
import { CREST_OPTIONS, Crest, RouteDraftBar, TravelPicker } from './panels/TokensTab.js';
import { PresenceControls, ReportControls, TracksControls } from './panels/MoversTab.js';

/**
 * DM token manager: every token on every map, by group, in one window.
 *
 * It is a floating window rather than a modal dialog because half of what a
 * token needs (a route, a destination, a spawn hex) is a click on the map.
 * Nothing but its own ✕ closes it: a click outside goes to the map, Escape
 * only cancels whatever was armed, and while the map is being asked for a
 * hex the window folds down to its title bar and then comes back.
 */
export function TokenManagerWindow() {
  const state = useSession((s) => s.state);
  const view = useUi((s) => s.tokenManager);
  const setUi = useUi((s) => s.set);
  const routeDraft = useUi((s) => s.routeDraft);
  const movingTokenId = useUi((s) => s.movingTokenId);
  // Other tools that need the map clear while they run.
  const mapBusy = useUi(
    (s) => !!(s.areaPaint || s.areaProposal || s.movingContentId || s.placing || s.outlineDraft),
  );
  const mobile = useIsMobile();
  const [shrunk, setShrunk] = useState(false);
  const [pickingHex, setPickingHex] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState(() => ({
    w: Math.min(940, window.innerWidth - 16),
    h: Math.min(680, window.innerHeight - 72),
  }));
  const [pos, setPos] = useState(() => ({
    x: Math.max(8, (window.innerWidth - Math.min(940, window.innerWidth - 16)) / 2),
    y: 56,
  }));

  // A token picked on the map (or in a side panel) opens here, and a hex
  // clicked while a spawn point was asked for ends the asking.
  useEffect(
    () =>
      useUi.subscribe((u, prev) => {
        if (u.selectedHex !== prev.selectedHex) setPickingHex(false);
        if (
          u.selectedTokenId &&
          u.selectedTokenId !== prev.selectedTokenId &&
          u.tokenManager &&
          u.tokenManager.kind !== 'newToken' &&
          !(u.tokenManager.kind === 'token' && u.tokenManager.id === u.selectedTokenId)
        ) {
          u.set('tokenManager', { kind: 'token', id: u.selectedTokenId });
        }
      }),
    [],
  );
  // Escape gives up on picking a hex; it never closes the window.
  useEffect(() => {
    if (!pickingHex) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setPickingHex(false);
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [pickingHex]);

  if (!state || !view) return null;
  const groups = state.campaign.settings.retinues;
  const tokens = [...(state.mapState?.tokens ?? []), ...state.offMapTokens].sort((a, b) =>
    a.label.localeCompare(b.label),
  );
  const tokenById = (id: string) => tokens.find((t) => t.id === id) ?? null;
  const go = (next: TokenManagerView) => {
    setUi('tokenManager', next);
    if (next.kind === 'token') {
      // Ring it on the map when that map is up; don't yank the camera around.
      if (state.mapState?.tokens.some((t) => t.id === next.id)) setUi('selectedTokenId', next.id);
    }
  };
  const close = () => {
    // Nothing would be left on screen to finish or cancel these.
    setUi('routeDraft', null);
    setUi('movingTokenId', null);
    setUi('tokenManager', null);
  };

  const drafting = routeDraft ? tokenById(routeDraft.tokenId) : null;
  const moving = movingTokenId ? tokenById(movingTokenId) : null;
  const picking = !!routeDraft || !!movingTokenId || pickingHex || mapBusy;
  const compact = picking || shrunk;

  const startDrag = (e: React.PointerEvent) => {
    if (e.button !== 0 || (e.target as HTMLElement).closest('button,input,label,select')) return;
    const from = { x: e.clientX - pos.x, y: e.clientY - pos.y };
    const el = e.currentTarget as HTMLElement;
    el.setPointerCapture(e.pointerId);
    const move = (ev: PointerEvent) =>
      setPos({
        x: Math.min(window.innerWidth - 80, Math.max(80 - size.w, ev.clientX - from.x)),
        y: Math.min(window.innerHeight - 48, Math.max(0, ev.clientY - from.y)),
      });
    const end = () => {
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', end);
      el.removeEventListener('pointercancel', end);
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', end);
  };

  return (
    <div
      ref={rootRef}
      role="dialog"
      aria-label="Tokens"
      // The browser's own corner grip resizes it; remember the result so
      // folding down and back restores it.
      onPointerUp={() => {
        const el = rootRef.current;
        if (!compact && el && (el.offsetWidth !== size.w || el.offsetHeight !== size.h)) {
          setSize({ w: el.offsetWidth, h: el.offsetHeight });
        }
      }}
      style={{
        left: mobile ? 8 : pos.x,
        top: mobile ? 56 : pos.y,
        width: compact ? 'auto' : mobile ? 'calc(100vw - 16px)' : size.w,
        height: compact ? 'auto' : mobile ? 'calc(100dvh - 128px)' : size.h,
        resize: compact || mobile ? 'none' : 'both',
      }}
      className={cx(
        'fixed z-[35] bg-ink-850 border rounded-xl shadow-2xl flex flex-col overflow-hidden max-w-[calc(100vw-16px)]',
        compact ? 'border-brass-500/60' : 'border-ink-600 min-w-80 min-h-60',
      )}
    >
      <div
        onPointerDown={startDrag}
        className={cx(
          'flex items-center gap-2 px-4 shrink-0 select-none',
          compact ? 'py-2' : 'py-3 border-b border-ink-700',
          !mobile && 'cursor-move touch-none',
        )}
      >
        <h2 className="font-semibold text-ink-100">♟️ Tokens</h2>
        {routeDraft ? (
          drafting ? (
            <div className="min-w-0 text-xs text-ink-200">
              Route for{' '}
              <b>
                {routeDraft.groupId
                  ? `everyone in ${groups.find((g) => g.id === routeDraft.groupId)?.name ?? 'the group'}`
                  : drafting.label || 'this token'}
              </b>
              <RouteDraftBar
                key={`${drafting.id}|${routeDraft.groupId ?? ''}`}
                token={drafting}
                waypoints={routeDraft.waypoints}
                perHex={perHexFor(drafting, groups, state.maps, state.campaign.settings.customTravelModes)}
              />
            </div>
          ) : (
            <Button size="sm" variant="ghost" onClick={() => setUi('routeDraft', null)}>
              Cancel
            </Button>
          )
        ) : movingTokenId || pickingHex ? (
          <>
            <span className="text-xs text-brass-300">
              {pickingHex
                ? 'Click the hex for the new token…'
                : `Click where ${moving?.label || 'the token'} should go…`}
            </span>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                setPickingHex(false);
                setUi('movingTokenId', null);
              }}
            >
              Cancel
            </Button>
          </>
        ) : null}
        {!picking && (
          <span className="ml-auto flex items-center gap-1">
            <Button
              size="sm"
              variant="ghost"
              onClick={() => setShrunk((v) => !v)}
              title={shrunk ? 'Open the window again' : 'Fold down to the title bar to see the map'}
            >
              {shrunk ? '▢' : '▁'}
              <Lbl>{shrunk ? 'Expand' : 'Shrink'}</Lbl>
            </Button>
            <Button size="sm" variant="ghost" onClick={close} aria-label="Close">
              ✕<Lbl>Close</Lbl>
            </Button>
          </span>
        )}
      </div>

      {/* Hidden, not unmounted, while folded: half-typed values survive. */}
      <div className={cx('flex-1 min-h-0 flex', compact && 'hidden')}>
        <Sidebar view={view} go={go} tokens={tokens} groups={groups} />
        <div className="flex-1 min-w-0 overflow-y-auto p-4">
          <Detail
            view={view}
            go={go}
            tokens={tokens}
            groups={groups}
            pickHex={() => {
              setUi('tool', 'select');
              setPickingHex(true);
            }}
            showOnMap={(t) => {
              showToken(t);
              setShrunk(true);
            }}
          />
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Left bar: groups, each opening onto its tokens
// ---------------------------------------------------------------------------

/** The left-bar heading a token is listed under. */
function sectionOf(token: Token, groups: Retinue[]): string {
  if (token.kind === 'pc') return 'party';
  return groups.some((g) => g.id === token.retinueId) ? `g:${token.retinueId}` : 'loose';
}

function Sidebar({
  view,
  go,
  tokens,
  groups,
}: {
  view: TokenManagerView;
  go: (view: TokenManagerView) => void;
  tokens: Token[];
  groups: Retinue[];
}) {
  const maps = useSession((s) => s.state?.maps ?? []);
  const viewedMapId = useSession((s) => s.state?.campaign.activeMapId);
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());

  const current =
    view.kind === 'group'
      ? `g:${view.id}`
      : view.kind === 'party' || view.kind === 'loose'
        ? view.kind
        : null;
  const selectedToken = view.kind === 'token' ? tokens.find((t) => t.id === view.id) : undefined;
  // Whatever is being edited stays in sight, however it was reached.
  const reveal = selectedToken ? sectionOf(selectedToken, groups) : current;
  useEffect(() => {
    if (reveal) setOpen((o) => (o.has(reveal) ? o : new Set(o).add(reveal)));
  }, [reveal, selectedToken?.id]);

  const sections: { key: string; name: string; view: TokenManagerView; group: Retinue | null }[] = [
    { key: 'party', name: 'Party', view: { kind: 'party' }, group: null },
    ...groups.map((g) => ({
      key: `g:${g.id}`,
      name: g.name,
      view: { kind: 'group', id: g.id } as TokenManagerView,
      group: g,
    })),
    { key: 'loose', name: 'Ungrouped', view: { kind: 'loose' }, group: null },
  ];

  return (
    <div className="w-36 sm:w-60 shrink-0 border-r border-ink-700 flex flex-col min-h-0">
      <div className="flex-1 min-h-0 overflow-y-auto p-2 space-y-1">
        {sections.map((s) => {
          const rows = tokens.filter((t) => sectionOf(t, groups) === s.key);
          const isOpen = open.has(s.key);
          return (
            <div key={s.key}>
              <button
                aria-expanded={isOpen}
                className={cx(
                  'w-full flex items-center gap-2 rounded-md border px-2 py-1.5 text-sm text-left cursor-pointer',
                  current === s.key
                    ? 'border-brass-500 bg-brass-500/10 text-brass-300'
                    : 'border-ink-700 hover:bg-ink-800 text-ink-200',
                )}
                onClick={() => {
                  // First click selects and opens; a second folds it away.
                  const next = new Set(open);
                  if (isOpen && current === s.key) next.delete(s.key);
                  else next.add(s.key);
                  setOpen(next);
                  go(s.view);
                }}
              >
                <span className="text-[0.625rem] text-ink-400 w-2 shrink-0">{isOpen ? '▼' : '▶'}</span>
                {s.group && <Crest retinue={s.group} size="sm" />}
                <span className="flex-1 min-w-0 truncate">{s.name}</span>
                <span className="text-[0.6875rem] text-ink-400">{rows.length}</span>
              </button>
              {isOpen && (
                <div className="ml-3 pl-1.5 border-l border-ink-700 mt-0.5 mb-1.5">
                  {rows.length === 0 && (
                    <p className="text-xs text-ink-400 italic px-1.5 py-1">No tokens.</p>
                  )}
                  {rows.map((t) => (
                    <button
                      key={t.id}
                      className={cx(
                        'w-full flex items-center gap-1.5 rounded px-1.5 py-1 text-xs text-left cursor-pointer',
                        selectedToken?.id === t.id
                          ? 'bg-brass-500/15 text-brass-300'
                          : 'text-ink-200 hover:bg-ink-800',
                      )}
                      onClick={() => go({ kind: 'token', id: t.id })}
                    >
                      <span
                        className="w-2.5 h-2.5 rounded-full shrink-0 border border-white/30"
                        style={{ background: t.color }}
                      />
                      <span className="flex-1 min-w-0 truncate">{t.label || '(unnamed)'}</span>
                      {!t.playerVisible && <span title="Hidden from players">🚫</span>}
                      {t.mapId !== viewedMapId && (
                        <span className="text-[0.625rem] text-ink-400 truncate max-w-[40%]">
                          {maps.find((m) => m.id === t.mapId)?.name}
                        </span>
                      )}
                    </button>
                  ))}
                </div>
              )}
            </div>
          );
        })}
      </div>
      <div className="shrink-0 border-t border-ink-700 p-2 flex flex-wrap gap-1.5">
        <Button
          size="sm"
          className="flex-1 whitespace-nowrap"
          variant={view.kind === 'newToken' ? 'primary' : 'default'}
          onClick={() =>
            go({
              kind: 'newToken',
              groupId: view.kind === 'group' ? view.id : (selectedToken?.retinueId ?? null),
            })
          }
        >
          + Token
        </Button>
        <Button
          size="sm"
          className="flex-1 whitespace-nowrap"
          variant={view.kind === 'newGroup' ? 'primary' : 'default'}
          onClick={() => go({ kind: 'newGroup' })}
        >
          + Group
        </Button>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Right side
// ---------------------------------------------------------------------------

function Detail({
  view,
  go,
  tokens,
  groups,
  pickHex,
  showOnMap,
}: {
  view: TokenManagerView;
  go: (view: TokenManagerView) => void;
  tokens: Token[];
  groups: Retinue[];
  pickHex: () => void;
  showOnMap: (token: Token) => void;
}) {
  switch (view.kind) {
    case 'token': {
      const token = tokens.find((t) => t.id === view.id);
      if (!token) return <EmptyNote>That token is gone.</EmptyNote>;
      return <TokenEditor key={token.id} token={token} groups={groups} go={go} showOnMap={showOnMap} />;
    }
    case 'group': {
      const group = groups.find((g) => g.id === view.id);
      if (!group) return <EmptyNote>That group is gone.</EmptyNote>;
      return (
        <GroupEditor
          key={group.id}
          group={group}
          members={tokens.filter((t) => t.retinueId === group.id && t.kind === 'npc')}
          groups={groups}
          go={go}
        />
      );
    }
    case 'newToken':
      return <NewToken key={view.groupId ?? ''} groupId={view.groupId} groups={groups} pickHex={pickHex} />;
    case 'newGroup':
      return <NewGroup groups={groups} go={go} />;
    case 'party':
      return <PartyDetail tokens={tokens} pickHex={pickHex} />;
    case 'loose':
      return (
        <p className="text-sm text-ink-400">
          NPCs and monsters that belong to no group. Pick one on the left to edit it, or give it a
          group there to manage it with others.
        </p>
      );
  }
}

/** A text box that sends once, when you leave it or press Enter; Escape puts it back. */
function DraftInput({
  value,
  onCommit,
  required,
  ...props
}: Omit<React.ComponentProps<typeof Input>, 'value' | 'onChange' | 'onBlur'> & {
  value: string;
  onCommit: (value: string) => void;
  /** Leaving it empty restores the old value. */
  required?: boolean;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const cancelled = useRef(false);
  return (
    <Input
      {...props}
      value={draft ?? value}
      onChange={(e) => setDraft(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === 'Escape') cancelled.current = true;
        if (e.key === 'Enter' || e.key === 'Escape') e.currentTarget.blur();
      }}
      onBlur={() => {
        if (draft !== null && !cancelled.current && draft !== value && (draft.trim() || !required)) {
          onCommit(draft);
        }
        cancelled.current = false;
        setDraft(null);
      }}
    />
  );
}

/**
 * A colour well that sends once, when the picker is closed. React's onChange
 * fires on every step of a drag through the picker; the DOM's own `change`
 * event is the final pick.
 */
function ColorWell({ value, onCommit, title }: { value: string; onCommit: (v: string) => void; title: string }) {
  const ref = useRef<HTMLInputElement>(null);
  const commit = useRef(onCommit);
  commit.current = onCommit;
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.value = value;
    const onChange = () => commit.current(el.value);
    el.addEventListener('change', onChange);
    return () => el.removeEventListener('change', onChange);
  }, [value]);
  return (
    <input
      ref={ref}
      type="color"
      defaultValue={value}
      title={title}
      aria-label={title}
      className="w-full h-8 rounded cursor-pointer bg-transparent border border-ink-600"
    />
  );
}

/** A checkbox over several tokens: a dash when they differ, and a click settles it. */
function MixedCheck({
  values,
  onChange,
  label,
  title,
}: {
  values: boolean[];
  onChange: (on: boolean) => void;
  label: string;
  title?: string;
}) {
  const all = values.length > 0 && values.every(Boolean);
  const some = values.some(Boolean);
  return (
    <label className="inline-flex items-center gap-1.5 text-sm text-ink-200 cursor-pointer" title={title}>
      <input
        type="checkbox"
        ref={(el) => {
          if (el) el.indeterminate = some && !all;
        }}
        checked={all}
        onChange={() => onChange(!all)}
      />
      {label}
      {some && !all && (
        <span className="text-[0.6875rem] text-ink-400">
          ({values.filter(Boolean).length} of {values.length})
        </span>
      )}
    </label>
  );
}

/** Encounter cadence; empty = never. Out-of-range numbers are ignored. */
function CadenceField({
  value,
  mixed,
  onCommit,
}: {
  value: number | null;
  mixed?: boolean;
  onCommit: (miles: number | null) => void;
}) {
  return (
    <Field label="Encounter roll every (miles)">
      <DraftInput
        type="number"
        min={1}
        max={10000}
        value={value === null || mixed ? '' : String(value)}
        placeholder={mixed ? 'members differ' : 'never'}
        title="Roll on the terrain's encounter table every this many miles of travel (blank = never)"
        onCommit={(v) => {
          if (!v) return onCommit(null);
          const miles = Number(v);
          if (miles >= 0.1 && miles <= 10000) onCommit(miles);
        }}
      />
    </Field>
  );
}

function CrestSelect({ value, onChange }: { value: string; onChange: (icon: string) => void }) {
  return (
    <Select value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="">None (use the glyph)</option>
      {CREST_OPTIONS.map((o) => (
        <option key={o.id} value={o.id}>
          {o.name}
        </option>
      ))}
    </Select>
  );
}

function perHexFor(
  token: Token,
  groups: Retinue[],
  maps: MapInfo[],
  custom: Parameters<typeof TravelPicker>[0]['custom'],
): number {
  const group = groups.find((g) => g.id === token.retinueId);
  const map = maps.find((m) => m.id === token.mapId);
  if (!map) return 0;
  const mode = resolveTravelMode(token.travelMode ?? group?.travelMode ?? 'foot', custom);
  return minutesPerHex(map.milesPerHex, journeyMph(mode, token.pace ?? group?.pace ?? 'normal'));
}

/** Arm route planning; the window folds down until Done or Cancel. */
function startRoute(token: Token, groupId?: string): void {
  const { set } = useUi.getState();
  if (useSession.getState().state?.campaign.activeMapId !== token.mapId) viewMap(token.mapId);
  set('movingTokenId', null);
  set('routeDraft', { tokenId: token.id, waypoints: [], groupId });
}

const GRID = 'grid grid-cols-1 sm:grid-cols-2 gap-x-3 gap-y-2.5';

// -- one token ---------------------------------------------------------------

function TokenEditor({
  token,
  groups,
  go,
  showOnMap,
}: {
  token: Token;
  groups: Retinue[];
  go: (view: TokenManagerView) => void;
  showOnMap: (token: Token) => void;
}) {
  const setUi = useUi((s) => s.set);
  const maps = useSession((s) => s.state?.maps ?? []);
  const viewedMapId = useSession((s) => s.state?.campaign.activeMapId);
  const custom = useSession((s) => s.state?.campaign.settings.customTravelModes ?? []);
  const hoursPerDay = useSession((s) => s.state?.campaign.settings.npcTravelHoursPerDay ?? 8);
  const mover = useSession((s) => s.state?.movers.find((m) => m.tokenId === token.id));
  const group = groups.find((g) => g.id === token.retinueId) ?? null;
  const onView = token.mapId === viewedMapId;
  const mapName = maps.find((m) => m.id === token.mapId)?.name ?? 'another map';
  const name = token.label || 'this token';
  const npc = token.kind === 'npc';
  const patch = (p: Extract<CommandInput, { kind: 'token.update' }>['patch']) =>
    send({ kind: 'token.update', tokenId: token.id, patch: p });

  return (
    <div>
      <div className="flex flex-wrap items-center gap-2 mb-3">
        <Crest
          retinue={{ color: token.color, icon: token.icon, glyph: token.glyph || group?.glyph || '' }}
          size="md"
        />
        <div className="min-w-32 flex-1">
          <h3 className="font-semibold text-ink-100 truncate">{token.label || '(unnamed)'}</h3>
          <p className="text-xs text-ink-400 truncate">
            {mover?.where ? `${mover.where} · ` : ''}
            {mapName} {token.q},{token.r}
            {group && ` · ${group.name}`}
          </p>
        </div>
        <Button size="sm" onClick={() => showOnMap(token)} title="Fly the map there and fold this window down">
          📍 Show on map
        </Button>
        <Button
          size="sm"
          variant="danger"
          onClick={() => {
            if (!confirm(`Remove ${name} from ${mapName}?`)) return;
            send({ kind: 'token.delete', tokenId: token.id });
            go(npc ? (group ? { kind: 'group', id: group.id } : { kind: 'loose' }) : { kind: 'party' });
          }}
        >
          Remove
        </Button>
      </div>

      <Section title="Orders">
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            size="sm"
            title="Move it now: click the destination hex"
            onClick={() => {
              if (!onView) viewMap(token.mapId);
              setUi('routeDraft', null);
              setUi('movingTokenId', token.id);
            }}
          >
            🎯 Send
          </Button>
          {!npc && (
            <Button
              size="sm"
              title="Travel to a known settlement"
              onClick={() => {
                if (!onView) viewMap(token.mapId);
                setUi('travelToTokenId', token.id);
              }}
            >
              🧭 Travel to…
            </Button>
          )}
          {npc && (
            <Button
              size="sm"
              title="Plan a journey: click waypoints on the map. It travels as the campaign clock runs."
              onClick={() => startRoute(token)}
            >
              🛤️ Route
            </Button>
          )}
          {mover && mover.routeLeft > 0 && (
            <Button size="sm" onClick={() => send({ kind: 'token.route', tokenId: token.id, waypoints: [] })}>
              ⏹ Halt
            </Button>
          )}
          {mover && <span className="text-xs text-ink-400 ml-1">{journeyText(mover, hoursPerDay)}</span>}
        </div>
        <div className="flex flex-wrap gap-x-5 gap-y-2 mt-2.5">
          {npc && <Toggle checked={token.loop} onChange={(loop) => patch({ loop })} label="Patrol (loop the route)" />}
          <Toggle
            checked={!!token.partyId}
            onChange={(on) => patch({ partyId: on ? 'party' : null })}
            label="Moves with the party"
          />
        </div>
      </Section>

      <Section title="Token">
        <div className={GRID}>
          <Field label="Name">
            <DraftInput value={token.label} maxLength={60} onCommit={(label) => patch({ label })} />
          </Field>
          {npc && (
            <Field label="Group">
              <Select
                value={group?.id ?? ''}
                onChange={(e) => {
                  const next = groups.find((g) => g.id === e.target.value);
                  // Joining puts on the group's look; leaving takes its crest off.
                  patch(
                    next
                      ? { retinueId: next.id, color: next.color, icon: next.icon, glyph: next.glyph }
                      : { retinueId: null, icon: '', glyph: '' },
                  );
                }}
              >
                <option value="">None</option>
                {groups.map((g) => (
                  <option key={g.id} value={g.id}>
                    {g.name}
                  </option>
                ))}
              </Select>
            </Field>
          )}
          <Field label="Colour">
            <ColorWell value={token.color} title="Token colour" onCommit={(color) => patch({ color })} />
          </Field>
          <Field label="Glyph">
            <DraftInput value={token.glyph} maxLength={8} onCommit={(glyph) => patch({ glyph })} />
          </Field>
          <Field label="Crest">
            <CrestSelect value={token.icon} onChange={(icon) => patch({ icon })} />
          </Field>
          {npc && (
            <Field label="Posting / orders (DM only)">
              <DraftInput
                value={token.note}
                maxLength={300}
                placeholder="Hold Boareskyr Bridge"
                onCommit={(note) => patch({ note })}
              />
            </Field>
          )}
          {npc && (
            <Field label="Cargo (DM only)">
              <DraftInput
                value={token.cargo?.label ?? ''}
                maxLength={60}
                placeholder="What it carries"
                onCommit={(label) =>
                  patch({ cargo: label || token.cargo?.value ? { label, value: token.cargo?.value ?? 0 } : null })
                }
              />
            </Field>
          )}
          {npc && (
            <Field label="Cargo value">
              <DraftInput
                type="number"
                min={0}
                value={token.cargo ? String(token.cargo.value) : ''}
                placeholder="0"
                title="A plain number, in whatever unit you count in. Added to the group's tally when the cargo is delivered or the mover is intercepted."
                onCommit={(v) => {
                  const value = Math.max(0, Number(v) || 0);
                  patch({ cargo: value || token.cargo?.label ? { label: token.cargo?.label ?? '', value } : null });
                }}
              />
            </Field>
          )}
        </div>
        {npc && (
          <div className="mt-2.5">
            <Button
              size="sm"
              variant="danger"
              title={`Take ${name} off the map and count its cargo as lost on its group's tally. Undoable.`}
              onClick={() => {
                if (!confirm(`Intercept ${name}? It leaves the map and its cargo counts as lost.`)) return;
                send({ kind: 'token.intercept', tokenId: token.id });
              }}
            >
              ⚔️ Intercepted
            </Button>
          </div>
        )}
      </Section>

      {npc && (
        <>
          <Section title="Players">
            <div className="flex flex-wrap gap-x-5 gap-y-2">
              <Toggle
                checked={token.playerVisible}
                onChange={(playerVisible) => patch({ playerVisible })}
                label="Visible to players"
              />
              <Toggle
                checked={token.visibleThroughFog}
                onChange={(visibleThroughFog) => patch({ visibleThroughFog })}
                label="Seen through fog"
              />
            </div>
            {group && groupPlayerVisibility(group) !== 'tokens' && (
              <p className="text-xs text-ink-400 mt-1.5">
                {group.name} decides where players see it (
                {GROUP_VISIBILITY_LABEL[groupPlayerVisibility(group)].toLowerCase()}), so the fog
                switch has no effect. Hiding it still works.
              </p>
            )}
          </Section>

          <Section title="Travel">
            <div className={GRID}>
              <Field label="Mode and pace">
                <TravelPicker
                  mode={token.travelMode}
                  pace={token.pace}
                  inheritLabel={
                    group
                      ? `${resolveTravelMode(group.travelMode ?? 'foot', custom).label}, ${PACE_LABEL[group.pace ?? 'normal']} (group)`
                      : 'On foot, Normal'
                  }
                  custom={custom}
                  onChange={patch}
                />
              </Field>
              <CadenceField
                value={token.encounterEveryMiles}
                onCommit={(encounterEveryMiles) => patch({ encounterEveryMiles })}
              />
            </div>
            <div className="-ml-7 mt-2 space-y-1.5">
              <TracksControls token={token} />
              {onView ? (
                <PresenceControls token={token} />
              ) : (
                <div className="pl-7 text-[0.6875rem] text-ink-400">
                  👁 Presence{mover?.presence ? `: ${mover.presence}` : ''} is chosen from the contents of its map.{' '}
                  <button
                    className="text-brass-300 cursor-pointer hover:underline"
                    onClick={() => viewMap(token.mapId)}
                  >
                    Open {mapName}
                  </button>
                </div>
              )}
              {mover && <ReportControls mover={mover} token={token} />}
            </div>
          </Section>
        </>
      )}
    </div>
  );
}

function journeyText(m: MoverSummary, hoursPerDay: number): string {
  if (m.routeLeft === 0) return 'Posted';
  const days = (m.etaMinutes ?? 0) / (hoursPerDay * 60);
  const eta =
    m.etaMinutes === null ? '' : ` · ≈ ${days >= 1 ? `${days.toFixed(1)} days` : formatDuration(m.etaMinutes)}`;
  return `${m.loop ? 'On patrol' : 'En route'} · ${m.routeLeft} hex${m.routeLeft === 1 ? '' : 'es'} left${eta}`;
}

// -- a group and everyone in it ----------------------------------------------

type GroupCommand = Extract<CommandInput, { kind: 'group.update' }>;

function GroupEditor({
  group,
  members,
  groups,
  go,
}: {
  group: Retinue;
  members: Token[];
  groups: Retinue[];
  go: (view: TokenManagerView) => void;
}) {
  const custom = useSession((s) => s.state?.campaign.settings.customTravelModes ?? []);
  const movers = useSession((s) => s.state?.movers ?? []);
  const viewedMapId = useSession((s) => s.state?.campaign.activeMapId);
  const patch = (g: NonNullable<GroupCommand['group']>) =>
    send({ kind: 'group.update', groupId: group.id, group: g });
  const patchMembers = (m: NonNullable<GroupCommand['members']>) =>
    send({ kind: 'group.update', groupId: group.id, members: m });
  const count = `${members.length} token${members.length === 1 ? '' : 's'}`;
  const first = members[0];
  const same = <T,>(pick: (t: Token) => T) =>
    members.every((t) => JSON.stringify(pick(t)) === JSON.stringify(pick(first!)));
  const onRoad = movers.filter((m) => m.retinueId === group.id && m.routeLeft > 0);
  const ownTravel = members.filter((t) => t.travelMode !== null || t.pace !== null).length;
  const maps = useSession((s) => s.state?.maps ?? []);
  const tally = group.tally;
  // The standing journey (#198): what a new member walks.
  const journey = group.journey;
  const journeyMap = journey ? maps.find((m) => m.id === journey.mapId) : undefined;
  const planned = members.filter((t) => t.kind === 'npc' && t.waypoints.length > 0);
  const [journeyNote, setJourneyNote] = useState('');
  const addOnRoute = () => {
    if (!journey?.start) return;
    // Next free number after the members already named "<group> N".
    const label = nextSeriesLabel(group.name, members.map((t) => t.label));
    send({
      kind: 'token.create',
      mapId: journey.mapId,
      q: journey.start.q,
      r: journey.start.r,
      tokenKind: 'npc',
      characterId: null,
      label,
      color: group.color,
      glyph: '',
      // A new member is seen the way the others are. With nobody to copy it
      // is an ordinary token (shown where the party can see); only a
      // retinue shows through the fog. Hiding it outright is the DM's call:
      // a hidden token is hidden even from a player who commands the group.
      playerVisible: first ? first.playerVisible : true,
      visibleThroughFog: first ? first.visibleThroughFog : group.kind === 'retinue',
      retinueId: group.id,
      journey: true,
    });
    setJourneyNote(`Added ${label} at the start.`);
  };

  return (
    <div>
      <div className="flex flex-wrap items-center gap-2 mb-3">
        <Crest retinue={group} size="md" />
        <div className="min-w-32 flex-1">
          <h3 className="font-semibold text-ink-100 truncate">{group.name}</h3>
          <p className="text-xs text-ink-400">Changes here apply to all {count} in the group.</p>
        </div>
        <Button
          size="sm"
          variant="danger"
          title="The tokens stay on the map as ungrouped NPCs"
          onClick={() => {
            if (!confirm(`Remove the group ${group.name}? Its ${count} stay on the map, ungrouped.`)) return;
            send({
              kind: 'campaign.update',
              settings: { retinues: groups.filter((g) => g.id !== group.id) },
            });
            go({ kind: 'loose' });
          }}
        >
          Remove group
        </Button>
      </div>

      <Section title="Look and travel">
        <div className={GRID}>
          <Field label="Colour">
            <ColorWell value={group.color} title="Group colour" onCommit={(color) => patch({ color })} />
          </Field>
          <Field label="Crest">
            <CrestSelect value={group.icon} onChange={(icon) => patch({ icon })} />
          </Field>
          <Field label="Glyph (when there is no crest)">
            <DraftInput value={group.glyph} maxLength={8} onCommit={(glyph) => patch({ glyph })} />
          </Field>
          <Field label="Mode and pace">
            <TravelPicker
              mode={group.travelMode}
              pace={group.pace}
              inheritLabel="On foot, Normal"
              custom={custom}
              onChange={patch}
            />
            {ownTravel > 0 && (
              <p className="text-[0.6875rem] text-ink-400 mt-1">
                {ownTravel} of {members.length} set their own.{' '}
                <button
                  className="text-brass-300 cursor-pointer hover:underline"
                  onClick={() => patch({ travelMode: group.travelMode, pace: group.pace })}
                >
                  Use the group's for all
                </button>
              </p>
            )}
          </Field>
        </div>
      </Section>

      <Section title="Standing journey">
        {journey ? (
          <>
            <p className="text-sm text-ink-200 mb-2">
              {journey.waypoints.length} waypoint{journey.waypoints.length === 1 ? '' : 's'} on{' '}
              {journeyMap?.name ?? 'a map that no longer exists'}
              {journey.start && `, starting at ${journey.start.q},${journey.start.r}`}
              {journey.loop && ', as a patrol'}. New members walk it from where they stand.
            </p>
            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                size="sm"
                disabled={!journey.start || !journeyMap}
                title="Create a member at the start of the journey and send it on its way"
                onClick={addOnRoute}
              >
                ➕ Add member on route
              </Button>
              <Button
                size="sm"
                disabled={members.length === 0}
                title="Put every member back on this journey, each from where it stands. Undoable."
                onClick={() => send({ kind: 'group.reroute', groupId: group.id })}
              >
                🛤️ Re-route members
              </Button>
              <Button
                size="sm"
                title="Members already walking keep their routes"
                onClick={() => {
                  patch({ journey: null });
                  setJourneyNote('');
                }}
              >
                Clear journey
              </Button>
            </div>
          </>
        ) : (
          <p className="text-sm text-ink-400 mb-2">
            None yet. Route one member the way the group should travel, then copy its plan here. Every
            member added after that sets out on it.
          </p>
        )}
        {planned.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 mt-2 text-xs text-ink-300">
            <span>{journey ? 'Replace with the plan of' : 'Copy the plan of'}</span>
            <Select
              value=""
              title="Uses this member's waypoints, and where it stands now as the start for new members"
              onChange={(e) => {
                const t = planned.find((x) => x.id === e.target.value);
                if (!t) return;
                patch({
                  journey: {
                    mapId: t.mapId,
                    start: { q: t.q, r: t.r },
                    waypoints: t.waypoints,
                    loop: t.loop,
                  },
                });
                setJourneyNote(`Copied from ${t.label || 'that member'}; new members start where it stands now.`);
              }}
            >
              <option value="">a member…</option>
              {planned.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.label || '(unnamed)'} ({t.waypoints.length} waypoint{t.waypoints.length === 1 ? '' : 's'})
                </option>
              ))}
            </Select>
          </div>
        )}
        {journeyNote && <p className="text-[0.6875rem] text-brass-300 mt-1.5">{journeyNote}</p>}
      </Section>

      <Section title="Cargo and tally">
        <div className={GRID}>
          <Field label="At the end of a route">
            <Select
              value={group.onArrival ?? 'stay'}
              title="Deliver: a member that finishes a route (not a patrol) leaves the map and its cargo is added to the tally."
              onChange={(e) => patch({ onArrival: e.target.value as 'stay' | 'deliver' })}
            >
              <option value="stay">Stay there</option>
              <option value="deliver">Deliver the cargo and leave the map</option>
            </Select>
          </Field>
          <div />
          {(
            [
              ['delivered', 'Delivered (value)'],
              ['deliveredCount', 'Deliveries'],
              ['lost', 'Lost (value)'],
              ['lostCount', 'Intercepted'],
            ] as const
          ).map(([key, label]) => (
            <Field key={key} label={label}>
              <DraftInput
                type="number"
                min={0}
                required
                value={String(tally[key])}
                title="Counted automatically. Type over it to correct the count."
                onCommit={(v) => {
                  const n = Math.max(0, Number(v) || 0);
                  patch({ tally: { ...tally, [key]: key.endsWith('Count') ? Math.round(n) : n } });
                }}
              />
            </Field>
          ))}
        </div>
      </Section>

      <Section title="Meeting the party">
        <div className={GRID}>
          <label
            className="inline-flex items-center gap-1.5 text-sm text-ink-200 cursor-pointer col-span-2"
            title="When a member and the party are in the same hex at the same moment, you get a log line and a toast with who is surprised, and a travelling party stops there. No chance roll: same hex, same time, they meet. Players are told nothing. The same member is not reported again for a day."
          >
            <input
              type="checkbox"
              checked={group.meetsParty ?? false}
              onChange={(e) => patch({ meetsParty: e.target.checked })}
            />
            Report it when a member and the party share a hex
          </label>
          <Field label="Stealth modifier">
            <DraftInput
              type="number"
              min={-10}
              max={30}
              required
              value={String(group.stealth ?? 0)}
              title="Rolled as d20 + this against the party's best passive Perception. Reaching it surprises the party."
              onCommit={(v) => patch({ stealth: Math.max(-10, Math.min(30, Math.round(Number(v) || 0))) })}
            />
          </Field>
          <Field label="Passive Perception">
            <DraftInput
              type="number"
              min={1}
              max={40}
              required
              value={String(group.passivePerception ?? 10)}
              title="The party's lowest Stealth roll has to reach this to surprise the members."
              onCommit={(v) => patch({ passivePerception: Math.max(1, Math.min(40, Math.round(Number(v) || 10))) })}
            />
          </Field>
        </div>
      </Section>

      {first ? (
        <Section title={`All ${count}`}>
          <div className="flex flex-wrap items-center gap-1.5 mb-2.5">
            <Button
              size="sm"
              title="Plan one journey for every member; each travels it from where it stands"
              onClick={() => startRoute(members.find((t) => t.mapId === viewedMapId) ?? first, group.id)}
            >
              🛤️ Route all
            </Button>
            {onRoad.length > 0 && (
              <Button
                size="sm"
                onClick={() => {
                  for (const m of onRoad) send({ kind: 'token.route', tokenId: m.tokenId, waypoints: [] });
                }}
              >
                ⏹ Halt all
              </Button>
            )}
            <span className="text-xs text-ink-400 ml-1">{onRoad.length} on the road</span>
          </div>
          <div className="flex flex-wrap gap-x-5 gap-y-2 mb-2.5">
            <MixedCheck
              label="Visible to players"
              values={members.map((t) => t.playerVisible)}
              onChange={(playerVisible) => patchMembers({ playerVisible })}
            />
            <MixedCheck
              label="Seen through fog"
              title="Applies when the group's visibility below is per token"
              values={members.map((t) => t.visibleThroughFog)}
              onChange={(visibleThroughFog) => patchMembers({ visibleThroughFog })}
            />
            <MixedCheck
              label="Move with the party"
              values={members.map((t) => !!t.partyId)}
              onChange={(on) => patchMembers({ partyId: on ? 'party' : null })}
            />
            <MixedCheck
              label="Patrol"
              title="Loop their routes"
              values={members.map((t) => t.loop)}
              onChange={(loop) => patchMembers({ loop })}
            />
            <MixedCheck
              label="Observe"
              title="Keep a journal of hexes passed and clues noticed"
              values={members.map((t) => t.observe)}
              onChange={(observe) => patchMembers({ observe })}
            />
          </div>
          <div className={GRID}>
            <CadenceField
              value={first.encounterEveryMiles}
              mixed={!same((t) => t.encounterEveryMiles)}
              onCommit={(encounterEveryMiles) => patchMembers({ encounterEveryMiles })}
            />
            <Field label="Passive score when observing">
              <DraftInput
                type="number"
                min={1}
                max={40}
                required
                value={same((t) => t.observation) ? String(first.observation) : ''}
                placeholder="members differ"
                onCommit={(v) => {
                  const observation = Math.round(Number(v));
                  if (observation >= 1 && observation <= 40) patchMembers({ observation });
                }}
              />
            </Field>
            <Field label="Posting / orders (DM only)" className="sm:col-span-2">
              <DraftInput
                value={same((t) => t.note) ? first.note : ''}
                placeholder={same((t) => t.note) ? 'Hold Boareskyr Bridge' : 'members differ; type to replace them all'}
                maxLength={300}
                onCommit={(note) => patchMembers({ note })}
              />
            </Field>
          </div>
          <div className="-ml-7 mt-2">
            <TracksControls token={first} onPatch={patchMembers} />
            {!same((t) => [t.layTracks, t.tracksGate, t.tracksDcPerDay, t.tracksExpireDays]) && (
              <p className="pl-7 text-[0.6875rem] text-ink-400">
                Members' tracks differ; showing {first.label || 'the first one'}'s. A change sets it for all.
              </p>
            )}
          </div>
        </Section>
      ) : (
        <p className="text-sm text-ink-400 mb-4">
          No tokens yet.{' '}
          <button
            className="text-brass-300 cursor-pointer hover:underline"
            onClick={() => go({ kind: 'newToken', groupId: group.id })}
          >
            Add the first one
          </button>
          , or set an existing token's group to {group.name}.
        </p>
      )}

      <Section title="Group">
        <div className={GRID}>
          <Field label="Name">
            <DraftInput value={group.name} maxLength={60} required onCommit={(name) => patch({ name })} />
          </Field>
          <Field label="Kind">
            <KindSelect value={group.kind} onChange={(kind) => patch({ kind })} />
          </Field>
          <Field label="Held by / led by">
            <DraftInput value={group.holder} maxLength={60} onCommit={(holder) => patch({ holder })} />
          </Field>
          <Field label="Faction">
            <DraftInput value={group.faction} maxLength={60} onCommit={(faction) => patch({ faction })} />
          </Field>
          <Field label="Wiki page">
            <DraftInput value={group.wikiPage} maxLength={300} onCommit={(wikiPage) => patch({ wikiPage })} />
          </Field>
          <Field label="Players see members">
            <Select
              value={group.playerVisibility ?? ''}
              onChange={(e) => patch({ playerVisibility: (e.target.value || null) as GroupVisibility | null })}
              title="Where players see this group's members on the map and in their Movers panel. A member you hide stays hidden; commanders always see their members."
            >
              <option value="">
                By kind (
                {GROUP_VISIBILITY_LABEL[
                  groupPlayerVisibility({ kind: group.kind, playerVisibility: null })
                ].toLowerCase()}
                )
              </option>
              {GROUP_VISIBILITIES.map((v) => (
                <option key={v} value={v}>
                  {GROUP_VISIBILITY_LABEL[v]}
                </option>
              ))}
            </Select>
          </Field>
          <label
            className="inline-flex items-center gap-1.5 text-sm text-ink-200 cursor-pointer"
            title="Members route along secret roads as if they were ordinary roads. Leave it off for any group the players command or can watch: its route would trace the hidden way for them. Applies the next time a member is routed."
          >
            <input
              type="checkbox"
              checked={group.secretRoads ?? false}
              onChange={(e) => patch({ secretRoads: e.target.checked })}
            />
            Knows the secret roads
          </label>
          <ControllersEditor
            controllers={group.controllers}
            onChange={(controllers) => patch({ controllers })}
          />
        </div>
      </Section>
    </div>
  );
}

function KindSelect({ value, onChange }: { value: GroupKind; onChange: (kind: GroupKind) => void }) {
  return (
    <Select value={value} onChange={(e) => onChange(e.target.value as GroupKind)}>
      {GROUP_KINDS.map((k) => (
        <option key={k} value={k}>
          {GROUP_KIND_LABEL[k]}
        </option>
      ))}
    </Select>
  );
}

const ORDER_KEYS = [
  { key: 'route', label: 'Route', hint: 'Plan a journey through waypoints, and patrol it' },
  { key: 'send', label: 'Send', hint: 'Send them to one destination' },
  { key: 'pace', label: 'Pace', hint: 'Change their travel pace' },
] as const;

/**
 * Which player characters may command the group's members, and how. A
 * character with no box ticked is dropped from the list.
 */
function ControllersEditor({
  controllers,
  onChange,
}: {
  controllers: GroupController[];
  onChange: (controllers: GroupController[]) => void;
}) {
  const characters = useSession((s) => s.state?.characters ?? []);
  const set = (characterId: string, key: (typeof ORDER_KEYS)[number]['key'], on: boolean) => {
    const prior = controllers.find((c) => c.characterId === characterId) ?? {
      characterId,
      route: false,
      send: false,
      pace: false,
    };
    const next = { ...prior, [key]: on };
    const rest = controllers.filter((c) => c.characterId !== characterId);
    onChange(next.route || next.send || next.pace ? [...rest, next] : rest);
  };
  return (
    <Field label="Players who command it" className="col-span-2">
      {characters.length === 0 ? (
        <p className="text-[0.6875rem] text-ink-400 italic">No characters in the campaign yet.</p>
      ) : (
        <div className="space-y-0.5">
          {characters.map((ch) => {
            const c = controllers.find((x) => x.characterId === ch.id);
            return (
              <div key={ch.id} className="flex items-center gap-3 text-xs">
                <span className="flex-1 truncate text-ink-200">{ch.name}</span>
                {ORDER_KEYS.map((o) => (
                  <label key={o.key} className="inline-flex items-center gap-1 cursor-pointer text-ink-300" title={o.hint}>
                    <input
                      type="checkbox"
                      checked={!!c?.[o.key]}
                      onChange={(e) => set(ch.id, o.key, e.target.checked)}
                    />
                    {o.label}
                  </label>
                ))}
              </div>
            );
          })}
        </div>
      )}
    </Field>
  );
}

// -- creating ----------------------------------------------------------------

/** Where a new token will land: the hex selected on the viewed map. */
function SpawnHex({ pickHex }: { pickHex: () => void }) {
  const hex = useUi((s) => s.selectedHex);
  const mapName = useSession(
    (s) => s.state?.maps.find((m) => m.id === s.state?.campaign.activeMapId)?.name ?? 'this map',
  );
  return (
    <div className="flex items-center gap-2 text-sm text-ink-200">
      <span>
        {mapName}, hex {hex ? `${hex.q},${hex.r}` : '0,0'}
      </span>
      <Button size="sm" onClick={pickHex}>
        📍 Pick on the map
      </Button>
    </div>
  );
}

function PartyDetail({ tokens, pickHex }: { tokens: Token[]; pickHex: () => void }) {
  const characters = useSession((s) => s.state?.characters ?? []);
  const mapId = useSession((s) => s.state?.campaign.activeMapId ?? null);
  const missing = characters.filter(
    (ch) => !tokens.some((t) => t.characterId === ch.id && t.mapId === mapId),
  );
  const place = (ch: Character) => {
    const at = useUi.getState().selectedHex ?? { q: 0, r: 0 };
    if (!mapId) return;
    send({
      kind: 'token.create',
      mapId,
      q: at.q,
      r: at.r,
      tokenKind: 'pc',
      characterId: ch.id,
      label: ch.name,
      color: ch.color,
      glyph: ch.glyph,
      playerVisible: true,
    });
  };
  return (
    <div>
      <p className="text-sm text-ink-400 mb-4">
        The player characters' tokens. Pick one on the left to edit it.
      </p>
      {missing.length > 0 ? (
        <Section title="Not on this map">
          <SpawnHex pickHex={pickHex} />
          <div className="flex flex-wrap gap-1.5 mt-2.5">
            {missing.map((ch) => (
              <Button key={ch.id} size="sm" onClick={() => place(ch)}>
                <span className="w-3 h-3 rounded-full" style={{ background: ch.color }} />
                Place {ch.name}
              </Button>
            ))}
          </div>
        </Section>
      ) : (
        characters.length > 0 && (
          <p className="text-sm text-ink-400">Every character has a token on this map.</p>
        )
      )}
    </div>
  );
}

function NewToken({
  groupId: initialGroup,
  groups,
  pickHex,
}: {
  groupId: string | null;
  groups: Retinue[];
  pickHex: () => void;
}) {
  const mapId = useSession((s) => s.state?.campaign.activeMapId ?? null);
  const [label, setLabel] = useState('');
  const [note, setNote] = useState('');
  const [visible, setVisible] = useState(true);
  const [groupId, setGroupId] = useState(initialGroup ?? '');
  const [added, setAdded] = useState<string | null>(null);
  const group = groups.find((g) => g.id === groupId) ?? null;

  const create = () => {
    const name = label.trim();
    if (!name || !mapId) return;
    const at = useUi.getState().selectedHex ?? { q: 0, r: 0 };
    send({
      kind: 'token.create',
      mapId,
      q: at.q,
      r: at.r,
      tokenKind: 'npc',
      characterId: null,
      label: name,
      color: group?.color ?? '#8d4a4a',
      glyph: '',
      playerVisible: visible,
      note: note.trim(),
      ...(group ? { retinueId: group.id, visibleThroughFog: true } : {}),
    });
    setAdded(`Added ${name}${group ? ` to ${group.name}` : ''}.`);
    setLabel('');
    setNote('');
  };

  return (
    <div>
      <h3 className="font-semibold text-ink-100 mb-3">New NPC or monster token</h3>
      <div className={GRID}>
        <Field label="Name">
          <Input
            value={label}
            autoFocus
            maxLength={60}
            placeholder={group ? 'Member name' : 'Green dragon'}
            onChange={(e) => setLabel(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && create()}
          />
        </Field>
        <Field label="Group">
          <Select value={groupId} onChange={(e) => setGroupId(e.target.value)}>
            <option value="">None</option>
            {groups.map((g) => (
              <option key={g.id} value={g.id}>
                {g.name}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Posting / orders (DM only)" className="sm:col-span-2">
          <Input
            value={note}
            maxLength={300}
            placeholder="Hold Boareskyr Bridge"
            onChange={(e) => setNote(e.target.value)}
          />
        </Field>
        <Field label="Where" className="sm:col-span-2">
          <SpawnHex pickHex={pickHex} />
        </Field>
      </div>
      <div className="flex items-center justify-between gap-3 mt-4">
        <Toggle checked={visible} onChange={setVisible} label="Visible to players" />
        <Button variant="primary" size="sm" onClick={create} disabled={!label.trim() || !mapId}>
          Add token
        </Button>
      </div>
      {added && <p className="text-xs text-brass-300 mt-2 text-right">{added}</p>}
    </div>
  );
}

function slugify(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 34);
}

/** Just enough to exist; the rest is set in the group's own editor, which opens next. */
function NewGroup({ groups, go }: { groups: Retinue[]; go: (view: TokenManagerView) => void }) {
  const [name, setName] = useState('');
  const [kind, setKind] = useState<GroupKind>('retinue');
  const create = () => {
    if (!name.trim()) return;
    const base = slugify(name) || 'group';
    let id = base;
    for (let i = 2; groups.some((g) => g.id === id); i++) id = `${base}-${i}`;
    send({
      kind: 'campaign.update',
      settings: {
        retinues: [
          ...groups,
          {
            id,
            name: name.trim(),
            kind,
            holder: '',
            faction: '',
            color: '#b08d57',
            icon: 'crests/eagle',
            glyph: '',
            travelMode: null,
            pace: null as TravelPace | null,
            wikiPage: name.trim(),
            playerVisibility: null,
            controllers: [],
            secretRoads: false,
            journey: null,
            onArrival: 'stay' as const,
            tally: { delivered: 0, deliveredCount: 0, lost: 0, lostCount: 0 },
            meetsParty: false,
            stealth: 0,
            passivePerception: 10,
          },
        ],
      },
    });
    go({ kind: 'group', id });
  };
  return (
    <div>
      <h3 className="font-semibold text-ink-100 mb-1">New group</h3>
      <p className="text-sm text-ink-400 mb-3">
        A retinue, an army, a cultist band, a pack of beasts: tokens that share a look and a way of
        travelling, and can be edited together.
      </p>
      <div className={GRID}>
        <Field label="Name">
          <Input
            value={name}
            autoFocus
            maxLength={60}
            placeholder="The Anvil"
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && create()}
          />
        </Field>
        <Field label="Kind">
          <KindSelect value={kind} onChange={setKind} />
        </Field>
      </div>
      <div className="flex justify-end mt-4">
        <Button variant="primary" size="sm" onClick={create} disabled={!name.trim()}>
          Create group
        </Button>
      </div>
    </div>
  );
}
