# Sim room hosts (phase 2)

The room loop runs headless, one room per execution unit, behind a
serializable boundary (actor-architecture phase-2; constraints C2/C7 in
`architecture-wip-20260816/docs/actor-architecture-phase-1.md`).

## Layout

- `sim-room-host.ts` — the loop: simulation, action handling, sync tick,
  save cadence, close. No sockets, no Prisma, no NestJS. Inputs are
  `SimRoomCommand`s, outputs are `SimRoomRequest`s — everything survives
  `structuredClone`.
- `sim-room-launcher.ts` — picks where the host runs. Default is a
  dedicated `worker_threads` Worker per room (the webpack build emits
  `sim-worker.js` next to `main.js`); `SIM_ROOM_MODE=inthread` forces
  in-process, and tests (plus a missing worker entry) fall back
  automatically. `SIM_WORKER_ENTRY` overrides the worker script path.
- `sim-worker.ts` — worker entry: per-thread bootstrap (Havok wasm init,
  `Loader.registerFileFetcher` with a plain `AssetFetcher`, logger), then
  serves the command protocol over `parentPort`.
- `in-process-sim-room-handle.ts` / `worker-sim-room-handle.ts` —
  main-thread handles with one interface (`SimRoomHandle`): commands in,
  requests out via `onRequest`.
- `libs/simulation/src/lib/change-journal.ts` puts an `ActorChangeJournal`
  on every scene. Actor creation, removal, state updates, and behavior
  writes mark GUIDs. Ticks serialize only marked actors and physically
  active bodies, with one trailing update after rest. A periodic save
  snapshots the room only when it changed; idle ticks and saves do not
  serialize actors. The delivered pose remains the baseline so tiny
  movements accumulate until they reach protocol precision.

## Consequences

- `SimulationRoom` (parent dir) is a transport facade only: its WebSocket
  server, client identity map, empty-room timeout, and URL patching of
  `STATE` payloads. Persistence and close run in a request queue so the
  sockets never close before the final save succeeds. Live state, broadcasts,
  and per-client messages bypass that queue.
- The worker thread inherits `process.env`; each thread initializes its
  own Havok instance and asset cache (`execArgv` is cleared — the worker
  bundle is self-contained).
- Progress saves allow one request in flight. A `progress-saved` command
  advances the baseline only on success; failures retry on the next save
  interval, including in idle rooms. Changes during a pending save remain dirty.
- RoomsService.saveRoomState takes the save content explicitly; the host
  produces it on close. Actors that failed to load keep their GUIDs and
  original saved state in the final snapshot. They stay out of live updates.
- Within one server process, a resume reserves the canonical room code
  before reading progress. Concurrent starts are rejected until the room
  closes and all writes from the previous host settle.
- A failed final save or action drain resumes the host's sync/save timers
  before the facade accepts more actions. Shutdown can then be retried.
- Worker startup errors and unexpected exits close the room's sockets and
  remove it from the room registry. The last durable save remains available
  for resumption; unsaved state cannot be recovered from a dead worker.
