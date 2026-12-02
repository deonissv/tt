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
- `../simulation/change-journal.ts` usage: `libs/simulation` puts an
  `ActorChangeJournal` on every scene; behavior functions (transform,
  roll, container) mark written GUIDs. The tick/save loops re-diff only
  marked GUIDs plus physically active bodies (one trailing update after
  rest) — at rest nothing is serialized.

## Consequences

- `SimulationRoom` (parent dir) is a transport facade only: its WebSocket
  server, client identity map, empty-room timeout, and URL patching of
  `STATE` payloads. Persistence and close run in a request queue so the
  sockets never close before the final save is issued.
- The worker thread inherits `process.env`; each thread initializes its
  own Havok instance and asset cache (`execArgv` is cleared — the worker
  bundle is self-contained).
- RoomsService.saveRoomState takes the save content explicitly; the host
  produces it on close.
