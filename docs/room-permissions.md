# Room permissions

The room owner opens the room menu with the button at the top right. Player permissions controls moving, drawing, flipping, rotating, rolling, and shuffling. All are enabled for a new room. Save permissions applies the changes to the running room and stores them for future resumes. Changes do not apply until saved.

Only the room owner can change these settings, and the owner bypasses player restrictions. Site administrator status does not confer ownership. Drawing also requires movement, since drawn items are placed in the player's hold. Revoking movement releases player holds, including container draws that were already loading. Releases and personal pick-height/rotation-step settings remain available. Denied actions show a local toast.

`PATCH /rooms/:code/permissions` requires authentication and all six boolean fields. Missing, non-boolean, or unknown fields are rejected. The server filters every incoming gameplay action against the current room policy before dispatching it. Permissions are stored in the Room permissions JSON column, independently of simulation saves. Apply the Prisma migration and regenerate the Prisma client when upgrading an existing deployment.

## Tabletop Simulator research

Existing research was found in the worktree collection at `tts-replication/ROOM-PERMISSION-MODEL.md` and `tts-replication/specs/16-permissions-moderation.md`. The former documents a static analysis of the installed TTS assembly, including 22 permission options, promoted-player bypass, host-local persistence, and enforcement call sites. It is static evidence, not a runtime test.

The official [permissions guide](https://kb.tabletopsimulator.com/host-guides/permissions/) documents Options → Permissions, checked action toggles, and unrestricted hosts and promoted players. The [player roles guide](https://kb.tabletopsimulator.com/getting-started/player-roles/) explains host ownership and promotion.

This implementation adopts the action-toggle panel and owner bypass. Its six controls correspond to actions currently implemented in TT. Ordinary grabbing and these gameplay actions do not all have equivalent toggles in TTS; the local research specifically finds Grab mode unrestricted at the permissions layer. TT intentionally allows room owners to restrict them. TT stores settings per room instead of using TTS's host-local preferences. Promotion, moderation, seats, and controls for tools that TT does not implement are outside this change.

## Regression coverage

`packages/client/src/simulation/SimulationRoom.test.ts` exercises denial-message delivery, buffering during scene loading, notification throttling, and callers without a notification callback.

`packages/visual-tests/scenarios/room-permissions.visual.ts` runs in the standard Playwright suite and CI. It uses the real application and database to check owner controls, loading and save failures with retry, unsaved edits, saved values on reopening, keyboard dismissal, mobile fit, and hidden controls for guests. Its multiplayer case checks server denial and unchanged actor state, owner bypass, guest reconnection, stopping and resuming a room, persisted enforcement, and re-enabling a guest action. HTTP failures are injected only in the error-handling case; the multiplayer and persistence case uses the real server throughout.

Run the permission browser cases with:

```sh
COMPOSE_PROJECT_NAME=tt-room-permissions-regression npm run test:visual -- --project=chromium-webgl --no-deps --grep @behavior:permissions
```

Run all unit tests with `npm run test:unit` and all API integration tests with `npm run test:e2e`.
