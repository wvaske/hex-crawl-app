import { useSession } from './stores/session.js';
import { useUi } from './stores/ui.js';

/**
 * Show a map in THIS tab only. The campaign's active ("party") map is what
 * every tab follows until it picks one of its own; picking the party map
 * again goes back to following it, so the tab moves when the DM moves the
 * party. `ui.viewedMapId` is the single source: TableView mirrors it into
 * the connection (`view.map`) and the `?map=` URL parameter, which is what
 * makes a reload, a reconnect or a second tab keep its own map.
 */
export function viewMap(mapId: string | null): void {
  const party = useSession.getState().state?.partyMapId ?? null;
  useUi.getState().set('viewedMapId', mapId === party ? null : mapId);
}

/** Select a token and fly to it, switching this tab to its map first if need be. */
export function showToken(token: { id: string; mapId: string; q: number; r: number }): void {
  const ui = useUi.getState();
  if (useSession.getState().state?.campaign.activeMapId === token.mapId) {
    ui.focusToken(token);
    return;
  }
  ui.set('pendingFocus', { mapId: token.mapId, q: token.q, r: token.r, tokenId: token.id });
  viewMap(token.mapId);
}

/** A link that opens the campaign on a given map, for a second tab or window. */
export function mapHref(mapId: string): string {
  const url = new URL(window.location.href);
  url.searchParams.set('map', mapId);
  return url.pathname + url.search;
}
