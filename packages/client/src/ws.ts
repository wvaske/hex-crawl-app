import type { ClientCommand, CommandInput, ServerMessage } from '@hexcrawl/shared';
import { ServerMessageSchema, withDirection, withDistance } from '@hexcrawl/shared';
import { useSession } from './stores/session.js';
import { useUi } from './stores/ui.js';
import { emitPluginChanged } from './plugins/events.js';

let socket: WebSocket | null = null;
let campaignId: string | null = null;
let reconnectAttempt = 0;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let commandCounter = 1;
let intentionallyClosed = false;
const queue: string[] = [];
/** The map this tab pinned (null = follow the party map); sent again on reconnect. */
let viewedMapId: string | null = null;

export function connectWs(id: string, mapId: string | null = null): void {
  campaignId = id;
  viewedMapId = mapId;
  intentionallyClosed = false;
  open();
}

export function disconnectWs(): void {
  intentionallyClosed = true;
  if (reconnectTimer) clearTimeout(reconnectTimer);
  socket?.close();
  socket = null;
}

function open(): void {
  if (!campaignId) return;
  useSession.getState().setStatus('connecting');
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const pinned = viewedMapId ? `&map=${encodeURIComponent(viewedMapId)}` : '';
  const ws = new WebSocket(`${proto}://${location.host}/ws?campaign=${campaignId}${pinned}`);
  socket = ws;

  ws.onopen = () => {
    reconnectAttempt = 0;
    useSession.getState().setStatus('open');
    while (queue.length) ws.send(queue.shift()!);
  };

  ws.onmessage = (event) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(String(event.data));
    } catch {
      return;
    }
    const result = ServerMessageSchema.safeParse(parsed);
    if (!result.success) {
      console.warn('Unrecognized server message', result.error, parsed);
      return;
    }
    handleMessage(result.data);
  };

  ws.onclose = () => {
    if (socket !== ws) return;
    socket = null;
    useSession.getState().setStatus('closed');
    if (!intentionallyClosed) scheduleReconnect();
  };
  ws.onerror = () => ws.close();
}

function scheduleReconnect(): void {
  const delay = Math.min(500 * 2 ** reconnectAttempt, 8000) + Math.random() * 400;
  reconnectAttempt++;
  reconnectTimer = setTimeout(open, delay);
}

function handleMessage(msg: ServerMessage): void {
  const session = useSession.getState();
  switch (msg.type) {
    case 'snapshot': {
      session.applySnapshot(msg.seatId, msg.role, msg.state, msg.viewingAs ?? null);
      // A pinned map that no longer exists (deleted, or a stale ?map= link)
      // falls back to following the party.
      const pinnedId = useUi.getState().viewedMapId;
      if (pinnedId && !msg.state.maps.some((m) => m.id === pinnedId)) {
        useUi.getState().set('viewedMapId', null);
      }
      break;
    }
    case 'ack':
      break;
    case 'error':
      session.pushToast({ kind: 'error', title: 'Rejected', text: msg.message });
      break;
    case 'presence':
      break;
    case 'event':
      if (msg.kind === 'discovery.new') {
        const mine = msg.discovery.characterId === currentCharacterId();
        session.pushToast({
          kind: 'discovery',
          title: mine ? 'You notice something…' : `${msg.characterName} noticed something`,
          text: withDistance(withDirection(msg.clueText, msg.discovery.direction), msg.discovery.distance),
        });
      } else if (msg.kind === 'log.appended' && msg.entry.kind === 'narration') {
        session.pushToast({ kind: 'narration', title: 'The DM narrates', text: msg.entry.text });
      } else if (msg.kind === 'log.appended' && msg.entry.kind === 'share') {
        session.pushToast({ kind: 'discovery', title: 'Clue shared', text: msg.entry.text });
      } else if (msg.kind === 'log.appended' && msg.entry.kind === 'check') {
        session.pushToast({ kind: 'info', title: 'Skill check', text: msg.entry.text });
      } else if (msg.kind === 'log.appended' && msg.entry.kind === 'travel' && msg.entry.data?.stoppedBy) {
        // A journey cut short (encounter, nightfall): the token did not land
        // where it was dragged, and the party should know why (#127/#130).
        session.pushToast({ kind: 'info', title: 'Travel interrupted', text: msg.entry.text });
      } else if (msg.kind === 'log.appended' && msg.entry.kind === 'undo') {
        session.pushToast({ kind: 'info', title: 'Undone', text: msg.entry.text });
      } else if (msg.kind === 'log.appended' && msg.entry.kind === 'encounter' && msg.entry.data?.meeting) {
        // The party and a mover in the same hex at the same moment (#199).
        // DM only; the line already says who is surprised.
        session.pushToast({ kind: 'discovery', title: '⚔️ Paths cross', text: msg.entry.text });
      } else if (msg.kind === 'log.appended' && msg.entry.kind === 'encounter') {
        const triggered = msg.entry.data?.triggered !== false;
        // The DM runs a triggered encounter from a dialog instead of a toast:
        // full rolls, the result, and a narrate box (auto checks included).
        if (triggered && session.role === 'dm') {
          useUi.getState().set('encounterDialogEntry', msg.entry);
        } else {
          session.pushToast({
            kind: triggered ? 'discovery' : 'info',
            title: triggered ? '⚔️ Encounter!' : 'No encounter',
            text: msg.entry.text,
          });
        }
      } else if (msg.kind === 'plugin.changed') {
        emitPluginChanged(msg.pluginId, msg.topic);
      } else if (msg.kind === 'log.appended' && msg.entry.kind === 'plugin' && msg.entry.data?.toast) {
        session.pushToast({
          kind: 'info',
          title: String(msg.entry.data.pluginName ?? 'Plugin'),
          text: msg.entry.text,
        });
      } else if (msg.kind === 'trail.found') {
        const mine = msg.characterId === currentCharacterId();
        if (msg.route) {
          // A secret road (#197): not footprints, a way that runs both ways.
          const ways = [msg.forward, msg.backward].filter(Boolean);
          session.pushToast({
            kind: 'discovery',
            title: mine ? 'An unmarked route…' : `${msg.characterName} comes upon a route`,
            text:
              ways.length === 2
                ? `An unmarked travel route crosses here, running ${ways[0]} and ${ways[1]}.`
                : ways.length === 1
                  ? `An unmarked travel route ends here, leading ${ways[0]}.`
                  : 'An unmarked travel route crosses here.',
          });
        } else {
          const dirs = [
            msg.forward ? `tracks lead ${msg.forward}` : null,
            msg.backward ? `back-trail ${msg.backward}` : null,
          ]
            .filter(Boolean)
            .join(', ');
          session.pushToast({
            kind: 'discovery',
            title: mine ? 'You pick up a trail…' : `${msg.characterName} picks up a trail`,
            text: dirs ? `Signs of passage — ${dirs}.` : 'Signs of passage here.',
          });
        }
      } else if (msg.kind === 'trail.note') {
        // Only this character's seat and the DM are sent these (#197).
        const mine = msg.characterId === currentCharacterId();
        session.pushToast({
          kind: 'discovery',
          title: mine
            ? msg.route ? 'You read the route…' : 'You read the trail…'
            : `${msg.characterName} reads the ${msg.route ? 'route' : 'trail'}`,
          text: msg.text,
        });
      } else if (msg.kind === 'search.pending') {
        // DM-only (the server targets it): results are waiting on a ruling.
        session.pushToast({
          kind: 'info',
          title: `🔎 Search — ${msg.characterName}`,
          text: `${msg.skill} ${msg.total} at ${msg.q},${msg.r} — review in Inspect`,
        });
      } else if (msg.kind === 'move.requested') {
        session.pushToast({
          kind: 'info',
          title: msg.teleport ? 'Teleport requested' : 'Move requested',
          text: `${msg.label} wants to ${msg.teleport ? 'teleport' : 'travel'} to hex ${msg.q}, ${msg.r} — approve in the panel above the map.`,
        });
      } else if (msg.kind === 'move.resolved') {
        session.pushToast({
          kind: msg.approved ? 'info' : 'error',
          title: msg.approved ? 'Move approved' : 'Move denied',
          text: `${msg.label}'s travel was ${msg.approved ? 'approved by' : 'held by'} the DM.`,
        });
      }
      break;
  }
}

function currentCharacterId(): string | null {
  const s = useSession.getState();
  return s.state?.seats.find((seat) => seat.id === s.seatId)?.characterId ?? null;
}

if (import.meta.env.DEV) {
  (window as unknown as { __send: typeof send }).__send = (cmd) => send(cmd);
}

/**
 * Point this tab's connection at a map (null = follow the party map). The
 * choice is per connection, so another tab of the same seat is unaffected.
 * Callers go through `viewMap` in `viewMap.ts`, which also keeps the URL.
 */
export function setViewedMap(mapId: string | null): void {
  if (mapId === viewedMapId) return;
  viewedMapId = mapId;
  send({ kind: 'view.map', mapId });
}

/** Fire a command at the server. Queued while disconnected. */
export function send(cmd: CommandInput): void {
  const withId = { ...cmd, id: `cmd-${commandCounter++}` } as ClientCommand;
  const payload = JSON.stringify(withId);
  if (socket && socket.readyState === WebSocket.OPEN) {
    socket.send(payload);
  } else {
    queue.push(payload);
  }
}
