import React, { useEffect, useRef } from 'react';
import { useSearchParams } from 'react-router';
import { connectWs, disconnectWs, send, setViewedMap } from '../ws.js';
import { CanvasEngine } from '../engine/CanvasEngine.js';
import { useSession } from '../stores/session.js';
import { useUi } from '../stores/ui.js';
import { TopBar, ViewingAsBanner } from '../components/TopBar.js';
import { Toolbar } from '../components/Toolbar.js';
import { PanelShell } from '../components/PanelShell.js';
import { Toasts } from '../components/Toasts.js';
import { ContentDialog } from '../components/ContentDialog.js';
import { EmptyMapHint, HexReadout } from '../components/StatusOverlays.js';
import { PendingMoves } from '../components/PendingMoves.js';
import { SelectionBar } from '../components/SelectionBar.js';
import { OutlineBar, PlacementBar } from '../components/NestingBars.js';
import { PinActions } from '../components/PinActions.js';
import { LocationDialog } from '../components/LocationDialog.js';
import { EncounterDialog } from '../components/EncounterDialog.js';
import { MapManagerDialog } from '../components/MapManagerDialog.js';
import { TokenManagerWindow } from '../components/TokenManagerWindow.js';
import { RegionManagerDialog } from '../components/RegionManagerDialog.js';
import { TravelToDialog } from '../components/TravelToDialog.js';

export function TableView({ campaignId }: { campaignId: string }) {
  const hostRef = useRef<HTMLDivElement>(null);
  const engineRef = useRef<CanvasEngine | null>(null);
  const status = useSession((s) => s.status);
  const hasState = useSession((s) => s.state !== null);
  const role = useSession((s) => s.role);
  const contentDialogHex = useUi((s) => s.contentDialogHex);
  const locationDialogContentId = useUi((s) => s.locationDialogContentId);
  const encounterDialogEntry = useUi((s) => s.encounterDialogEntry);
  const mapManagerOpen = useUi((s) => s.mapManagerOpen);
  const tokenManagerOpen = useUi((s) => s.tokenManager !== null);
  const regionManagerOpen = useUi((s) => s.regionManagerOpen);
  const travelToTokenId = useUi((s) => s.travelToTokenId);

  // Each tab can pin its own map: `?map=<id>` seeds it, the connection
  // carries it (so a reconnect lands on the same map), and later picks are
  // written back to the URL so a reload or a copied link keeps them.
  const [, setParams] = useSearchParams();
  const viewedMapId = useUi((s) => s.viewedMapId);
  useEffect(() => {
    const initial = new URLSearchParams(window.location.search).get('map');
    useUi.getState().set('viewedMapId', initial);
    connectWs(campaignId, initial);
    return () => disconnectWs();
  }, [campaignId]);
  useEffect(() => {
    // Read the store, not the closure: on the first run the effect above has
    // just seeded it and this render's value is still the old one.
    const pinned = useUi.getState().viewedMapId;
    setViewedMap(pinned);
    setParams(
      (prev) => {
        if ((prev.get('map') ?? null) === pinned) return prev;
        const next = new URLSearchParams(prev);
        if (pinned) next.set('map', pinned);
        else next.delete('map');
        return next;
      },
      { replace: true },
    );
  }, [viewedMapId, setParams]);

  // DM tool keyboard shortcuts + hold-space to pan.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // The region manager (issue #113) answers Escape even from inside its
      // own inputs: a proposal bar cancels back to the dialog, and an open
      // dialog closes. Both come before the form-field guard below.
      if (e.key === 'Escape') {
        const state = useUi.getState();
        if (state.areaProposal) {
          state.set('areaProposal', null);
          state.set('areaHighlight', null);
          return;
        }
        if (state.regionManagerOpen) {
          state.set('regionManagerOpen', false);
          return;
        }
        // Nested maps: Escape abandons an alignment or an outline in progress.
        if (state.placing || state.outlineDraft) {
          state.set('placing', null);
          state.set('outlineDraft', null);
          return;
        }
      }
      const target = e.target as HTMLElement;
      if (
        target.tagName === 'INPUT' ||
        target.tagName === 'TEXTAREA' ||
        target.tagName === 'SELECT'
      ) {
        return;
      }
      const ui = useUi.getState();
      if (e.key === ' ' || e.code === 'Space') {
        e.preventDefault(); // keep the page from scrolling / buttons from firing
        if (!ui.spacePan) ui.set('spacePan', true);
        return;
      }
      if (e.key === 'Alt') {
        ui.set('altTeleport', true);
      }
      if (e.key === 'Escape') {
        // Painting an area is a mode inside the open content dialog: the
        // first Escape leaves the mode and hands the dialog back, rather
        // than throwing away the edit in progress.
        if (ui.areaPaint) {
          ui.set('areaPaint', null);
          return;
        }
        ui.set('areaHighlight', null);
        ui.set('contentDialogHex', null);
        ui.set('editingContentId', null);
        ui.set('locationDialogContentId', null);
        ui.selectHex(null);
        ui.set('measureStart', null);
        ui.set('calibrateLine', null);
        ui.set('movingTokenId', null);
        ui.set('travelToTokenId', null);
        ui.set('routeDraft', null);
        ui.set('routePreview', null);
        ui.set('senseHighlight', null);
        ui.set('trailHighlight', null);
        ui.set('trailDraft', []);
        ui.set('editingTrailId', null);
        // The region brush's target owns the footprint preview cleared above;
        // dropping both together keeps the tool and the map in step.
        ui.set('regionTargetId', null);
        ui.set('contentSelection', null);
        return;
      }
      if (useSession.getState().role !== 'dm') return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z' && !e.shiftKey) {
        e.preventDefault();
        send({ kind: 'undo' });
        return;
      }
      const tools = {
        v: 'select',
        b: 'paint',
        f: 'fog',
        m: 'marker',
        c: 'content',
        t: 'trail',
        g: 'region',
        e: 'edge',
        r: 'measure',
        k: 'calibrate',
      } as const;
      const tool = tools[e.key.toLowerCase() as keyof typeof tools];
      if (tool && !e.metaKey && !e.ctrlKey && !e.altKey) ui.setTool(tool);
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === ' ' || e.code === 'Space') useUi.getState().set('spacePan', false);
      if (e.key === 'Alt') useUi.getState().set('altTeleport', false);
    };
    const onBlur = () => {
      useUi.getState().set('spacePan', false);
      useUi.getState().set('altTeleport', false);
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onBlur);
    };
  }, []);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const engine = new CanvasEngine();
    engineRef.current = engine;
    void engine.init(host);
    if (import.meta.env.DEV) {
      // Dev-only handle for demos/E2E scripts (window.__send lives in ws.ts).
      (window as unknown as { __debug?: unknown }).__debug = { engine, useUi, useSession };
    }
    return () => {
      engine.destroy();
      engineRef.current = null;
      host.replaceChildren();
    };
  }, []);

  return (
    <div className="h-full flex flex-col overflow-hidden">
      <TopBar
        campaignId={campaignId}
        onRecenter={() => engineRef.current?.centerOnParty()}
        onGoToMe={() => engineRef.current?.centerOnMyToken()}
      />
      <ViewingAsBanner />
      <div className="flex-1 flex min-h-0 relative">
        <div ref={hostRef} className="canvas-host flex-1 min-w-0 relative" />
        <EmptyMapHint />
        <HexReadout />
        <PendingMoves />
        {role === 'dm' && <Toolbar />}
        {role === 'dm' && <SelectionBar />}
        {role === 'dm' && <PlacementBar />}
        {role === 'dm' && <OutlineBar />}
        {role === 'dm' && <PinActions />}
        <PanelShell campaignId={campaignId} />
        {!hasState && (
          <div className="absolute inset-0 flex items-center justify-center bg-ink-950/70 pointer-events-none">
            <p className="text-ink-400 animate-pulse">
              {status === 'open' ? 'Loading campaign…' : 'Connecting…'}
            </p>
          </div>
        )}
        {status === 'closed' && hasState && (
          <div className="absolute top-3 left-1/2 -translate-x-1/2 bg-ember-500/90 text-ink-950 text-sm font-medium px-4 py-1.5 rounded-full shadow-lg">
            Connection lost — reconnecting…
          </div>
        )}
        <Toasts />
      </div>
      {tokenManagerOpen && role === 'dm' && <TokenManagerWindow />}
      {contentDialogHex && <ContentDialog />}
      {locationDialogContentId && <LocationDialog campaignId={campaignId} />}
      {encounterDialogEntry && role === 'dm' && <EncounterDialog />}
      {regionManagerOpen && role === 'dm' && <RegionManagerDialog />}
      {travelToTokenId && <TravelToDialog />}
      {mapManagerOpen && role === 'dm' && (
        <MapManagerDialog
          campaignId={campaignId}
          onClose={() => useUi.getState().set('mapManagerOpen', false)}
        />
      )}
    </div>
  );
}
