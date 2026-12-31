import React, { useState } from 'react';
import type { Gate, MoverSummary, Retinue, Token, TravelPace } from '@hexcrawl/shared';
import {
  GROUP_KIND_LABEL,
  GROUP_VISIBILITY_LABEL,
  PACE_LABEL,
  TRAVEL_PACES,
  contentCoversHex,
  formatCalendarClock,
  formatDuration,
  groupControlFor,
  groupPlayerVisibility,
  journeyMph,
  minutesPerHex,
  resolveTravelMode,
} from '@hexcrawl/shared';
import { activeMap, useSession } from '../../stores/session.js';
import { useUi } from '../../stores/ui.js';
import { send } from '../../ws.js';
import { showToken, viewMap } from '../../viewMap.js';
import { Button, EmptyNote, Section, cx, Lbl } from '../../ui/kit.js';
import { Crest, RouteDraftBar, TravelPicker } from './TokensTab.js';

/**
 * Movers (DM only): every NPC token on every map — retinue members, armies,
 * bands, roaming beasts — with where it stands, where it is going and how
 * long that takes. The token manager is where movers are created; this is where
 * they are run. Rows for the viewed map act directly; a row on another map
 * switches the view first.
 */
export function MoversTab() {
  const role = useSession((s) => s.role);
  return role === 'dm' ? <DmMoversTab /> : <PlayerMoversTab />;
}

function DmMoversTab() {
  const state = useSession((s) => s.state);
  const setUi = useUi((s) => s.set);
  const draft = useUi((s) => s.routeDraft);
  const [filter, setFilter] = useState<'all' | 'moving' | 'posted'>('all');
  if (!state) return null;
  const movers = state.movers.filter((m) =>
    filter === 'all' ? true : filter === 'moving' ? m.routeLeft > 0 : m.routeLeft === 0,
  );
  const groups = state.campaign.settings.retinues;
  const activeMapId = state.campaign.activeMapId;
  const custom = state.campaign.settings.customTravelModes;
  const hoursPerDay = state.campaign.settings.npcTravelHoursPerDay;
  const moving = state.movers.filter((m) => m.routeLeft > 0).length;

  const byGroup: { group: Retinue | null; rows: MoverSummary[] }[] = [
    ...groups.map((g) => ({ group: g, rows: movers.filter((m) => m.retinueId === g.id) })),
    { group: null, rows: movers.filter((m) => !m.retinueId || !groups.some((g) => g.id === m.retinueId)) },
    // A group with something on its tally stays listed after its last member
    // has delivered or been intercepted: that is when the total matters.
  ].filter((b) => b.rows.length > 0 || (b.group !== null && (b.group.tally.deliveredCount > 0 || b.group.tally.lostCount > 0)));

  return (
    <div>
      <div className="flex items-center gap-1 mb-3 text-xs">
        {(['all', 'moving', 'posted'] as const).map((f) => (
          <button
            key={f}
            onClick={() => setFilter(f)}
            className={cx(
              'px-2 py-0.5 rounded border cursor-pointer capitalize',
              filter === f
                ? 'border-brass-500 bg-brass-500/15 text-brass-300'
                : 'border-ink-700 hover:bg-ink-700 text-ink-300',
            )}
          >
            {f}
          </button>
        ))}
        <span className="ml-auto text-ink-400">
          {state.movers.length} mover{state.movers.length === 1 ? '' : 's'} · {moving} on the road
        </span>
        <Button size="sm" onClick={() => setUi('tokenManager', { kind: 'party' })} title="Every token and group, on every map, in one window">
          Manage tokens
        </Button>
      </div>
      {state.movers.length === 0 && byGroup.length === 0 && (
        <EmptyNote>
          No movers yet. Create NPC tokens with Manage tokens; give one a route and it travels as the
          campaign clock runs.
        </EmptyNote>
      )}
      {byGroup.map(({ group, rows }) => (
        <Section key={group?.id ?? '__loose'} title={group ? group.name : 'Ungrouped'}>
          {group && (
            <p className="text-[0.6875rem] text-ink-400 mb-1.5 flex items-center gap-2">
              <Crest retinue={group} size="sm" />
              {[GROUP_KIND_LABEL[group.kind], group.holder, group.faction].filter(Boolean).join(' · ')}
              <button
                className="ml-auto cursor-pointer hover:text-brass-300"
                onClick={() => setUi('tokenManager', { kind: 'group', id: group.id })}
                title={`Edit ${group.name} and all its tokens`}
              >
                ✎<Lbl>Edit</Lbl>
              </button>
            </p>
          )}
          {group && (group.onArrival === 'deliver' || group.tally.deliveredCount > 0 || group.tally.lostCount > 0) && (
            <p
              className="text-[0.6875rem] text-ink-300 mb-1.5"
              title="The group's tally (DM only). Correct it in the token manager."
            >
              📦 Tally: {group.tally.delivered.toLocaleString()} delivered in {group.tally.deliveredCount}
              {' · '}
              {group.tally.lost.toLocaleString()} lost in {group.tally.lostCount}
              {group.onArrival === 'deliver' && ' · delivers on arrival'}
            </p>
          )}
          {group && (
            <p className="text-[0.6875rem] text-ink-500 mb-1.5" title="Set on the group in the token manager">
              Players see: {GROUP_VISIBILITY_LABEL[groupPlayerVisibility(group)].toLowerCase()}
              {group.controllers.length > 0 &&
                ` · commanded by ${group.controllers
                  .map((c) => {
                    const name = state.characters.find((ch) => ch.id === c.characterId)?.name ?? '?';
                    const what = (['route', 'send', 'pace'] as const).filter((k) => c[k]).join('/');
                    return `${name} (${what})`;
                  })
                  .join(', ')}`}
            </p>
          )}
          <div className="space-y-1.5">
            {rows.map((m) => (
              <MoverRow
                key={m.tokenId}
                mover={m}
                group={group}
                onActiveMap={m.mapId === activeMapId}
                drafting={draft?.tokenId === m.tokenId}
                custom={custom}
                hoursPerDay={hoursPerDay}
                focus={() => showToken({ id: m.tokenId, mapId: m.mapId, q: m.q, r: m.r })}
              />
            ))}
          </div>
        </Section>
      ))}
    </div>
  );
}

function MoverRow({
  mover: m,
  group,
  onActiveMap,
  drafting,
  custom,
  hoursPerDay,
  focus,
}: {
  mover: MoverSummary;
  group: Retinue | null;
  onActiveMap: boolean;
  drafting: boolean;
  custom: Parameters<typeof TravelPicker>[0]['custom'];
  hoursPerDay: number;
  focus: () => void;
}) {
  const setUi = useUi((s) => s.set);
  const selected = useUi((s) => s.selectedTokenId === m.tokenId);
  const [note, setNote] = useState<string | null>(null);
  const [cadence, setCadence] = useState<string | null>(null);
  const days = m.etaMinutes !== null ? m.etaMinutes / (hoursPerDay * 60) : 0;
  const eta =
    m.etaMinutes === null ? null : days >= 1 ? `${days.toFixed(1)} days` : formatDuration(m.etaMinutes);
  // Which mode/pace the row's own values resolve to, for the picker's inherit label.
  const inherit = group
    ? `${resolveTravelMode(group.travelMode ?? 'foot', custom).label}, ${PACE_LABEL[group.pace ?? 'normal']} (group)`
    : 'On foot, Normal';
  const token = useSession((s) => s.state?.mapState?.tokens.find((t) => t.id === m.tokenId) ?? null);
  const map = useSession((s) => activeMap(s.state));
  const calendar = useSession((s) => s.state?.campaign.settings.calendar);
  const draft = useUi((s) => s.routeDraft);
  const managerOpen = useUi((s) => s.tokenManager !== null);

  return (
    <div
      className={cx(
        'bg-ink-850 border rounded-md px-2 py-1.5',
        drafting ? 'border-brass-500' : selected ? 'border-brass-500/60 bg-brass-500/5' : 'border-ink-700',
      )}
    >
      <div className="flex items-center gap-2">
        <Crest retinue={{ color: m.color, icon: m.icon, glyph: m.glyph || group?.glyph || '' }} size="sm" />
        <button
          className="text-sm text-ink-100 truncate flex-1 text-left cursor-pointer hover:text-brass-300"
          onClick={focus}
          title={onActiveMap ? 'Select and fly the map to it' : `On ${m.mapName}: switch map and fly to it`}
        >
          {m.label || '(unnamed)'}
          <span className="text-ink-400 text-xs ml-1.5">
            {m.where ?? `${m.q},${m.r}`}
            {!onActiveMap && ` · ${m.mapName}`}
          </span>
        </button>
        {!m.playerVisible && (
          <span className="text-[0.6875rem] text-ember-500" title="Hidden from players">
            hidden
          </span>
        )}
      </div>
      <div className="mt-0.5 pl-7 text-[0.6875rem] text-ink-400 flex flex-wrap items-center gap-x-3 gap-y-0.5">
        {m.routeLeft > 0 ? (
          <span className="text-brass-300">
            {m.loop ? '↻ Patrol' : 'En route'} · {m.routeLeft} hex{m.routeLeft === 1 ? '' : 'es'} left
            {eta ? ` · ≈ ${eta}` : ''}
          </span>
        ) : (
          <span>Posted</span>
        )}
        <span>
          {resolveTravelMode(m.travelMode, custom).label}, {PACE_LABEL[m.pace]} · {m.mph.toFixed(1).replace(/\.0$/, '')} mph
        </span>
        {m.encounterEveryMiles && <span>🎲 every {m.encounterEveryMiles} mi</span>}
        {m.layTracks && <span>👣 leaves tracks</span>}
        {m.withParty && <span className="text-brass-300" title="Shares a hex with a party member">with the party</span>}
        {m.presence && <span title="Presence content travelling with it">👁 {m.presence}</span>}
        {m.cargo && (m.cargo.label || m.cargo.value > 0) && (
          <span title="Cargo (DM only)">
            📦 {m.cargo.label || 'cargo'}
            {m.cargo.value > 0 && ` (${m.cargo.value.toLocaleString()})`}
          </span>
        )}
        {m.lastMet && (
          <span title="The last time it and the party shared a hex (DM only). Not reported again for a day after.">
            ⚔️ met the party at {m.lastMet.q},{m.lastMet.r} · {formatCalendarClock(m.lastMet.at, calendar)}
            {m.lastMet.surprise !== 'neither' &&
              ` · ${m.lastMet.surprise === 'both' ? 'both' : m.lastMet.surprise === 'party' ? 'party' : 'it was'} surprised`}
          </span>
        )}
      </div>
      <div className="mt-0.5 pl-7 flex flex-wrap items-center gap-x-1 gap-y-0.5">
        {!drafting && (
          <button
            className="px-2 py-1 mr-1.5 rounded text-sm cursor-pointer text-ink-400 hover:text-brass-300"
            title={`Plan a route for ${m.label}: click waypoints on the map, then Done.`}
            onClick={() => {
              if (!onActiveMap) viewMap(m.mapId);
              setUi('movingTokenId', null);
              setUi('routeDraft', { tokenId: m.tokenId, waypoints: [] });
              useSession.getState().pushToast({
                kind: 'info',
                title: `Route ${m.label}`,
                text: 'Click the map to add waypoints in order, then press Done. Esc cancels.',
              });
            }}
          >
            🛤️<Lbl>Route</Lbl>
          </button>
        )}
        {m.routeLeft > 0 && (
          <button
            className="px-2 py-1 mr-1.5 rounded text-sm cursor-pointer text-ink-400 hover:text-ember-500"
            title="Stop here: cancel the planned route"
            onClick={() => send({ kind: 'token.route', tokenId: m.tokenId, waypoints: [] })}
          >
            ⏹<Lbl>Halt</Lbl>
          </button>
        )}
        <button
          className={cx('px-2 py-1 mr-1.5 rounded text-sm cursor-pointer', m.loop ? 'text-brass-300' : 'text-ink-400 hover:text-brass-300')}
          title={m.loop ? 'Patrolling: routes through its waypoints again at the end. Click to stop after this pass.' : 'Patrol: route through the waypoints again at the end'}
          onClick={() => send({ kind: 'token.update', tokenId: m.tokenId, patch: { loop: !m.loop } })}
        >
          ↻<Lbl>{m.loop ? 'Looping' : 'Loop'}</Lbl>
        </button>
        <button
          className="px-2 py-1 mr-1.5 rounded text-sm cursor-pointer text-ink-400 hover:text-brass-300"
          title={m.playerVisible ? 'Players see this — click to hide' : 'Hidden — click to reveal'}
          onClick={() => send({ kind: 'token.update', tokenId: m.tokenId, patch: { playerVisible: !m.playerVisible } })}
        >
          {m.playerVisible ? '👁️' : '🚫'}<Lbl>{m.playerVisible ? 'Shown' : 'Hidden'}</Lbl>
        </button>
        <button
          className="px-2 py-1 mr-1.5 rounded text-sm cursor-pointer text-ink-400 hover:text-ember-500"
          title={`Intercepted: take ${m.label || 'it'} off the map and count its cargo as lost on its group's tally. Undoable.`}
          onClick={() => {
            if (!confirm(`Intercept ${m.label || 'this mover'}? It leaves the map and its cargo counts as lost.`)) return;
            send({ kind: 'token.intercept', tokenId: m.tokenId });
          }}
        >
          ⚔️<Lbl>Intercepted</Lbl>
        </button>
      </div>
      <div className="mt-0.5 pl-7 text-[0.6875rem] text-ink-400 flex flex-wrap items-center gap-x-3 gap-y-1">
        {token ? (
          <TravelPicker
            mode={token.travelMode}
            pace={token.pace}
            inheritLabel={inherit}
            custom={custom}
            onChange={(patch) => send({ kind: 'token.update', tokenId: m.tokenId, patch })}
          />
        ) : (
          <span className="italic">Mode and pace: open its map to change</span>
        )}
        <label className="inline-flex items-center gap-1" title="Roll on the terrain's encounter table every this many miles of travel (blank = never)">
          <span>🎲 every</span>
          <input
            type="number"
            min={1}
            max={10000}
            step={1}
            className="w-14 bg-ink-900 border border-ink-600 rounded px-1 py-0 text-[0.6875rem] text-ink-100"
            value={cadence ?? (m.encounterEveryMiles ?? '')}
            placeholder="never"
            onChange={(e) => setCadence(e.target.value)}
            onBlur={() => {
              if (cadence === null) return;
              const v = cadence === '' ? null : Number(cadence);
              if (v === null || (Number.isFinite(v) && v > 0)) {
                send({ kind: 'token.update', tokenId: m.tokenId, patch: { encounterEveryMiles: v } });
              }
              setCadence(null);
            }}
          />
          <span>mi</span>
        </label>
      </div>
      {token && <TracksControls token={token} />}
      {token && <PresenceControls token={token} />}
      <ReportControls mover={m} token={token} />
      <div className="mt-0.5 pl-7">
        <input
          className="w-full bg-transparent border-b border-transparent focus:border-ink-600 px-0 py-0 text-[0.6875rem] text-ink-300 placeholder:text-ink-500"
          placeholder="Posting / orders…"
          maxLength={300}
          value={note ?? m.note}
          onChange={(e) => setNote(e.target.value)}
          onBlur={() => {
            if (note !== null && note !== m.note) {
              send({ kind: 'token.update', tokenId: m.tokenId, patch: { note } });
            }
            setNote(null);
          }}
        />
      </div>
      {drafting && token && draft && !managerOpen && (
        <RouteDraftBar
          token={token}
          waypoints={draft.waypoints}
          perHex={map ? minutesPerHex(map.milesPerHex, journeyMph(resolveTravelMode(m.travelMode, custom), m.pace)) : 0}
        />
      )}
      {drafting && !token && (
        <div className="mt-1 text-[0.6875rem] text-brass-300">Switching to {m.mapName}…</div>
      )}
    </div>
  );
}

export type TracksPatch = Partial<
  Pick<Token, 'layTracks' | 'tracksGate' | 'tracksDcPerDay' | 'tracksExpireDays'>
>;

const TRACK_SKILLS = ['survival', 'perception', 'investigation', 'nature'] as const;

/**
 * Tracks: whether the mover leaves a trail, how hard a fresh sign is to
 * notice, how fast it fades (DC per day) and when it is gone.
 */
export function TracksControls({
  token,
  onPatch,
}: {
  token: Token;
  /** Where edits go; by default to the token itself. */
  onPatch?: (patch: TracksPatch) => void;
}) {
  const gate = token.tracksGate;
  const skillGate = gate.kind === 'skill' ? gate : null;
  const patch = onPatch ?? ((p: TracksPatch) => send({ kind: 'token.update', tokenId: token.id, patch: p }));
  const setGate = (g: Gate) => patch({ tracksGate: g });
  return (
    <div className="mt-0.5 pl-7 text-[0.6875rem] text-ink-400 flex flex-wrap items-center gap-x-2 gap-y-1">
      <label className="inline-flex items-center gap-1 cursor-pointer" title="Lay a tracks trail behind it as it travels; characters find the cells with the gate below">
        <input type="checkbox" checked={token.layTracks} onChange={(e) => patch({ layTracks: e.target.checked })} />
        👣 Tracks
      </label>
      {token.layTracks && (
        <>
          <select
            className="bg-ink-900 border border-ink-600 rounded px-1 py-0 text-[0.6875rem] text-ink-100 cursor-pointer capitalize"
            value={skillGate ? skillGate.skill : 'auto'}
            title="How a fresh sign is noticed: obvious, or a passive skill DC"
            onChange={(e) =>
              setGate(
                e.target.value === 'auto'
                  ? { kind: 'auto' }
                  : { kind: 'skill', skill: e.target.value, dc: skillGate?.dc ?? 12, maxDistance: 0, mode: 'passive' },
              )
            }
          >
            <option value="auto">Obvious</option>
            {TRACK_SKILLS.map((sk) => (
              <option key={sk} value={sk}>
                {sk} DC
              </option>
            ))}
          </select>
          {skillGate && (
            <input
              type="number"
              min={1}
              max={40}
              className="w-11 bg-ink-900 border border-ink-600 rounded px-1 py-0 text-[0.6875rem] text-ink-100"
              value={skillGate.dc}
              title="DC when fresh"
              onChange={(e) => {
                const v = Math.round(Number(e.target.value));
                if (v >= 1 && v <= 40) setGate({ ...skillGate, dc: v });
              }}
            />
          )}
          {skillGate && (
            <label className="inline-flex items-center gap-1" title="DC added per day of age">
              +<input
                type="number"
                min={0}
                max={30}
                className="w-10 bg-ink-900 border border-ink-600 rounded px-1 py-0 text-[0.6875rem] text-ink-100"
                value={token.tracksDcPerDay}
                onChange={(e) => {
                  const v = Number(e.target.value);
                  if (v >= 0 && v <= 30) patch({ tracksDcPerDay: v });
                }}
              />/day
            </label>
          )}
          <label className="inline-flex items-center gap-1" title="Days until a sign is gone">
            gone after
            <input
              type="number"
              min={0.5}
              max={365}
              step={0.5}
              className="w-12 bg-ink-900 border border-ink-600 rounded px-1 py-0 text-[0.6875rem] text-ink-100"
              value={token.tracksExpireDays}
              onChange={(e) => {
                const v = Number(e.target.value);
                if (v >= 0.1 && v <= 365) patch({ tracksExpireDays: v });
              }}
            />
            d
          </label>
        </>
      )}
    </div>
  );
}

/**
 * Presence: a content item on this map that travels with the mover. Its
 * clues (with their distance gates and direction/distance indicators) are
 * how the party senses the thing before they see it.
 */
export function PresenceControls({ token }: { token: Token }) {
  const contents = useSession((s) => s.state?.mapState?.contents ?? []);
  const setUi = useUi((s) => s.set);
  const options = contents.filter((c): c is Extract<typeof c, { clues: unknown }> => 'clues' in c);
  return (
    <div className="mt-0.5 pl-7 text-[0.6875rem] text-ink-400 flex flex-wrap items-center gap-x-2 gap-y-1">
      <span title="A content item whose clues travel with the mover (smoke on the horizon, a dust cloud)">👁 Presence</span>
      <select
        className="bg-ink-900 border border-ink-600 rounded px-1 py-0 text-[0.6875rem] text-ink-100 cursor-pointer max-w-[12rem]"
        value={token.contentId ?? ''}
        onChange={(e) => {
          const id = e.target.value || null;
          send({ kind: 'token.update', tokenId: token.id, patch: { contentId: id } });
          // Bring it to the mover right away; from here it follows.
          if (id) send({ kind: 'content.move', contentId: id, q: token.q, r: token.r });
        }}
      >
        <option value="">None</option>
        {options.map((c) => (
          <option key={c.id} value={c.id}>
            {c.title}
          </option>
        ))}
      </select>
      {token.contentId && (
        <button
          className="cursor-pointer hover:text-brass-300"
          title="Edit the presence content: its clues and how far away they can be sensed"
          onClick={() => setUi('editingContentId', token.contentId)}
        >
          ✎ clues
        </button>
      )}
      {!token.contentId && (
        <button
          className="cursor-pointer hover:text-brass-300"
          title="Create a content item on this hex to attach (give it clues with distance gates)"
          onClick={() => setUi('contentDialogHex', { q: token.q, r: token.r })}
        >
          + new
        </button>
      )}
    </div>
  );
}

/**
 * Observation and reports: a mover that observes keeps a journal of hexes
 * passed and clues its passive score opened. Nothing reaches the party until
 * the DM delivers it — the fiction decides when a report can arrive (the
 * mover is back with the party, with its leader, in a held settlement) —
 * and a mover that dies on the road takes its report with it.
 */
export function ReportControls({ mover: m, token }: { mover: MoverSummary; token: Token | null }) {
  const [score, setScore] = useState<string | null>(null);
  const pending = m.journalHexes + m.journalClues;
  const patch = (p: Record<string, unknown>) => send({ kind: 'token.update', tokenId: m.tokenId, patch: p as never });
  return (
    <div className="mt-0.5 pl-7 text-[0.6875rem] text-ink-400 flex flex-wrap items-center gap-x-2 gap-y-1">
      <label className="inline-flex items-center gap-1 cursor-pointer" title="Keep a journal of hexes passed and clues noticed; the party learns it when the report is delivered">
        <input type="checkbox" checked={m.observe} onChange={(e) => patch({ observe: e.target.checked })} />
        🔭 Observes
      </label>
      {m.observe && (
        <label className="inline-flex items-center gap-1" title="Passive score used for every skill gate it meets (10 = untrained, 14 = keen eyes)">
          passive
          <input
            type="number"
            min={1}
            max={40}
            className="w-11 bg-ink-900 border border-ink-600 rounded px-1 py-0 text-[0.6875rem] text-ink-100"
            value={score ?? m.observation}
            onChange={(e) => setScore(e.target.value)}
            onBlur={() => {
              if (score === null) return;
              const v = Math.round(Number(score));
              if (v >= 1 && v <= 40 && v !== m.observation) patch({ observation: v });
              setScore(null);
            }}
          />
        </label>
      )}
      {pending > 0 && (
        <>
          <span className="text-ink-300">
            📜 {m.journalHexes} hex{m.journalHexes === 1 ? '' : 'es'}, {m.journalClues} sighting{m.journalClues === 1 ? '' : 's'} unreported
          </span>
          <button
            className="px-1.5 py-0 rounded border border-brass-500/60 text-brass-300 hover:bg-brass-500/15 cursor-pointer"
            title={
              m.withParty
                ? 'Hand the report over: scouted hexes become explored, sightings become discoveries'
                : 'Deliver the report (it is not with the party — a message, a leader, a held settlement)'
            }
            onClick={() => send({ kind: 'token.report', tokenId: m.tokenId })}
          >
            Deliver
          </button>
          <button
            className="px-1.5 py-0 rounded border border-ink-600 hover:text-ember-500 cursor-pointer"
            title="The report never arrives: clear the journal"
            onClick={() => send({ kind: 'token.report', tokenId: m.tokenId, discard: true })}
          >
            Lost
          </button>
        </>
      )}
      {token && token.journal.some((j) => j.kind === 'clue') && (
        <details className="w-full">
          <summary className="cursor-pointer text-ink-400 hover:text-ink-200">what it has seen</summary>
          <ul className="mt-0.5 space-y-0.5 pl-3">
            {token.journal
              .filter((j) => j.kind === 'clue')
              .map((j, i) => (
                <li key={`${j.clueId}-${i}`} className="text-ink-300">
                  <span className="text-ink-400">{j.contentTitle}:</span> {j.text}
                </li>
              ))}
          </ul>
        </details>
      )}
    </div>
  );
}

/**
 * Movers (players): the groups the party can see — retinues by default —
 * and, for a group the DM lets your character command, its orders: plan a
 * route, send it to one place, halt it, change its pace.
 */
function PlayerMoversTab() {
  const state = useSession((s) => s.state);
  const characterId = useSession(
    (s) => s.viewingAs?.characterId ?? s.state?.seats.find((x) => x.id === s.seatId)?.characterId ?? null,
  );
  const focusToken = useUi((s) => s.focusToken);
  const draft = useUi((s) => s.routeDraft);
  if (!state) return null;
  const groups = state.campaign.settings.retinues;
  const activeMapId = state.campaign.activeMapId;
  const byGroup: { group: Retinue | null; rows: MoverSummary[] }[] = [
    ...groups.map((g) => ({ group: g, rows: state.movers.filter((m) => m.retinueId === g.id) })),
    { group: null, rows: state.movers.filter((m) => !m.retinueId || !groups.some((g) => g.id === m.retinueId)) },
  ].filter((b) => b.rows.length > 0);

  if (state.movers.length === 0) {
    return <EmptyNote>No one on the move that you know of.</EmptyNote>;
  }
  return (
    <div>
      {byGroup.map(({ group, rows }) => {
        const orders = group ? groupControlFor(group, characterId) : null;
        return (
          <Section key={group?.id ?? '__loose'} title={group ? group.name : 'Others'}>
            {group && (
              <p className="text-[0.6875rem] text-ink-400 mb-1.5 flex items-center gap-2">
                <Crest retinue={group} size="sm" />
                {[GROUP_KIND_LABEL[group.kind], group.holder, group.faction].filter(Boolean).join(' · ')}
                {orders && <span className="text-brass-300">· yours to command</span>}
              </p>
            )}
            <div className="space-y-1.5">
              {rows.map((m) => (
                <PlayerMoverRow
                  key={m.tokenId}
                  mover={m}
                  group={group}
                  orders={orders}
                  onActiveMap={m.mapId === activeMapId}
                  drafting={draft?.tokenId === m.tokenId}
                  focus={() => {
                    if (m.mapId !== activeMapId) viewMap(m.mapId);
                    focusToken({ id: m.tokenId, q: m.q, r: m.r });
                    useUi.getState().set('openPanel', 'information');
                  }}
                />
              ))}
            </div>
          </Section>
        );
      })}
    </div>
  );
}

function PlayerMoverRow({
  mover: m,
  group,
  orders,
  onActiveMap,
  drafting,
  focus,
}: {
  mover: MoverSummary;
  group: Retinue | null;
  orders: ReturnType<typeof groupControlFor>;
  onActiveMap: boolean;
  drafting: boolean;
  focus: () => void;
}) {
  const setUi = useUi((s) => s.set);
  const state = useSession((s) => s.state);
  const token = useSession((s) => s.state?.mapState?.tokens.find((t) => t.id === m.tokenId) ?? null);
  const map = useSession((s) => activeMap(s.state));
  const draft = useUi((s) => s.routeDraft);
  const custom = state?.campaign.settings.customTravelModes ?? [];
  const hoursPerDay = state?.campaign.settings.npcTravelHoursPerDay ?? 8;
  // Name the hex from what this player knows of the map (never the DM's titles).
  const where = onActiveMap
    ? (state?.mapState?.contents.find((c) => contentCoversHex(c, m))?.title ?? null)
    : null;
  const days = m.etaMinutes !== null ? m.etaMinutes / (hoursPerDay * 60) : 0;
  const eta =
    m.etaMinutes === null ? null : days >= 1 ? `${days.toFixed(1)} days` : formatDuration(m.etaMinutes);
  const arm = (sendOnly: boolean) => {
    if (!onActiveMap) viewMap(m.mapId);
    setUi('movingTokenId', null);
    setUi('routeDraft', { tokenId: m.tokenId, waypoints: [], send: sendOnly });
    useSession.getState().pushToast({
      kind: 'info',
      title: sendOnly ? `Send ${m.label}` : `Route ${m.label}`,
      text: sendOnly
        ? 'Click the destination hex on the map. Esc cancels.'
        : 'Click the map to add waypoints in order, then press Done. Esc cancels.',
    });
  };
  const btn = 'px-2 py-1 mr-1.5 rounded text-sm cursor-pointer text-ink-400';

  return (
    <div className={cx('bg-ink-850 border rounded-md px-2 py-1.5', drafting ? 'border-brass-500' : 'border-ink-700')}>
      <div className="flex items-center gap-2">
        <Crest retinue={{ color: m.color, icon: m.icon, glyph: m.glyph || group?.glyph || '' }} size="sm" />
        <button
          className="text-sm text-ink-100 truncate flex-1 text-left cursor-pointer hover:text-brass-300"
          onClick={focus}
          title={onActiveMap ? 'Fly the map to it' : `On ${m.mapName}: switch map and fly to it`}
        >
          {m.label || '(unnamed)'}
          <span className="text-ink-400 text-xs ml-1.5">
            {where ?? `${m.q},${m.r}`}
            {!onActiveMap && ` · ${m.mapName}`}
          </span>
        </button>
        {m.withParty && (
          <span className="text-[0.6875rem] text-brass-300" title="Shares a hex with a party member">
            with you
          </span>
        )}
      </div>
      <div className="mt-0.5 pl-7 text-[0.6875rem] text-ink-400 flex flex-wrap items-center gap-x-3 gap-y-0.5">
        {orders &&
          (m.routeLeft > 0 ? (
            <span className="text-brass-300">
              {m.loop ? '↻ Patrol' : 'En route'} · {m.routeLeft} hex{m.routeLeft === 1 ? '' : 'es'} left
              {eta ? ` · ≈ ${eta}` : ''}
            </span>
          ) : (
            <span>Holding</span>
          ))}
        <span>
          {resolveTravelMode(m.travelMode, custom).label}, {PACE_LABEL[m.pace]}
        </span>
      </div>
      {orders && !drafting && (
        <div className="mt-0.5 pl-7 flex flex-wrap items-center gap-x-1 gap-y-0.5">
          {orders.route && (
            <button className={cx(btn, 'hover:text-brass-300')} title="Plan a route: click waypoints on the map, then Done" onClick={() => arm(false)}>
              🛤️<Lbl>Route</Lbl>
            </button>
          )}
          {orders.send && (
            <button className={cx(btn, 'hover:text-brass-300')} title="Send them somewhere: click the destination hex" onClick={() => arm(true)}>
              🎯<Lbl>Send</Lbl>
            </button>
          )}
          {(orders.route || orders.send) && m.routeLeft > 0 && (
            <button
              className={cx(btn, 'hover:text-ember-500')}
              title="Stop where they stand"
              onClick={() => send({ kind: 'token.route', tokenId: m.tokenId, waypoints: [] })}
            >
              ⏹<Lbl>Halt</Lbl>
            </button>
          )}
          {orders.route && m.routeLeft > 0 && (
            <button
              className={cx(btn, m.loop ? 'text-brass-300' : 'hover:text-brass-300')}
              title={m.loop ? 'Patrolling: click to stop after this pass' : 'Patrol: route through the waypoints again at the end'}
              onClick={() => send({ kind: 'token.update', tokenId: m.tokenId, patch: { loop: !m.loop } })}
            >
              ↻<Lbl>{m.loop ? 'Looping' : 'Loop'}</Lbl>
            </button>
          )}
          {orders.pace && (
            <label className="inline-flex items-center gap-1 text-[0.6875rem] text-ink-400" title="Travel pace">
              <span>Pace</span>
              <select
                className="bg-ink-900 border border-ink-600 rounded px-1 py-0 text-[0.6875rem] text-ink-100 cursor-pointer"
                value={token ? (token.pace ?? '') : m.pace}
                onChange={(e) =>
                  send({
                    kind: 'token.update',
                    tokenId: m.tokenId,
                    patch: { pace: (e.target.value || null) as TravelPace | null },
                  })
                }
              >
                <option value="">Group's ({PACE_LABEL[group?.pace ?? 'normal']})</option>
                {TRAVEL_PACES.map((p) => (
                  <option key={p} value={p}>
                    {PACE_LABEL[p]}
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>
      )}
      {drafting && token && draft && !draft.send && (
        <RouteDraftBar
          token={token}
          waypoints={draft.waypoints}
          allowLoop={!!orders?.route}
          perHex={map ? minutesPerHex(map.milesPerHex, journeyMph(resolveTravelMode(m.travelMode, custom), m.pace)) : 0}
        />
      )}
      {drafting && draft?.send && (
        <div className="mt-1 pl-7 flex items-center gap-2 text-[0.6875rem] text-brass-300">
          <span className="flex-1">Click the destination hex…</span>
          <Button size="sm" variant="ghost" onClick={() => setUi('routeDraft', null)}>
            Cancel
          </Button>
        </div>
      )}
      {drafting && !token && <div className="mt-1 text-[0.6875rem] text-brass-300">Switching to {m.mapName}…</div>}
    </div>
  );
}
