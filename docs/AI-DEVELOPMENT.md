# AI-assisted development guide

How AI sessions (Claude Code, opencode, or similar) work on this repo. Read this
before making changes; update it whenever you learn something the hard way.
Architecture background: [DESIGN.md](./DESIGN.md).

## Workflow

- **Start by looking at what else is in flight.** Before writing code, run
  `git fetch --all --prune`, `git branch -a --no-merged main`, and
  `git worktree list`, then `git -C <worktree> status --short` for each
  worktree. Read the diff of any branch or dirty worktree that touches the
  files you are about to change (`git diff main...<branch> --stat`). This is
  how you avoid re-implementing, colliding with, or silently dropping
  someone else's work: on 2026-09-12 production was built from a worktree
  whose features were never committed, and deploying `main` three days later
  removed them (restored in PR #152).
- **Commit AND push after every change set.** Uncommitted work in a worktree
  is invisible to every other session and to every deploy. As soon as
  typecheck and tests pass, commit on the branch and push it
  (`git push -u origin <branch>`); do not leave work sitting in a working
  tree at the end of a task, a turn, or before a deploy. If pushing over SSH
  hangs, push over HTTPS:
  `git -c credential.helper='!gh auth git-credential' push https://github.com/wvaske/hex-crawl-app.git HEAD:<branch>`.
- Work on a feature branch, one GitHub issue per branch/PR where possible.
  Branch names: `issue-<n>-<slug>` (or the session's worktree branch).
- Before opening a PR: `pnpm typecheck && pnpm test` must pass from the repo
  root. Add server/shared tests for new mechanics (see
  `packages/server/src/server.test.ts` for the dispatch-based test harness).
- **Put new tests in a NEW per-issue file** (`packages/server/src/<topic>.test.ts`)
  rather than appending to `server.test.ts` — vitest picks up any `*.test.ts`,
  and parallel branches appending to one file conflict on every merge.
- When parallel work is in flight, keep edits to shared hotspot files
  (`domain.ts`, `commands.ts`, `handlers.ts`, `filter.ts`) tightly scoped to
  your feature's region; merge conflicts in the command-union list and
  `ensureColumn` block are trivial keep-both resolutions.
- PRs reference their issue (`Closes #n`). Small, reviewable, self-contained.
- Keep this file and DESIGN.md current: new subsystems, new gotchas, new
  process. Docs changes ride along in the PR that motivated them.
- If an issue needs a human decision (asset licensing, external accounts,
  destructive migrations), post a comment on the issue explaining the options
  and move on to the next issue.

## Architecture in one page

pnpm monorepo, three workspaces:

- **`packages/shared`** — zod schemas are the single source of truth:
  `domain.ts` (state types), `protocol/commands.ts` (client→server WS
  commands, discriminated union), `protocol/events.ts` (server→client),
  `hex/` (axial coords, superclusters, directions), `rules/`
  (`filter.ts` = **the** security boundary, `gates.ts`, `dice.ts`).
- **`packages/server`** — Hono HTTP + raw `ws`. `state/runtime.ts`
  (`CampaignRuntime`: all campaign state in memory, write-through to SQLite —
  better-sqlite3, synchronous, no ORM), `ws/handlers.ts` (one handler per
  command), `ws/hub.ts` (connections + snapshot sync), `engine/*` (fog,
  knowledge, trails, encounters), `db/index.ts` (schema; additive migrations
  only via `ensureColumn`), `http/app.ts` (REST, join/auth, integration API,
  static client).
- **`packages/client`** — React 19 + Vite + Tailwind 4 + zustand
  (`stores/session.ts` = server snapshot, `stores/ui.ts` = local view state)
  + PixiJS 8 (`engine/CanvasEngine.ts`, a plain class subscribed to the
  stores). `ws.ts` sends commands / applies snapshots and toasts.

**The one big idea:** there are no incremental state updates. Every mutation
dispatches a command; after the handler runs, the hub rebuilds full campaign
state per viewed map and sends each connection a snapshot filtered by
`filterStateForViewer`. `event` messages are ephemeral UX (toasts) only.
You almost never write broadcast code — mutate state in the runtime, and the
snapshot machinery handles delivery. Anything player-visible MUST be filtered
in `filterStateForViewer` (pure, unit-tested — add cases there for new
player-facing data).

- **DM "view as player" (seat.viewAs).** `CampaignRuntime.viewAs` (in memory,
  seat id → character id) is consulted by `runtime.effectiveSeat(seat)`, and
  that effective seat drives both places a view is built: `Hub.snapshotFor`
  (freeze + `filterStateForViewer` + the snapshot's `role`, plus `viewingAs`
  for the banner) and the plugin action route in `plugins/host.ts`. Commands
  still run as the real DM seat. Anything new that derives a player view from
  a seat must go through `effectiveSeat`, or the DM's preview will diverge
  from what the player gets.

- **Viewed map vs party map.** Which map a snapshot embeds is per
  *connection* (`Conn.viewedMapId`, set by `view.map` or the `&map=` on the
  WS URL; `null` follows the campaign's active map). `buildFullState`
  rewrites `campaign.activeMapId` to the viewed map, so on the client
  `state.campaign.activeMapId` means "the map this tab shows" and
  `state.partyMapId` is the campaign's real active map. Client code never
  sends `view.map` itself: call `viewMap(id)` (`client/src/viewMap.ts`),
  which sets `ui.viewedMapId`; `TableView` mirrors that into the connection
  and the `?map=` URL parameter, which is what lets two tabs of one seat sit
  on two maps and survive a reload or reconnect. `map.setActive` is only
  "make this the party map" and moves every tab that has not pinned one.

## Adding a feature: the standard shape

1. Schema: add/extend zod types in `shared/src/domain.ts`; new command in
   `shared/src/protocol/commands.ts` (+ register in the union).
2. Persistence: column via `ensureColumn` in `db/index.ts` (additive only) or
   reuse a JSON blob column (campaign `settings`, map `encounter_check`,
   `grid_style` — zod defaults make JSON-column additions migration-free).
3. Server: handler in `ws/handlers.ts` (auth check first — `requireDm(ctx)`
   or ownership), runtime mutation + write-through in `state/runtime.ts`.
4. Filter: decide what players see in `shared/src/rules/filter.ts`.
5. Client: send via `send({kind: ...})`; render from the snapshot.
6. Tests: `server.test.ts` (dispatch commands, assert runtime + filtered
   views), `shared/src/rules/rules.test.ts` for pure rules.

## Gotchas that repeatedly bite

- **zod v4 `.partial()` re-applies `.default()`s** — patch schemas must be
  declared default-free or a one-field patch resets its siblings.
- **zod `.default()` makes fields required in `CommandInput`** (the inferred
  input type), so adding a defaulted field to a command breaks every client
  `send(...)` call site until they pass it.
- **Positional SQL in `createMap`/`updateMap`** (`runtime.ts`): adding a map
  column means updating the CREATE TABLE, `ensureColumn`, the load mapping,
  and BOTH statements' argument lists — they desync silently. Prefer JSON
  blob columns for new map settings.
- **Map settings inheritance is propagation-on-write** (#60): a map field named
  in `MapInfo.inheritedFields` follows `campaign.settings.mapDefaults`, but the
  map still stores a concrete value. `campaign.update` propagates changed
  defaults (`runtime.propagateMapDefaults`), `map.update` drops any patched
  field from `inheritedFields`, `map.setInherit` toggles one field. Add a new
  shareable setting to `INHERITABLE_MAP_FIELDS` + `MapDefaultsSchema` (shared
  `domain.ts`) and everything else follows; nothing resolves inheritance at
  read time.
- **Pixi v8 hit-testing:** any Graphics whose geometry covers the pointer
  terminates the hit search even when non-interactive. Every engine layer
  except `tokensC` must have `eventMode = 'none'` — new layers go in that
  list in `CanvasEngine.init` or tokens become undraggable.
- **Engine diff caches:** `contentsEqual`/`markersEqual`/etc. compare explicit
  field lists. Adding a field to a rendered type requires extending the
  comparator or the canvas won't redraw on that field's changes.
- **Stale `packages/*/dist`** gets picked up by vitest as duplicate test
  files — `rm -rf packages/*/dist` if counts look wrong.
- **Log visibility:** entries carry `visibility: 'dm' | 'all' | <seatId>`.
  Player-visible 'all' roll entries are additionally filtered per character
  (players only see rolls their own character made) — mirror any snapshot
  filter change in the live-toast targeting in `handlers.ts`.
- **Prep mode** (`settings.pausePlayerMapSync`) freezes editable map layers
  for players via an in-memory snapshot in `CampaignRuntime`
  (`capturePlayerFreeze`) — recaptured at boot. New player-visible map-layer
  data should be added to `FrozenMapLayers` or it will leak during a pause.
  The converse also holds: data players *produce* (e.g. party notes) must be
  merged back over the frozen layer in `applyPlayerFreeze` or a player's own
  action vanishes for the party until the DM resumes. Rule of thumb:
  freeze DM prep, never freeze player output.
- **Reusing a domain schema in a command** (`Schema.omit({id})`) transmits
  its `.default()`s into `CommandInput` and breaks client call sites exactly
  like adding a defaulted command field. Fix: omit the new fields from the
  command schema and re-`.extend()` them as `.optional()`, defaulting
  server-side.
- **Map-settings inheritance** (map manager) is propagation-on-write: to make
  a new map setting shareable, extend `INHERITABLE_MAP_FIELDS` +
  `MapDefaultsSchema` in shared `domain.ts` and the propagation follows.
- Shell scripting: `grep -c` exits 1 on zero matches and silently breaks
  `&&` chains; never name a variable `GZIP` (gzip reads it as options).
- **Storage drivers** (#73): `state/runtime.ts` writes through the `DB`
  interface in `db/driver.ts` — SQLite by default, Postgres when
  `DATABASE_URL` is set. **The runtime is the cache: never read the database
  at request time** (on Postgres a sync read outside `withReadCache` throws
  by design; new per-map data belongs in `MapRuntime`, loaded in
  `loadMapRuntime`). A new column goes in the shared `ensureColumn` block
  (serves both dialects; `db/schema-parity.test.ts` fails loudly otherwise).
  Booleans stay `0/1` integers in both dialects — `Boolean(row.x)` /
  `x ? 1 : 0` are load-bearing. `HEXCRAWL_TEST_DATABASE_URL` enables the
  live Postgres suite; CI passes without one.
- **Hono middleware widens `c.req.param()`** to `string | undefined` once a
  route chains middleware — `?? ''` at the call site.
- **Responsive shell**: `MOBILE_MAX_WIDTH` in `client/src/ui/responsive.ts`
  and Tailwind's `md:` breakpoint must stay in step; below it the panel rail
  becomes a bottom tab bar and pop-outs become bottom sheets.
- Region content (#69): footprint helpers (`contentCells`,
  `contentCoversHex`, `distanceToContent`) in shared `domain.ts` are the
  single source of area truth — never compare `c.q === hex.q` directly for
  content-on-hex checks.
- **Region painting is a stroke, not a click** (#108): the engine's brush
  machinery (`beginStroke`/`strokeApply`/`flushStroke`) has a third mode,
  `region`, driven by the same `ui.brushRadius` as terrain. Two flavours:
  with `ui.areaPaint` set (the content dialog's collapsed paint bar) the
  stroke only edits that local draft — the dialog commits it with
  `content.upsert` on save, because a brand-new item has no id yet; with the
  Region tool (`ui.tool === 'region'` + `ui.regionTargetId`) each flush sends
  a `content.area {contentId, add?, remove?}` delta, so a 200-hex forest never
  resends its payload. `ui.regionErase` is the polarity, latched at stroke
  start. The server merges by hex key, never stores the anchor (it's an
  implicit member), re-runs `evaluateKnowledge` (a region grown over a
  standing party opens its entering gate), and merges consecutive deltas on
  one content within 3s into a single undo entry — the same trick
  `recordCellUndo` plays for terrain, so one drag is one undo.
- **Region auto-detect is a proposal, not a write** (#113): the region manager
  (`components/RegionManagerDialog.tsx`, opened from the Region tool panel)
  runs detection client-side and parks the result in `ui.areaProposal` +
  an `areaHighlight` carrying `proposal: true` (the engine tints those amber
  and `syncRegionHighlight` refuses to touch the highlight while a proposal
  stands). Accept sends the usual `content.area` delta — nothing new server
  side. The traversal itself is `shared/rules/flood.ts` (`floodFill` with an
  `accept` predicate, unit-tested); only pixel sampling lives in the client
  (`engine/regionDetect.ts`), because there is no client test runner. Colour
  mode reads the BOTTOM-most visible non-`dmOnly` image layer, samples a
  5-point kernel per hex against a FIXED seed colour (a running mean drifts
  across gradients) with weighted-RGB (2/4/3) distance on a 0–441 scale, and
  is bounded by both a cell cap and a 60-hex radius. Its transform is the
  sprite's: `image = (world − layer.xy) / layer.scale` — get that backwards
  and the proposal lands on the wrong part of the map.
- **`content.applyTerrain`** (#113) paints one terrain over a whole footprint
  and, by default, skips hexes that any OTHER content's non-empty area also
  covers — anchor-only pins never block, so a mill inside a wood gets painted
  with the wood. It reuses `recordCellUndo('terrain', …)`, so a fill merges
  with neighbouring brush strokes into one undo, and reports painted/skipped
  counts as a DM-only `note` log entry rather than a command reply.
- **Seat cookies are per-hostname.** To run a DM and a player session against
  one dev server, open one on `localhost` and one on `127.0.0.1` — separate
  cookie jars.
- **Upload URLs are authorization boundaries** (#164): `/uploads` checks a
  campaign seat and `runtime.canReadUpload`, including the effective player
  preview and frozen prep baseline. New upload consumers (custom stickers or
  plugins) must extend that reference check with explicit visibility rules;
  unreferenced files are DM-only. Check authorization before returning an ETag
  304, and never use public caching for campaign files.
- In DEV builds the page exposes `window.__engine` (CanvasEngine) and
  `window.__send` (WS sender) — the fastest way to drive/verify from a
  browser console. Production builds do not.
- **New campaign column = two-place edit**: `CampaignRuntime`'s constructor
  row type is inline; add the column there as optional (`time?: string |
  null` style) so `Store.getCampaign`'s explicit row type still assigns.
  JSON blob + `ensureColumn` + `Schema.parse(safeJson(...))` is the proven
  pattern (see `campaign.time`).
- **Growing `CampaignSettingsSchema`/`MapStateSchema` breaks the typed
  `fullState()` fixture** in `shared/src/rules/rules.test.ts` (it's a typed
  literal, not a parse) — the typecheck error points straight at it.
- **`filterStateForViewer` builds a hand-written literal per map layer** — a
  new `MapState` field won't compile until you add it to the player branch.
  That's the intended forcing function: you must decide player visibility.
- **New log `kind` strings** just need `KIND_META` + `FILTERS` entries in
  `LogTab.tsx`; unknown kinds render with a `·` fallback.
- **Calendar/weather ride on the clock** (#79): `shared/rules/calendar.ts`
  imports `time.ts` and never the reverse, so `formatDay`/`formatClock` stay
  calendar-free and anything holding a campaign reaches for
  `formatCalendarDate`/`formatCalendarClock` (they fall back to "Day N" when
  `settings.calendar` is null). Weather rerolls in one place — `logDailyWeather`
  in `handlers.ts`, called after every clock advance (`time.advance` and
  `advanceTravelClock`) with the pre-advance reading; a new path that moves the
  clock must call it too or that day's sky never turns. `time.set` deliberately
  does not (it can move the clock backwards).
- **The side panels are compositions, not screens** (#61): `PanelShell.tsx`
  owns the right-edge heading rail and one open pop-out at a time
  (`ui.openPanel`, swap-on-click, `panelWidth` still drag-resizable). The
  panels themselves just arrange the existing `components/panels/*Tab`
  components — Information = InspectTab + (players) SensesTab, Character =
  the claimed character's sheet button + CharactersTab, History = JournalTab /
  LogTab, Build = Maps / Tokens / Encounters, Setup = SettingsTab. Put new
  content in a `*Tab` component and compose it here; anything that wants to
  *navigate* the user sets `ui.openPanel` (and `selectHex` already opens
  Information, which is how a map click, a token row and a journal row all
  land on the inspected hex).
- **The same shell has two shapes** (#75): below 768px (`useIsMobile()` in
  `client/src/ui/responsive.ts`) `PanelShell` renders the *same* panel
  compositions as a bottom sheet (`.panel-sheet`, drag/tap the grabber to
  resize between 25% and 92% of the viewport) over a bottom tab bar
  (`.panel-tabbar`); above it, the side pop-out and the right-edge rail. Two
  consequences: **anything absolutely positioned near the bottom of the map
  needs a `bottom-20 md:bottom-<x>` pair** (see `Toasts`, `HexReadout`) or the
  tab bar covers it, and JS breakpoint and `md:` utilities must agree — keep
  `MOBILE_MAX_WIDTH` at 767. TopBar folds its secondary controls into a ⋯
  menu on phones via `Overflow`/`MenuRow`, so a new top-bar control belongs in
  one of those two places, and a `MenuRow` label is where its `title` text
  goes (a phone never shows a tooltip). Touch sizing lives in `index.css`
  under `@media (pointer: coarse)`: `.panel-scroll` descendants get a 2rem
  minimum, and inputs go to 16px on phones because iOS Safari zooms the page
  for anything smaller.
- **Token drag has a threshold** (#75): a token `pointerdown` only *arms* a
  drag (`this.drag.active === false`); the token follows the pointer once it
  travels 3px (mouse) / 12px (touch), a second non-mouse pointer cancels the
  grab back into a pinch, and a tap just selects. Anything that assumed
  `pointerdown` = dragging (the `view.dragging` flag included) has to look at
  `drag.active` now.
- **Marker stickers** (`client/src/stickers.ts`, issue #67): the catalogue is a
  hand-maintained list next to `import.meta.glob('./assets/stickers/**/*.svg')`,
  so a new icon is *two* edits — drop the SVG in
  `assets/stickers/<category>/`, add its `{ id, name }` row, and record its
  upstream author in `assets/stickers/ATTRIBUTION.md` (CC BY 3.0 requires it;
  the README links that file). Vendored SVGs are normalized to a single
  `viewBox="0 0 512 512"` root with `fill="currentColor" color="#fff"` — the
  `color` attribute is what makes them render white in an `<img>` and in Pixi's
  SVG rasterizer, which has no CSS context. Vite inlines the small ones as
  `data:` URLs; `Assets.load` handles those, so don't assume an emitted file.
  `Marker.icon` wins over `Marker.glyph` at render time and `glyph` stays the
  fallback, so keep sending a glyph when placing a sticker.
- **Move-handler ordering**: post-move hooks (auto encounters, clock) run
  after `executePartyMove`; the clock credits the departed hex *before*
  advancing, so lingering time lands on the hex and travel time on neither.
- **Wiki content is proxied, never fetched from the browser** (#66):
  `http/wiki.ts` derives `api.php` from `campaign.settings.wikiBaseUrl`, calls
  `action=parse` server-side (no CORS), caches 5 minutes in memory and
  regex-sanitizes the HTML before the client renders it with
  `dangerouslySetInnerHTML`. The wiki is semi-trusted, and it is *public* —
  the app cannot hide a wiki section from a player who opens the page in a
  browser, so DM secrets belong in `dmNotes` or on unlinked pages. Page layout
  conventions: `docs/WIKI-TEMPLATE.md`.
- **Hex search is DM-adjudicated** (#107): a player's `check.roll` against a
  hex writes a `search_attempt` (unique per map/hex/character/skill — the row
  IS the once-per-skill limit, and the handler checks it *before* rolling) and
  turns each beaten clue into a `pending_reveal` instead of a discovery. The
  DM's `search.resolve` turns approved pendings into discoveries through
  `runtime.addDiscovery` + `deliverDiscoveries`, so an approved find is
  indistinguishable from an instant one. DM-initiated hex rolls keep the old
  instant behaviour and skip the limit; `addDiscovery` consumes any pending
  for that clue+character, which is how instant reveals dedupe against a
  queued one. Trails still reveal instantly on a search — follow-up.
  Two consequences worth remembering: **a log entry's outcome is baked into
  its `text`**, so a hex search writes *two* entries (a `'dm'` one with the
  full accounting, an `'all'` one saying only that the DM will describe it) —
  one row cannot say different things to different readers, and counts of
  found/not-found are themselves information about the hex. And
  `pendingReveals` is DM-only in `filterStateForViewer` while
  `mapState.searchAttempts` is filtered to the viewer's own character.
- CI (`.github/workflows/ci.yml`) runs typecheck + test on PRs; pnpm is
  pinned there and in the Dockerfile — keep the versions in sync.

## Travel, undo, clues, dice (issues #123–#130, 2026-09-15)

- **One move path.** `performTravel` in `ws/handlers.ts` runs every party
  move (`token.move`, approved `move.resolve`): nightfall truncation, auto
  encounter checks (a TRIGGERED encounter halts the party at that hex), the
  token shift for every party member, fog, knowledge/trails, the clock and
  hex-visit accounting, a `travel` log line, and ONE undo entry that puts all
  of it back (token positions, fog delta, the whole `time` blob, both visit
  records, the encounter counter, discoveries/trail finds/log lines the move
  produced). If you add a side effect to a move, add it to the before/after
  capture in `performTravel` or undo will leave it behind. Player moves push
  undo entries too; `undo` takes a `count`; the DM snapshot carries
  `undoHistory` (players get `[]`). The stack is still in-memory by design.
- **Routing (#130).** `travelPath` picks the shortest route through
  explored/visible fog (`shared/rules/route.ts` `findRoute`, bounded BFS)
  when the map's inheritable `routeExplored` is on and the move is >1 hex;
  otherwise `hexLine`. Step mode = one hex into the unknown, any distance
  across known ground. The client mirrors the route in
  `CanvasEngine.routeFor` (fog index cached on `lastFog`) for the drag
  preview and the Travel-to picker. `settings.stopTravelAtNight` halts a
  ROUTED journey at the hex where dusk falls; a party that departs after
  dark is not stopped.
- **Terrain difficulty is on directed EDGES, not hexes** (`shared/rules/edges.ts`).
  A `HexEdge {q, r, dir, difficulty}` means "leaving (q, r) toward
  `HEX_DIRECTIONS[dir]` is difficult / very_difficult / impassable"; the
  reverse crossing is its own entry (`reverseEdge`), so climbing out of a
  canyon costs extra and walking back down does not. `MapRuntime.edges` is
  the `EdgeIndex` (keyed `edgeKey(q, r, dir)`, table `hex_edge`); the client
  builds one from `mapState.edges` (`CanvasEngine.edges()`). Costs are whole
  hexes of effort — a step is 1 + `EDGE_EXTRA_COST` — which is what lets
  `findRoute`'s `stepCost` option keep its integer bucket queue; `Infinity`
  (impassable) is simply not expanded. `performTravel` charges the clock by
  `pathEffort` (nightfall truncation included) and logs `effort` next to
  `hexes`; encounter checks stay per hex entered. Players cannot walk an
  impassable edge (`token.move`, `move.request` throw; the engine toasts);
  the DM can and is charged `IMPASSABLE_WALKED_COST`. Authoring: `edge.set`
  (the Edge tool, E — click inside a hex near an edge; `nearestEdgeDirection`
  picks the side) and `content.applyEdges` (Region tool → Border difficulty:
  `boundaryEdges` of the footprint, leaving / entering / both). Both go
  through `recordEdgeUndo`, which merges within 3s like cell strokes, so an
  apply plus its exception clicks is one undo. Players see the edges touching
  any non-hidden hex (`filterStateForViewer`); edges are a frozen layer in
  prep mode and ride along in campaign export/import (`hexEdges`).
- **Clue geometry (#123).** Never compare `distance` to `gate.maxDistance`
  inline. `clueInRange(clue, content, pos)` / `clueObservableCells` /
  `clueObserveSet` (shared `domain.ts`) apply the vantage sets
  (`clue.observeFrom` overrides `content.observeFrom`; either replaces the
  radius entirely). `gateOpensPassively` takes the in-range verdict as its
  4th argument. A search on a vantage hex you stand on searches for what is
  visible from there. The content dialog's `ui.areaPaint` now carries a
  `target` (`area` | `observe` | `clue:i`) — the engine must spread the
  existing object when it writes `cells`.
- **Dice (#129).** `rollCheck` / `formatCheck` in `shared/rules/dice.ts`;
  `check.roll` carries `extras`, `advantage`, `proficientOnly`, `secret`.
  Results (log `data.results`, `search_attempt.detail`) keep the arithmetic.
  A character's FIRST roll of a skill on a hex is the one that records an
  attempt and evaluates gates; later rolls are logged with `counts: false`.
  Sheet rolls carry `data.hex` (the character's token hex) so Inspect's
  "Rolls here" can list them. `settings.rollVisibility` ('own' | 'all') is
  read by `logEntryVisibleToPlayer` AND mirrored in the handler's live toast
  targeting — change both. The client dice tray is `stores/roll.ts` +
  `components/RollOptions.tsx`; one-shots (dice, advantage) clear on
  `consume()`.
- **Text size (#126).** `ui.uiScale` sets the root `font-size`; every text
  utility must be rem-based (`text-[0.6875rem]`, never `text-[11px]`) or it
  will not scale.
- **Party split (#124).** `token.update` lets a player patch `partyId` on
  their own PC token only. `deleteCharacter` deletes the character's tokens
  and cascades discoveries, trail finds, search attempts and pending reveals.

## Clue distance (issue #154)

Clue distance (#154): `indicatesDistance` is opt-in, independent of direction and
location revelation. `Discovery.distance` and `PendingReveal.distance` store the
disclosed hex distance at discovery/roll time; sharing and delayed approval keep
that value. Senses recompute it only while in range, using `distanceToContent`
(nearest region member), and fall back to the saved value out of range. Older
discoveries have null/absent distance, never a guessed historical value. The
additive columns ride the common SQLite/Postgres migration and campaign exports.
Turning Distance off stops new/live measurements but preserves already-disclosed
distances in senses and history, just like historical bearings.
`discoveryForPlayer` strips the passive roll's internal `how.distance` from
snapshots and live events. Only `Discovery.distance` is intentional disclosure.
Player discovery events also omit source titles; located titles come from the
filtered content snapshot. Keep both transports in sync when extending discoveries.

## D&D Beyond game-log import (issue #146)

- `engine/ddbGameLog.ts`: `mintToken` (cookie → short-lived token + user id),
  `discoverCampaigns`, `parseGameLogEvent` (pure; tolerant of unknown
  shapes), `matchCharacter` (by `ddbId`, then name), `importRoll` (writes a
  `check` entry with `data.source = 'ddb'` through the same shape as a tray
  roll, dedupes via the `imported_roll` table, optionally runs
  `applySearchRoll`), and `DdbGameLogConnector` (per-campaign socket with
  reconnect/re-auth; registry via `startConnector`/`stopConnector`).
- The cookie is in `integration_secret` (`runtime.getSecret('ddbCobalt')`);
  never put it on the snapshot or in the export. `CampaignState.ddbGameLog`
  is the listener's status and is DM-only (`filter.ts` gives players null).
- Gated by `DDB_GAMELOG` (config.ts); `index.ts` resumes enabled listeners at
  boot. The feed is unofficial — if the mapper stops matching, capture with
  `scripts/ddb-gamelog-capture.mjs` and adjust `parseGameLogEvent`.
- `applySearchRoll` / `deliverCheckEntry` in `ws/handlers.ts` are the shared
  tail of `check.roll`; any new source of rolls should go through them.

## Retinue markers (NPC tokens that travel on the clock)

- **A retinue is campaign data, a member is a token.** `CampaignSettings.retinues`
  (`RetinueSchema`: name, holder, faction, colour, crest `icon`, default `mph`)
  is edited from the token manager (`group.update`). A token joins one by
  `retinueId`; `token.create` copies the crest/glyph from the retinue when the
  command sends none. Tokens grew `icon`, `mph`, `visibleThroughFog`, `note`,
  `route`, `travelCredit` (columns via `ensureColumn`; the `route` column is a
  JSON array, parsed by `parseRoute` on load).
- **Players see a `visibleThroughFog` NPC anywhere** (`tokenVisibleToPlayers`),
  never its `note`, `route` or `travelCredit` (`tokenPlayerView` in
  `filterStateForViewer`). A retinue reports its own position; a monster does
  not — leave the flag off for ordinary NPCs.
- **Journeys are routed, not drawn** (`shared/rules/journey.ts`). `token.route
  {waypoints}` → `planRoute` (`engine/travellers.ts`) → `planJourney`: A* that
  ignores fog but respects the mover's travel *medium* (`land` cannot enter
  `water`, `water` only `water`/`coast`, `air` anything; unpainted hexes are
  open) and impassable edges. Step costs are integer tiers — road 1, known
  off-road 2, unknown off-road 3 — times the edge effort, so a road detour wins
  below twice the straight walk. `exploredRoute` (party moves) and the client's
  `routeFor` use the same `journeyStepCost`, so the party prefers roads within
  known ground too. A leg with no legal route falls back to the straight line
  rather than refusing. Roads are trails with `kind: 'road'` (Trail tool →
  Road): no gate, no signs, `evaluateTrails` skips them, players receive them
  in `mapState.trails` clipped to non-hidden fog (tracks still never reach
  players), and the engine draws them as a solid way for everyone.
- **Speed is mode + pace, never a bare mph.** Token `travelMode`/`pace` → the
  retinue's → `foot`/`normal` (`travellerMode`); `journeyMph(mode, pace)`.
  Custom modes are campaign `customTravelModes` (now with `medium`), added from
  the Tokens panel's "Custom…" so they are reusable. The old `token.mph`
  column is kept but unread. The stored route is what gets walked.
  `runTravellers(ctx, before, after)` in `handlers.ts` is called after every
  clock advance — `performTravel` (the player tick) and `time.advance` — and
  banks only the minutes inside the daily travel window
  (`travelWindowMinutes`: `settings.npcTravelHoursPerDay` hours from sunrise),
  buying hexes at `minutesPerHex(map.milesPerHex, speed) × stepCost`. A new path
  that moves the clock must call `runTravellers` too. `time.set` deliberately
  does not.
- **Undo covers travellers.** `performTravel` captures `TravellerMove[]` and
  restores them with `restoreTravellers`; a hand-moved token abandons its route
  (captured in `prior`). `time.advance` pushes an undo entry only when a
  traveller moved (it rewinds the clock with them). Arrivals log a DM-only
  `travel` line (`data.traveller: true`).
- **Client:** the engine draws routes in `routesG` (dashed, token colour; the
  DM's `ui.routeDraft` in brass) and swaps the token glyph for the crest sprite
  once `stickerTexture` resolves (`visualChanged` diffs `icon` and route
  presence). Route drafting is a `ui.routeDraft` the map click appends to and
  the Tokens panel's Done sends; Escape clears it. Crest stickers live in
  `assets/stickers/crests/` (attribution in `ATTRIBUTION.md`, same two-edit
  rule as other stickers).
- **Movers panel (step 2).** DM-only panel `movers` between Party and
  History (`PanelShell` `DM_PANELS`; plugin panels now slot in before
  `build` by index). It reads `CampaignState.movers`, a DM-only summary of
  every NPC token on every map built by `runtime.moverSummaries()` (players
  get `[]`), so a row can act on a token on another map — commands find
  tokens by id — and `showToken` jumps to it. Retinues carry
  a `kind` (`GROUP_KINDS`: retinue, army, band, caravan, beast, other); the
  storage key stays `settings.retinues`.
- **Loops and encounter cadence.** `token.route` stores `waypoints` and
  `loop`; when a looping route runs out, `advanceTravellers` plans the same
  waypoints again from where the mover stands and keeps walking on that tick
  (logged as "completes a circuit"). `encounterEveryMiles` rolls
  `rollEncounter` on the terrain table of each hex entered once
  `encounterMiles` reaches the cadence — logged DM-only as an `encounter`
  entry with `data.traveller: true`; the mover is never halted. Both
  counters ride in `TravellerMove` so undo restores them. A hand-moved token
  drops its waypoints and loop along with its route.
- **Tracks (step 3).** A mover with `layTracks` grows a trail `tracks:<tokenId>`
  (`kind: 'tracks'`, `moverId`, `fade: {dcPerDay, expireDays}`) by one cell per
  hex walked, each cell stamped `at` (clock minutes, interpolated across the
  tick). `agedGate` in `engine/trails.ts` raises a skill gate's DC by
  `dcPerDay` per full day of age; `pruneTracks` (every traveller tick) drops
  cells past `expireDays` from the front of the trail and re-indexes the
  trail discoveries on it. Hand-drawn trails have `fade: null` and never age.
  Players' `trailSigns` carry `at` so the Journal can say how fresh a find is.
  `TravellerTick {moves, prunes}` is what `restoreTravellers` undoes — trail
  before/after and pruned finds included — so add new per-tick side effects
  there, not in the handlers.
- **Presence (step 3).** `token.contentId` attaches a content item that
  `advanceTravellers` moves with the mover (anchor and area). Nothing else is
  new: its clues, distance gates and direction/distance indicators go through
  the ordinary knowledge engine, which `runTravellers` now re-runs (with
  `evaluateTrails`) for every map a mover moved on, so a standing party can
  sense an approaching thing. `time.advance`'s undo revokes the discoveries
  and trail finds a tick produced, like `performTravel` always did.
- **Journals and reports (step 4).** A mover with `observe` keeps
  `token.journal` (`JournalEntry[]`, DM only): one `hex` entry per hex entered
  and one `clue` entry per content clue its `observation` score opens there
  (`observeFrom` in `engine/travellers.ts` runs the same `gateOpensPassively`
  / `clueInRange` test as the knowledge engine, with a stand-in character
  whose every passive score is `observation`, and records nothing on the
  party). Nothing reaches players until `token.report`: hexes become
  explored fog, clues become `manual` discoveries for the target characters
  (PCs on the mover's map by default) attributed to the mover in the log,
  and an `'all'` note says the report came in; `discard: true` clears the
  journal instead ("the courier never arrived"). Both are one undo entry
  (fog delta, revoked discoveries, journal, log lines). `MoverSummary`
  carries `journalHexes`/`journalClues`/`withParty` so the panel can show a
  pending report and whether the mover is standing with a PC — the DM, not
  the code, decides whether a report can arrive from elsewhere.
- **Group visibility and player command.** A group (`RetinueSchema`) has
  `playerVisibility` (`always` | `shared` | `tokens`; null = by kind, so a
  retinue is `always` and anything else keeps the per-token fog rules) and
  `controllers` (`{characterId, route, send, pace}`). `tokenVisibleToPlayers`
  takes the group, whether a PC shares the hex and whether the viewer
  commands it; a token the DM hid (`playerVisible: false`) stays hidden and
  takes no orders, and a commander sees their members anywhere, with
  route/waypoints/loop kept by `tokenPlayerView(t, orders)`. Players now get
  `movers` too, through `moverVisibleToPlayers` + `moverPlayerView` (journey
  only for commanders, `where` always null: a content title could name a
  place they have not found, so the client names the hex from its own
  contents), and `settings.retinues` is cut to the groups they can see a
  member of or command. `token.route` accepts a commander: `route` = any
  waypoints and a patrol, `send` = one destination and never a loop, either
  may halt; `token.update` accepts `pace` (with `pace`) and `loop` (with
  `route`) and nothing else. Every order writes a DM-only `note` naming the
  character. Client: the player Movers panel appears once `movers` is
  non-empty; `ui.routeDraft.send` makes the next map click the destination.
  The integration `retinues` upsert keeps `playerVisibility`/`controllers`
  when the body omits them, so a re-seed does not wipe what the DM set.
- **Secret roads and trail notes (#197).** A road with `secret: true` is a
  road for movers and tracks for players. Ask `isPublicRoad` / `isSecretRoad`
  (shared `domain.ts`), never `trail.kind === 'road'`, when the question is
  "do players see this" or "is this found": the filter sends only public
  roads in `mapState.trails`, and `evaluateTrails`, the search path and
  `computeTrailSigns` treat a secret road like tracks (its `gate` applies,
  signs carry `route: true` so the client words them as a route).
  `roadIndex(trails, { secret })` leaves secret roads out by default, which
  is what keeps them out of party routing on the server (`exploredRoute`) and
  in the client (`journeyWorld`); `planRoute` passes
  `secret: group.secretRoads`. That group flag is off by default on purpose:
  a group the players command or can watch would trace the hidden way for
  them, and the filter blanks the flag for players.
  `Trail.notes` (`{id, text, gate}`, tracks and secret roads alike) are what
  a finder can tell, tier by tier. A note is only read at a cell the
  character has found, and is then known of the whole trail: the ids are
  stored on that cell's `TrailDiscovery.notes` and `computeTrailSigns`
  unions them per trail into `TrailSign.notes` (texts). Passive and auto
  note gates open in `evaluateTrails`; a rolled hex search opens any skill
  gate of its skill, on a cell found now or earlier (`noteTrailCell`).
  Because notes land on rows that may predate the operation, undo cannot just
  delete new rows: take `snapshotTrailNotes(runtime)` before anything that
  runs `evaluateTrails` inside an undoable operation and call what it returns
  in the undo. Delivery (`deliverTrailFinds`): `trail.found` to everyone for
  a new cell, and per note a `discovery` log line plus a `trail.note` event
  for the DM and the character's own seat only.
- **Trails are found along the walk, not only at the stop (#197).**
  `performTravel` hands each PC's walked hexes to `afterPartyMoved` →
  `evaluateTrails(..., walked)`, so tracks or a secret road crossed in the
  middle of a routed move are found at the crossing. A teleport passes no
  path. Content clues are still evaluated only where the party stops.
- **Standing journeys (#198).** A group stores `journey: {mapId, start,
  waypoints, loop}` (DM only: the filter nulls it for players). It is a
  template, not a live link: `followGroupJourney(runtime, token)`
  (`engine/travellers.ts`) copies it onto ONE token, and nothing follows a
  later edit until `group.reroute` does it on purpose (one undo entry). A
  member standing at `start` walks all of it; any other picks up the leg it
  stands on (`remainingWaypoints`, shared `rules/journey.ts`: within
  `JOURNEY_LEG_SLACK` hexes of detour from the line between two waypoints,
  ties to the later leg). A patrol keeps the whole circuit as its
  `waypoints` because the loop re-plans through them. Waypoints are restated
  with `convertHex` for a member on a connected map. Who inherits:
  `token.create` only with `journey: true` (the token manager's "Add member
  on route"; an ordinary add stays put), and the integration `tokens`
  endpoint for a NEW token whose body has no `routeTo` (`routeTo: []` means
  no route). That endpoint also places a new member at `journey.start` when
  it is given no position, and `labelSeries: true` always creates the next
  of a numbered series, counting labels on every map because movers change
  maps. A new token in a group copies `playerVisible` /
  `visibleThroughFog` from a member the group already has, so a hidden
  caravan cannot gain a visible member by omission; with no member to copy,
  `visibleThroughFog` defaults on only for kind `retinue`. The integration
  `retinues` upsert keeps `journey` when the body omits it, like the other
  in-app settings.
- **Cargo, delivery and the tally (#200).** `Token.cargo` (`{label, value}`
  or null; column `token.cargo`, JSON) is DM only: `tokenPlayerView` and
  `moverPlayerView` null it. A group has `onArrival` (`stay` | `deliver`) and
  `tally` (`delivered` / `lost` sums of cargo value, with member counts); the
  filter resets both for players. With `deliver`, `advanceTravellers` ends a
  finished, non-patrol route by `creditTally(…, 'delivered')` +
  `removeMover`, and records it as `TravellerMove.delivered` so
  `restoreTravellers` can `restoreMover` and take the cargo back off. A mover
  that only crossed maps this tick has not arrived. `token.intercept` is the
  same removal credited to `lost`, with its own undo entry. Three rules to
  keep: the tally moves by ARITHMETIC (`creditTally` with a sign), never by a
  saved snapshot, so several deliveries in one tick undo in any order;
  removal switches the mover's presence content off instead of deleting it,
  so discoveries survive an undo; and any new way a mover leaves the map for
  good should go through `removeMover` / `restoreMover`. The DM corrects the
  count through `group.update { tally }`. Deliveries log a DM-only `travel`
  line with `data.delivered`, `cargo` and the new `tally`; interceptions a
  DM-only `note` with `data.intercepted`. A campaign-specific goal (a
  threshold, a checklist) belongs in a private plugin reading
  `ctx.campaign.settings.retinues[].tally`.
- **The party meeting a mover (#199).** A group with `meetsParty` on reports
  it when a member and a PC token are in the same hex at the same moment
  (`engine/meetings.ts`). No chance roll: both sides are laid out as SPANS
  ("in this hex from minute A to minute B") and an overlap is a meeting. The
  dice decide surprise only (`rollSurprise`: each side's Stealth roll against
  the other's passive Perception, reaching it surprises; the group carries
  `stealth` and `passivePerception`, the party's come off the sheets, lowest
  Stealth and best Perception). `advanceTravellers` records every step with
  its clock minute (`TravellerMove.steps`), and the minute is EXACT:
  `clockAfterWindow` finds when the travel window has paid for the step, so a
  step never lands in the hours movers are not travelling. `runTravellers`
  calls `reportMeetings` on every tick: a DM-only `encounter` log line with
  `data.meeting`, `surprise` and the `rolls`, and `Token.lastMet` (column
  `token.last_met`, DM only, nulled for players) stamped on the mover.
  `TravellerTick.meetings` carries the stamps undo puts back. Two that already
  share a hex when the tick starts are not meeting, and a mover is not
  reported again within `MEETING_COOLDOWN_MINUTES` of its `lastMet`. A
  TRAVELLING party halts: `performTravel` calls `previewMeeting`, which runs
  the movers over the planned span with no dice, reads the first meeting, and
  puts everything back with `restoreTravellers` (plus the banked credit of
  movers that never stepped, which leave no move record). The party's steps
  are cut at that hex and the clock runs to the meeting minute, which can be
  later than the party's arrival (the mover rolls in while the party is still
  crossing). The real tick then covers only that stretch and reproduces the
  meeting, which is why the step loop has a hair of slack on `credit < cost`.
  The public travel line says "halted by an encounter" and never names the
  mover. Anything new that `advanceTravellers` mutates must be restorable by
  `restoreTravellers`, or the dry run will leak it.
- **Seeding from the wiki:** `scripts/seed-retinues.mjs` + `scripts/retinues.json`
  upsert retinues (`POST /api/integration/.../retinues`) and members
  (`POST .../tokens`, matched by label; `at` / `routeTo` resolve content
  titles on the map; members may override `travelMode`/`pace`). Re-run after
  editing the roster.

## Nested maps (step 1: placement, outline, projected content)

- **Content lives on one map and is never copied.** A child map records where
  it sits on its parent in `MapInfo.placement` (`{parentId, x, y, scale}`:
  child world pixels × scale + offset = parent world pixels) and which part
  of its rectangle is really the map in `MapInfo.outline` (a world-pixel
  polygon; fewer than 3 points = the whole image). Both are stored together
  in the map row's `nesting` JSON column and set with `map.nest` (cycles
  refused; deleting a parent detaches its children; campaign import remaps
  `parentId`). All the geometry is pure and unit-tested in
  `shared/rules/nesting.ts`; placements compose up the tree
  (`transformToAncestor`).
- **A parent shows its descendants' `showLabel` content through
  `mapState.projected`** (`runtime.projectedContents`, built in `mapState()`):
  `{q, r, mapName, content}` where `q/r` is the hex on the VIEWED map and
  `content` is the home map's record, untouched. Never merge these into
  `mapState.contents`: everything that reads `contents` (knowledge, senses,
  Inspect, region tools) assumes this map's hexes. Editing sends
  `content.upsert` with the record's own `mapId`/`q`/`r` — `ContentDialog`
  switches to that when `existing.mapId` is not the viewed map, and refuses
  hex painting there because the grids differ.
- **Players** get a projected item only when `contentPlayerView` would show
  it on its home map (the filter's `projected` branch), and prep mode
  projects from each child's frozen contents (`projectedContents(id, true)`
  in `applyPlayerFreeze`). New per-map player data that should surface on a
  parent needs both.
- **Client.** The engine draws projected items through the ordinary pin loop
  (as single points: their `area` is in the home map's hexes), the outline
  mask and child outlines in `nestG` (`drawNesting`), and the alignment
  overlay in `placeC` (`syncPlacing`). Aligning is `ui.placing`: the map
  manager's Nesting section opens the parent with the child's image layers
  (from the DM-only `/map-thumbs` endpoint, since a snapshot only carries the
  viewed map's layers) laid over it; a left drag moves it, Shift+wheel or the
  bar sizes it (`ui.placeScaleBy` is a request the engine answers, like
  `focusRequest`), and nothing is sent until Save. Drawing an outline is
  `ui.outlineDraft`; a point is added on release only if the pointer did not
  travel, so a drag still pans.
- **Outlines are drawn, not clicked.** In `ui.outlineDraft` mode a left drag
  is a freehand stroke: the engine keeps raw pointer samples in
  `outlineDown.pts` and paints them straight into `outlineStrokeG` (no store
  writes, no per-hex work while the pointer moves), then on release thins
  them with `simplifyPathTo` (RDP, ~2 screen px) and appends them to the
  draft in ONE store update. A click is a single corner; `strokes` records
  how many points each added so Undo takes back a whole stroke. Hex
  membership is never stored: `hexInsideOutline` tests a hex centre against
  the polygon when something asks.
- **Borders and crossings are derived, never authored.** `transformBetween`
  relates any two maps of one tree through their shared root, so a neighbour
  needs no pairing: `crossingAt(maps, mapId, hex)` says which map owns a hex
  that lies OUTSIDE `mapId`'s outline (the most detailed connected map whose
  outline covers that ground, else null) and `convertHex` restates a hex in
  another map's grid. Both maps need an outline; a map without one never
  hands anything over. The engine draws neighbours' outlines past the
  border (`drawNesting`, blue, "→ name") and Inspect offers "Open <map>",
  which arrives at the matching hex through `ui.pendingFocus`.
- **Movers cross on the walk.** A route is always in the mover's own map's
  hexes and may run on into the margin. `advanceTravellers` checks
  `crossingAt` after every step; on a hit the walk stops for that tick,
  `runtime.moveTokenToMap` carries the token (same id) to the matching hex,
  its waypoints are restated with `convertHex`, the rest is re-planned on the
  new map and banked minutes carry over. Presence content follows through
  `moveContentToMap` (footprint dropped: it was the old grid's). Tracks get
  one trail per map (`tracksOn`; ids are campaign-wide), journal entries are
  stamped with `mapId` and `token.report` reveals fog per map.
  `TravellerMove.crossed` / `waypointsBefore` / `trailId` are what
  `restoreTravellers` needs to undo a crossing — anything that keys a token
  by the map it WAS on (a stored undo closure, a panel) must look it up with
  `findToken` instead.
- **Ordering a journey to another map.** `token.route` takes an optional
  `mapId` naming the grid the waypoints are in; the client instead converts
  each click itself when the viewed map is not the mover's, so a draft stays
  in one frame. The destination map's DM snapshot carries
  `mapState.incoming` (`runtime.incomingRoutes`: the margin tail of routes
  on other maps that end on this one, restated here) and the engine dashes
  it from the border. Players get `incoming: []`.
- Not built yet: the PARTY crossing a border (party moves still stay on one
  map), neighbours' map images past the border (only outlines are ghosted),
  projected tokens/fog on parents, rotation in a placement, links between
  maps with no shared parent, and a tool to merge existing duplicate items.

## Logins and keeping a seat (first slice of #163)

- **A login owns seats; it is never a role.** Every auth check still resolves
  to a `SeatRecord` through the `hc_seat_<campaignId>` cookie (HTTP `getSeat`,
  the WS upgrade in `index.ts`, plugins, uploads). `seat.account_id` names the
  login a seat belongs to, and `resolveSeat` in `http/accounts.ts` is the one
  place the two meet: signed in + the account owns a seat here → that seat's
  cookie is set (new device, cleared cookies); signed in + an unowned cookie
  seat + no seat of the account's → the seat is bound. It runs in
  `GET /api/campaigns/:id` (the gate fetch) and `POST …/join`. A new entry
  point that should honour logins calls `resolveSeat`; nothing downstream
  needs to know accounts exist.
- **`Accounts` (`state/accounts.ts`) is a cache like `CampaignRuntime`**:
  `account` + `account_session` rows and the account→campaign index are read
  once (`Store` constructor on SQLite, `Store.create` inside `withReadCache`
  on Postgres) and only written afterwards. Passwords are scrypt; session
  cookies (`hc_session`) are stored as SHA-256 hashes. `campaignIdsFor` is a
  hint — seats get deleted — so confirm against `runtime.seats`.
- **Bind through `Store.linkSeat`**, not `runtime.setSeatAccount`, or the
  "your campaigns" index misses the campaign until restart.
- **Sign-out clears the seat cookies of seats the login owns** (otherwise the
  browser stays seated); cookie-only seats are left alone.
- **Revocation has to reach the seat, not just the session.** A seat cookie
  and an open WebSocket both outlive `hc_session` and never re-check it. So
  sign-out also calls `hub.dropSeat` (other signed-in devices reconnect; this
  browser cannot), and a password change rotates every owned seat's token
  (`runtime.rotateSeatToken`), re-issues it to the requesting browser only,
  and drops the connections. Anything new that revokes a login must do both.
- **Seat sign-in links** (`runtime.issueSeatLink` / `redeemSeatLink`) are
  one-time, 24h, in memory, minted by the DM (`POST …/seats/:seatId/link`) and
  spent by `POST …/seat-link` — a POST so a chat unfurl cannot burn one. A
  signed-in redeemer's login takes the seat over (forgotten-password path); a
  signed-out one leaves ownership alone. The client memoizes redemption per
  token because StrictMode runs the gate effect twice.
- `SeatPublic.hasLogin` is on the snapshot for everyone (the roster's 🔑);
  usernames and account ids are not, and `account_id` is stripped from exports.
- Not built: password reset without the DM (needs email), DM-side "forget
  this seat's login", merging a stray seat into the account's seat.
- Running the built client under `tsx watch`: rebuild the client and the
  server keeps serving the old `index.html` → blank page with a module MIME
  error. Restart the server after `pnpm --filter @hexcrawl/client build`.

## Backups: snapshots and the sidecar

- `engine/snapshots.ts` (`Snapshotter`, started in `index.ts`) writes a
  consistent copy of the SQLite file to `DATA_DIR/snapshots` through the
  driver's optional `backupTo` (better-sqlite3 online backup; absent on
  Postgres, which disables the feature). Due-ness comes from the file names on
  disk, never from uptime. A failure is logged and reported under `snapshot`
  in `/api/health` but does not fail the healthcheck.
- Shipping off-host is NOT the app's job: the `hex-crawl-backup` sidecar in
  `deploy/docker-compose.yml` reads `/data` read-only and writes to one folder
  of an NFS export. Keep NFS volumes off the app service (an unmountable NFS
  volume stops a container from starting) and keep the script inline in the
  compose file (no files bind-mounted from beside it). Rationale and restore
  steps: `deploy/RUNBOOK.md` §9d.
- Snapshot files are `hexcrawl-<YYYYMMDDTHHMMSSZ>.db` exactly; pruning only
  touches names of that shape. The sidecar ships any `hexcrawl-*.db` in the
  folder, so do not park other databases there.

## Plugins (sidebar extensions)

Campaign-specific features — a house-rule dice pool, letters that get filed on
the wiki — are **plugins**, not core changes. The authoring contract is
[plugins/AGENTS.md](../plugins/AGENTS.md); read it before writing one. What the
core side looks like:

- **Build-time, not run-time.** A plugin is a folder under top-level
  `plugins/` (a pnpm workspace package, so its files resolve `react`, `zod`
  and `@hexcrawl/*` normally). `scripts/plugins.mjs` runs before every
  `dev`/`typecheck`/`test`/`build`/`bundle` and writes two **gitignored**
  registries that statically import whatever is installed —
  `packages/{server,client}/src/plugins/registry.generated.ts`. "Cannot find
  module ./registry.generated.js" means the script did not run: invoke the
  package script (`pnpm --filter … typecheck`), not bare `tsc`/`vitest`.
- **Private plugins are gitignored** (everything in `plugins/` except
  `example-*`) and should live in the owner's own repo, mirrored in through
  `HEXCRAWL_PLUGINS_DIR`. A private plugin that exists only inside one
  worktree is exactly the uncommitted-work hazard the workflow rules are
  about — never leave one there.
- **Server**: `plugins/api.ts` (the contract: actions + `PluginContext`),
  `plugins/host.ts` (mounts `POST /api/campaigns/:id/plugins/:pluginId/:action`,
  does seat/enabled/dmOnly/zod checks, builds the context), `plugins/testing.ts`
  (`createPluginTestBed`). Plugin data is the `plugin_data` table, cached in
  `CampaignRuntime` (`getPluginData`/`setPluginData`) like everything else, and
  rides in backups (character ids inside keys/values are swapped textually on
  import).
- **Plugin data never touches the snapshot**, so `filterStateForViewer` has
  nothing to say about it: each action does its own per-viewer filtering, and
  clients refetch on the ephemeral `plugin.changed` event (`ctx.notify`). The
  one thing on the snapshot is `campaign.settings.plugins[id] = { enabled,
  config }` — and the filter blanks `config` for players.
- **`campaign.update` sanitizes plugin settings** against the manifest
  (`sanitizePluginSettingsPatch`): unknown plugin ids and keys are dropped,
  numbers clamped. `runtime.updateCampaign` merges per plugin id.
- **Wiki writes** go through `engine/wikiBot.ts`: a per-campaign MediaWiki bot
  login in `integration_secret` (`wikiBot`, set from Setup → Wiki write access,
  verified by logging in, never on a snapshot or in an export). Writes are
  serialized per campaign and retried once through a fresh login on
  session-shaped errors (`badtoken`, `assertuserfailed`, …) — MediaWiki
  sessions die without notice. The host is still derived from `wikiBaseUrl`;
  callers only choose titles. A write invalidates the read proxy's cache entry.
- **Integration secrets are cached in the runtime** now (`getSecret` no longer
  reads the database at request time, which would throw on Postgres).
- **Client**: `plugins/api.tsx` is the only thing a plugin may import from the
  client (`@hexcrawl/client/plugin-api`); `PanelShell` splices enabled plugin
  panels between the play panels and Build/Setup, inside an error boundary, and
  `PanelId` is now `BuiltinPanelId` or a `plugin:<pluginId>/<panelId>` string.
  `index.css` has an explicit `@source "../../../plugins"` because Tailwind's
  auto-detection skips gitignored and out-of-package files. The phone tab bar
  scrolls horizontally once plugins push it past what fits.
- Widening the plugin API is a core change: keep it generic, document it in
  `plugins/AGENTS.md`, and cover it in `plugins-host.test.ts`.

## Dev & verification

- `pnpm install`, then `pnpm dev` (server :3000, Vite client :5173, both on
  0.0.0.0). `pnpm typecheck`, `pnpm test`, `pnpm build`.
- Full-stack manual test without Vite: `pnpm build`, then run the server with
  `CLIENT_DIST=../client/dist PORT=<port>` — it serves the built client.
- `pnpm --filter @hexcrawl/server build` is the esbuild bundle
  (`dist/server.mjs`, run with `start`); the old `tsc` emit is gone — it could
  never run (shared is source-only) and cannot span the `plugins/` imports.
- The server binds `PORT` (default 3000); data lives in `DATA_DIR`
  (default `../../data` relative to `packages/server`, gitignored).

## Deployment

The production instance is a Docker container built from this repo
(multi-stage `Dockerfile`; esbuild-bundled server serving the built client).
Deploy artifacts live in `deploy/` (compose file, reverse-proxy example,
RUNBOOK). Operators keep instance specifics (hostnames, volumes, secrets)
outside this repo — see issue #71 for the config contract. Schema migrations
run automatically at boot; deploys are: rsync source → build image →
`docker compose up -d` → check `/api/health`.

**Deploy only a commit that is merged to `main` and pushed.** Never build the
image from a working tree with uncommitted changes, and before deploying
check `git worktree list` plus each worktree's `git status --short`: a dirty
worktree means someone's work is about to be dropped from production (or is
already only in production). Tag the previous image and back up `/data`
before every deploy (see `deploy/RUNBOOK.md`).

## Token manager (2026-12-26)

- **`TokenManagerWindow.tsx`** is where tokens and groups are created and
  edited, for every map. `ui.tokenManager` holds what it shows (a
  `TokenManagerView`) or null when closed; set it from anywhere to open the
  window on a given token or group. Build → Tokens and Movers keep their lists
  and link into it.
- It is **not modal**: only its ✕ closes it, and it folds to its title bar
  while the map is wanted (`routeDraft`, `movingTokenId`, picking a spawn hex,
  or another map-drawing mode). A new "click the map" mode belongs in that
  `picking` test, or the window will cover the map.
- `selectHex` does not open Information while the manager is open, and
  `focusToken` never changes the open panel. For a token that may be on
  another map use `showToken` (`viewMap.ts`), which centres after the switch.
  Both zoom in; `focusToken(token, { keepZoom: true })` only centres, which is
  what clicking a row in Build → Tokens does (its Focus button zooms).
- **`group.update`** edits a group and all its members in one step with one
  undo. `group` fields that members copy (colour, crest, glyph) are written to
  each; `travelMode`/`pace` reset each member to inherit. `members` patches the
  tokens directly. Do not edit a group through `campaign.update`: the members
  would keep their old look.
- The DM snapshot carries `offMapTokens` (tokens on the maps not being viewed,
  with `route` and `journal` emptied). It is always `[]` for players.
