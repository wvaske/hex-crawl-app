import React, { useEffect, useState } from 'react';
import type { CustomTravelMode, Retinue, Token, TravelPace } from '@hexcrawl/shared';
import {
  PACE_LABEL,
  TRAVEL_PACES,
  convertHex,
  formatDuration,
  hexDistance,
  journeyMph,
  minutesPerHex,
  resolveTravelMode,
  travelModes,
} from '@hexcrawl/shared';
import { activeMap, useSession } from '../../stores/session.js';
import { initialCollapsedTokenGroups, persistCollapsedTokenGroups, useUi } from '../../stores/ui.js';
import { send } from '../../ws.js';
import { Button, EmptyNote, Section, Lbl, cx } from '../../ui/kit.js';
import { SendTokenButton } from '../SendTokenButton.js';
import { TravelToButton } from '../TravelToDialog.js';
import { STICKER_CATEGORIES, stickerUrl } from '../../stickers.js';

/**
 * Build → Tokens: the tokens on the viewed map, and the way into the token
 * manager, where tokens and groups are created and edited.
 */
export function TokensTab() {
  const state = useSession((s) => s.state);
  const map = activeMap(state);
  const selectedHex = useUi((s) => s.selectedHex);
  const setUi = useUi((s) => s.set);
  const draftingId = useUi((s) => s.routeDraft?.tokenId);
  const [collapsed, setCollapsed] = useState(initialCollapsedTokenGroups);
  useEffect(() => persistCollapsedTokenGroups(collapsed), [collapsed]);
  const toggle = (id: string) =>
    setCollapsed((ids) => (ids.includes(id) ? ids.filter((c) => c !== id) : [...ids, id]));
  // A route being drawn has its Done button on the token's row, so that row
  // stays in sight even when its group is folded away.
  const shown = (id: string, list: Token[]) =>
    collapsed.includes(id) ? list.filter((t) => t.id === draftingId) : list;

  if (!state || !map || !state.mapState) return <EmptyNote>No active map.</EmptyNote>;
  const tokens = state.mapState.tokens;
  const spawnAt = selectedHex ?? { q: 0, r: 0 };
  const retinues = state.campaign.settings.retinues;

  const charactersWithoutToken = state.characters.filter(
    (ch) => !tokens.some((t) => t.characterId === ch.id),
  );
  const groups = retinues
    .map((retinue) => ({ retinue, members: tokens.filter((t) => t.retinueId === retinue.id) }))
    .filter((g) => g.members.length > 0);
  const loose = tokens.filter((t) => !t.retinueId || !retinues.some((r) => r.id === t.retinueId));

  return (
    <div>
      <Button
        size="sm"
        variant="primary"
        className="w-full mb-3"
        onClick={() => setUi('tokenManager', { kind: 'party' })}
        title="Every token and group, on every map: create, edit, route, remove"
      >
        ♟️ Manage tokens
      </Button>

      {charactersWithoutToken.length > 0 && (
        <Section title="Party tokens">
          <p className="text-xs text-ink-400 mb-2">
            Drop a token for each character{selectedHex ? ` at hex ${spawnAt.q}, ${spawnAt.r}` : ' (select a hex first to choose where)'}
            .
          </p>
          <div className="space-y-1.5">
            {charactersWithoutToken.map((ch) => (
              <Button
                key={ch.id}
                size="sm"
                className="w-full justify-start"
                onClick={() =>
                  send({
                    kind: 'token.create',
                    mapId: map.id,
                    q: spawnAt.q,
                    r: spawnAt.r,
                    tokenKind: 'pc',
                    characterId: ch.id,
                    label: ch.name,
                    color: ch.color,
                    glyph: ch.glyph,
                    playerVisible: true,
                  })
                }
              >
                <span className="w-3.5 h-3.5 rounded-full inline-block" style={{ background: ch.color }} />
                Place {ch.name}
              </Button>
            ))}
          </div>
        </Section>
      )}

      <Section title="Tokens on this map">
        {tokens.length === 0 && <EmptyNote>None yet.</EmptyNote>}
        {/* With no groups there is nothing to tell the loose tokens apart from. */}
        {groups.length > 0 && loose.length > 0 && (
          <GroupHeading
            name="Ungrouped"
            count={loose.length}
            open={!collapsed.includes('loose')}
            onToggle={() => toggle('loose')}
          />
        )}
        <div className="space-y-1.5">
          {(groups.length > 0 ? shown('loose', loose) : loose).map((t) => (
            <TokenRow key={t.id} token={t} />
          ))}
        </div>
        {groups.map(({ retinue: rn, members }) => (
          <div key={rn.id} className="mt-3">
            <GroupHeading
              name={rn.name}
              retinue={rn}
              count={members.length}
              open={!collapsed.includes(rn.id)}
              onToggle={() => toggle(rn.id)}
            />
            <div className="space-y-1.5">
              {shown(rn.id, members).map((t) => (
                <TokenRow key={t.id} token={t} retinue={rn} />
              ))}
            </div>
          </div>
        ))}
      </Section>
    </div>
  );
}

/** Click to fold the group's tokens away; ✎ opens the group in the token manager. */
function GroupHeading({
  name,
  retinue,
  count,
  open,
  onToggle,
}: {
  name: string;
  retinue?: Retinue;
  count: number;
  open: boolean;
  onToggle: () => void;
}) {
  return (
    <div className="flex items-center gap-1 mb-1.5">
      <button
        className="flex-1 min-w-0 flex items-center gap-2 py-1 text-left text-ink-200 cursor-pointer hover:text-brass-300"
        aria-expanded={open}
        onClick={onToggle}
        title={open ? `Collapse ${name}` : `Expand ${name}`}
      >
        <span className="text-[0.625rem] text-ink-400 w-2 shrink-0">{open ? '▼' : '▶'}</span>
        {retinue && <Crest retinue={retinue} size="sm" />}
        <span className="text-xs font-semibold truncate">{name}</span>
        {retinue?.holder && <span className="text-[0.6875rem] text-ink-400 truncate">· {retinue.holder}</span>}
        <span className="text-[0.6875rem] text-ink-400 ml-auto shrink-0">{count}</span>
      </button>
      {retinue && (
        <button
          className="shrink-0 px-2 py-1 rounded text-sm cursor-pointer text-ink-400 hover:text-brass-300"
          onClick={() => useUi.getState().set('tokenManager', { kind: 'group', id: retinue.id })}
          title={`Edit ${name} and all its tokens`}
        >
          ✎<Lbl>Edit</Lbl>
        </button>
      )}
    </div>
  );
}

/** A retinue's crest on its colour — the same look the map token wears. */
export function Crest({ retinue, size }: { retinue: Pick<Retinue, 'color' | 'icon' | 'glyph'>; size: 'sm' | 'md' }) {
  const url = retinue.icon ? stickerUrl(retinue.icon) : undefined;
  const px = size === 'sm' ? 'w-5 h-5' : 'w-8 h-8';
  return (
    <span
      className={cx(px, 'rounded-full shrink-0 border border-white/30 inline-flex items-center justify-center overflow-hidden')}
      style={{ background: retinue.color }}
    >
      {url ? (
        <img src={url} alt="" className="w-[80%] h-[80%] object-contain" draggable={false} />
      ) : (
        <span className={size === 'sm' ? 'text-[0.625rem]' : 'text-sm'}>{retinue.glyph}</span>
      )}
    </span>
  );
}

export const CREST_OPTIONS = STICKER_CATEGORIES.filter((c) => c.id === 'crests' || c.id === 'objects' || c.id === 'places' || c.id === 'creatures')
  .flatMap((c) => c.stickers.map((s) => ({ id: s.id, name: `${c.label} · ${s.name}` })));

export function TokenRow({ token, retinue }: { token: Token; retinue?: Retinue }) {
  const focusToken = useUi((s) => s.focusToken);
  const selected = useUi((s) => s.selectedTokenId === token.id);
  const draft = useUi((s) => s.routeDraft);
  const state = useSession((s) => s.state);
  const map = activeMap(state);
  // The token manager shows the route bar itself while it is open.
  const managerOpen = useUi((s) => s.tokenManager !== null);
  const drafting = draft?.tokenId === token.id;
  const custom = state?.campaign.settings.customTravelModes ?? [];
  const mode = resolveTravelMode(token.travelMode ?? retinue?.travelMode ?? 'foot', custom);
  const pace: TravelPace = token.pace ?? retinue?.pace ?? 'normal';
  const perHex = map ? minutesPerHex(map.milesPerHex, journeyMph(mode, pace)) : 0;
  const routeMinutes = token.route.length
    ? Math.max(0, token.route.length * perHex - token.travelCredit)
    : 0;
  const hoursPerDay = state?.campaign.settings.npcTravelHoursPerDay ?? 8;
  const routeDays = routeMinutes > 0 ? routeMinutes / (hoursPerDay * 60) : 0;

  return (
    <div
      className={cx(
        'bg-ink-850 border rounded-md px-2 py-1.5',
        drafting ? 'border-brass-500' : selected ? 'border-brass-500/60 bg-brass-500/5' : 'border-ink-700',
      )}
    >
      <div className="flex items-center gap-2">
        {retinue ? (
          <Crest retinue={{ color: token.color, icon: token.icon, glyph: token.glyph || retinue.glyph }} size="sm" />
        ) : (
          <span
            className="w-4 h-4 rounded-full shrink-0 border border-white/30"
            style={{ background: token.color }}
          />
        )}
        <button
          className="text-sm text-ink-100 truncate flex-1 text-left cursor-pointer hover:text-brass-300"
          onClick={() => focusToken(token, { keepZoom: true })}
          title="Select this token and centre the map on it"
        >
          {token.label || '(unnamed)'}
          <span className="text-ink-400 text-xs ml-1.5">
            {token.q},{token.r}
          </span>
        </button>
        <input
          type="color"
          className="w-5 h-5 rounded cursor-pointer bg-transparent border-0"
          value={token.color}
          title="Token color"
          onChange={(e) =>
            send({ kind: 'token.update', tokenId: token.id, patch: { color: e.target.value } })
          }
        />
        <button
          className="text-xs text-ink-400 hover:text-ember-500 cursor-pointer"
          onClick={() => send({ kind: 'token.delete', tokenId: token.id })}
          title="Remove token"
        >
          ✕<Lbl>Remove</Lbl>
        </button>
      </div>
      {/* Actions on their own line: the name stays readable in a narrow panel. */}
      <div className="flex flex-wrap items-center gap-x-1 gap-y-0.5 mt-0.5 pl-6">
        <button
          className="shrink-0 px-2 py-1 mr-1.5 rounded text-sm cursor-pointer text-ink-400 hover:text-brass-300"
          title="Centre the map on this token and zoom in"
          onClick={() => focusToken(token)}
        >
          🔍<Lbl>Focus</Lbl>
        </button>
        <button
          className="shrink-0 px-2 py-1 mr-1.5 rounded text-sm cursor-pointer text-ink-400 hover:text-brass-300"
          title="Open this token in the token manager"
          onClick={() => useUi.getState().set('tokenManager', { kind: 'token', id: token.id })}
        >
          ✎<Lbl>Edit</Lbl>
        </button>
        <SendTokenButton tokenId={token.id} name={token.label || 'token'} />
        {token.kind === 'pc' && <TravelToButton tokenId={token.id} name={token.label || 'token'} />}
        {token.kind === 'npc' && <RouteButton token={token} drafting={drafting} />}
        <button
          className={`text-xs cursor-pointer whitespace-nowrap px-2 py-1 mr-1.5 ${token.partyId ? '' : 'opacity-35 grayscale'}`}
          title={
            token.partyId
              ? 'In the party — moves with the group. Click to detach.'
              : 'Solo — click to add to the party (party members move together).'
          }
          onClick={() =>
            send({
              kind: 'token.update',
              tokenId: token.id,
              patch: { partyId: token.partyId ? null : 'party' },
            })
          }
        >
          🧭<Lbl>{token.partyId ? 'Party' : 'Solo'}</Lbl>
        </button>
        {token.kind === 'npc' && (
          <button
            className="text-xs cursor-pointer px-2 py-1 mr-1.5"
            title={token.playerVisible ? 'Players see this — click to hide' : 'Hidden — click to reveal'}
            onClick={() =>
              send({ kind: 'token.update', tokenId: token.id, patch: { playerVisible: !token.playerVisible } })
            }
          >
            {token.playerVisible ? '👁️' : '🚫'}<Lbl>{token.playerVisible ? 'Shown' : 'Hidden'}</Lbl>
          </button>
        )}
      </div>
      {token.kind === 'npc' && (retinue || token.route.length > 0 || token.note) && (
        <div className="mt-0.5 pl-6 text-[0.6875rem] text-ink-400 flex flex-wrap items-center gap-x-3 gap-y-0.5">
          {token.note && <span className="text-ink-300 truncate max-w-full">{token.note}</span>}
          {token.route.length > 0 && (
            <span className="text-brass-300">
              {token.loop ? '↻ Patrol' : 'En route'} · {token.route.length} hex{token.route.length === 1 ? '' : 'es'} left
              {routeMinutes > 0 && ` · ≈ ${routeDays >= 1 ? `${routeDays.toFixed(1)} days` : formatDuration(routeMinutes)}`}
            </span>
          )}
          <TravelPicker
            mode={token.travelMode}
            pace={token.pace}
            inheritLabel={
              retinue
                ? `${resolveTravelMode(retinue.travelMode ?? 'foot', custom).label}, ${PACE_LABEL[retinue.pace ?? 'normal']} (retinue)`
                : 'On foot, Normal'
            }
            custom={custom}
            onChange={(patch) => send({ kind: 'token.update', tokenId: token.id, patch })}
          />
          {retinue && (
            <button
              className="cursor-pointer hover:text-brass-300"
              title={token.visibleThroughFog ? 'Shown to players wherever it stands — click to limit to visible hexes' : 'Shown only on hexes the party can see — click to show anywhere'}
              onClick={() =>
                send({ kind: 'token.update', tokenId: token.id, patch: { visibleThroughFog: !token.visibleThroughFog } })
              }
            >
              {token.visibleThroughFog ? 'Seen anywhere' : 'Seen in sight only'}
            </button>
          )}
        </div>
      )}
      {drafting && draft && !managerOpen && <RouteDraftBar token={token} waypoints={draft.waypoints} perHex={perHex} />}
    </div>
  );
}

/**
 * Plan an NPC's journey: arm route drafting (map clicks add waypoints), or
 * cancel a journey already under way.
 */
function RouteButton({ token, drafting }: { token: Token; drafting: boolean }) {
  const setUi = useUi((s) => s.set);
  if (drafting) return null;
  return (
    <>
      <button
        className="shrink-0 px-2 py-1 mr-1.5 rounded text-sm cursor-pointer text-ink-400 hover:text-brass-300"
        title={`Plan a route for ${token.label || 'this token'}: click waypoints on the map, then Done. It travels as the campaign clock runs.`}
        onClick={(e) => {
          e.stopPropagation();
          setUi('movingTokenId', null);
          setUi('routeDraft', { tokenId: token.id, waypoints: [] });
          useSession.getState().pushToast({
            kind: 'info',
            title: `Route ${token.label || 'token'}`,
            text: 'Click the map to add waypoints in order, then press Done. Esc cancels.',
          });
        }}
      >
        🛤️<Lbl>Route</Lbl>
      </button>
      {token.route.length > 0 && (
        <button
          className="shrink-0 px-2 py-1 mr-1.5 rounded text-sm cursor-pointer text-ink-400 hover:text-ember-500"
          title="Stop here: cancel the planned route"
          onClick={(e) => {
            e.stopPropagation();
            send({ kind: 'token.route', tokenId: token.id, waypoints: [] });
          }}
        >
          ⏹<Lbl>Halt</Lbl>
        </button>
      )}
    </>
  );
}

export function RouteDraftBar({
  token,
  waypoints,
  perHex,
  allowLoop = true,
}: {
  token: Token;
  waypoints: { q: number; r: number }[];
  perHex: number;
  allowLoop?: boolean;
}) {
  const setUi = useUi((s) => s.set);
  const groupId = useUi((s) => s.routeDraft?.groupId);
  const [loop, setLoop] = useState(token.loop);
  // Straight-line estimate; the server routes each leg through explored ground
  // when the map allows, so the real walk may be a little longer.
  let hexes = 0;
  let cur = { q: token.q, r: token.r };
  for (const wp of waypoints) {
    hexes += hexDistance(cur, wp);
    cur = wp;
  }
  return (
    <div className="mt-1.5 flex items-center gap-2 text-xs">
      <span className="text-brass-300 flex-1">
        {waypoints.length === 0
          ? 'Click the map to add waypoints…'
          : `${waypoints.length} waypoint${waypoints.length === 1 ? '' : 's'} · ≥ ${hexes} hex${hexes === 1 ? '' : 'es'}${perHex > 0 ? ` · ≈ ${formatDuration(hexes * perHex)} on the road` : ''}`}
      </span>
      {waypoints.length > 0 && (
        <Button
          size="sm"
          variant="ghost"
          onClick={() => setUi('routeDraft', { tokenId: token.id, groupId, waypoints: waypoints.slice(0, -1) })}
          title="Remove the last waypoint"
        >
          Undo
        </Button>
      )}
      {allowLoop && (
        <label className="inline-flex items-center gap-1 cursor-pointer" title="Patrol: at the last waypoint, route through them again">
          <input type="checkbox" checked={loop} onChange={(e) => setLoop(e.target.checked)} />
          Loop
        </label>
      )}
      <Button size="sm" variant="ghost" onClick={() => setUi('routeDraft', null)}>
        Cancel
      </Button>
      <Button
        size="sm"
        variant="primary"
        disabled={waypoints.length === 0}
        onClick={() => {
          // Waypoints are in the draft token's own map; members elsewhere
          // have them restated by the server.
          const { state, pushToast } = useSession.getState();
          let ids = [token.id];
          if (groupId && state) {
            const index = new Map(state.maps.map((m) => [m.id, m]));
            const members = state.movers.filter((m) => m.retinueId === groupId);
            const reachable = members.filter(
              (m) => m.mapId === token.mapId || convertHex(index, token.mapId, m.mapId, waypoints[0]!),
            );
            ids = reachable.map((m) => m.tokenId);
            const left = members.filter((m) => !reachable.includes(m));
            if (left.length > 0) {
              pushToast({
                kind: 'info',
                title: 'Not everyone can go',
                text: `${left.map((m) => m.label || '(unnamed)').join(', ')}: on a map that is not connected to this one.`,
              });
            }
          }
          for (const tokenId of ids) {
            send({ kind: 'token.route', tokenId, mapId: token.mapId, waypoints, loop: allowLoop && loop });
          }
          setUi('routeDraft', null);
        }}
      >
        Done
      </Button>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Travel mode + pace picker (tokens and retinues)
// ---------------------------------------------------------------------------

/**
 * Mode (built-in or campaign custom, or inherit) and pace (or inherit).
 * "Custom…" opens a small form that adds a campaign travel mode — defined
 * once, reusable by every mover and by the party clock.
 */
export function TravelPicker({
  mode,
  pace,
  inheritLabel,
  custom,
  onChange,
}: {
  mode: string | null;
  pace: TravelPace | null;
  /** What "inherit" resolves to, shown in the option. */
  inheritLabel: string;
  custom: CustomTravelMode[];
  onChange: (patch: { travelMode?: string | null; pace?: TravelPace | null }) => void;
}) {
  const [adding, setAdding] = useState(false);
  const [cName, setCName] = useState('');
  const [cMph, setCMph] = useState('5');
  const [cMedium, setCMedium] = useState<CustomTravelMode['medium']>('land');
  const modes = travelModes(custom);
  const addCustom = () => {
    const mph = Number(cMph);
    if (!cName.trim() || !Number.isFinite(mph) || mph <= 0) return;
    let id = cName.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'custom';
    while (modes.some((m) => m.id === id)) id = `${id}-${Math.floor(Math.random() * 100)}`;
    send({
      kind: 'campaign.update',
      settings: { customTravelModes: [...custom, { id, name: cName.trim(), mph, medium: cMedium }] },
    });
    onChange({ travelMode: id });
    setAdding(false);
    setCName('');
  };
  return (
    <span className="inline-flex flex-wrap items-center gap-1">
      <select
        className="bg-ink-900 border border-ink-600 rounded px-1 py-0 text-[0.6875rem] text-ink-100 cursor-pointer"
        value={adding ? '__custom' : (mode ?? '')}
        title="Travel mode: decides speed and what terrain the route may cross"
        onChange={(e) => {
          if (e.target.value === '__custom') setAdding(true);
          else {
            setAdding(false);
            onChange({ travelMode: e.target.value || null });
          }
        }}
      >
        <option value="">Inherit ({inheritLabel})</option>
        {modes.map((m) => (
          <option key={m.id} value={m.id}>
            {m.label} · {m.mph} mph
          </option>
        ))}
        <option value="__custom">Custom…</option>
      </select>
      <select
        className="bg-ink-900 border border-ink-600 rounded px-1 py-0 text-[0.6875rem] text-ink-100 cursor-pointer"
        value={pace ?? ''}
        title="Pace: fast ×4/3, normal, careful ×2/3"
        onChange={(e) => onChange({ pace: (e.target.value || null) as TravelPace | null })}
      >
        <option value="">Inherit pace</option>
        {TRAVEL_PACES.map((p) => (
          <option key={p} value={p}>
            {PACE_LABEL[p]}
          </option>
        ))}
      </select>
      {adding && (
        <span className="inline-flex items-center gap-1 w-full mt-1">
          <input
            className="flex-1 min-w-0 bg-ink-900 border border-ink-600 rounded px-1 py-0 text-[0.6875rem] text-ink-100"
            placeholder="Mode name (Griffon)"
            maxLength={60}
            value={cName}
            onChange={(e) => setCName(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && addCustom()}
          />
          <input
            type="number"
            min={0.1}
            max={500}
            step={0.5}
            className="w-12 bg-ink-900 border border-ink-600 rounded px-1 py-0 text-[0.6875rem] text-ink-100"
            value={cMph}
            title="Miles per hour at normal pace"
            onChange={(e) => setCMph(e.target.value)}
          />
          <span>mph</span>
          <select
            className="bg-ink-900 border border-ink-600 rounded px-1 py-0 text-[0.6875rem] text-ink-100 cursor-pointer"
            value={cMedium}
            title="Land cannot cross water; water only water and coast; air anything"
            onChange={(e) => setCMedium(e.target.value as CustomTravelMode['medium'])}
          >
            <option value="land">Land</option>
            <option value="water">Water</option>
            <option value="air">Air</option>
          </select>
          <Button size="sm" variant="primary" onClick={addCustom} disabled={!cName.trim()}>
            Add
          </Button>
          <Button size="sm" variant="ghost" onClick={() => setAdding(false)}>
            ✕
          </Button>
        </span>
      )}
    </span>
  );
}
