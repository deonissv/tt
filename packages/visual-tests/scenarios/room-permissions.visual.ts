import type { APIRequestContext, Page } from '@playwright/test';
import { ClientAction, ServerAction, type ServerActionMsg, type RoomPermissions } from '@tt/actions';
import type { RoomDto } from '@tt/dto';
import coordinates from '../fixtures/targeting/coordinates.json';
import { captureRoom, roomIsRunning, type Room } from '../support/api';
import { getActor, waitForActorStable, waitForRoomStable } from '../support/physics';
import { waitForClientReady, waitForRenderedFrames } from '../support/rendering';
import type { RoomConnection } from '../support/room-connection';
import { rotationChanged } from '../support/transforms';
import { expect, expectActorUnchanged, expectClientAction, test } from '../test';

test.use({ actorGuids: ['8ac7c6'] });

async function openMenu(page: Page) {
  await page.getByRole('button', { name: 'Open room menu' }).click();
  await expect(page.getByRole('dialog', { name: 'Room menu' })).toBeVisible();
}

async function readPermissions(request: APIRequestContext, room: Room): Promise<RoomPermissions> {
  const response = await request.get(`/api/v1/rooms/${room.roomCode}`, {
    headers: { Authorization: `Bearer ${room.authorToken}` },
  });
  await expect(response).toBeOK();
  return ((await response.json()) as RoomDto).permissions;
}

async function rotate(page: Page, connection: RoomConnection) {
  const point = coordinates.profiles.default['8ac7c6'];
  await page.locator('canvas').focus();
  await page.mouse.move(point[0], point[1]);
  await waitForRenderedFrames(page);
  await expectClientAction(connection, ClientAction.CW, () => page.keyboard.press('KeyE'), '8ac7c6');
}

async function expectDeniedRotation(page: Page, connection: RoomConnection, room: Room) {
  const before = getActor((await captureRoom(room)).state, '8ac7c6');
  const denied = connection.socket.waitForEvent('framereceived', {
    predicate: ({ payload }) => {
      const messages = JSON.parse(typeof payload === 'string' ? payload : payload.toString()) as ServerActionMsg[];
      return messages.some(message => message.type === ServerAction.PERMISSION_DENIED);
    },
  });
  await rotate(page, connection);
  await denied;
  await expect(page.getByText('The room owner has disabled this action.', { exact: true }).last()).toBeVisible();
  await expectActorUnchanged(room, before);
}

test(
  'room permissions menu handles loading, failed saves, retry, and owner visibility',
  { tag: ['@behavior:permissions', '@behavior:permissions-ui'] },
  async ({ player: { page }, guestPlayer, room, request, browserErrors }) => {
    const roomURL = `**/api/v1/rooms/${room.roomCode}`;
    await page.route(roomURL, route => route.fulfill({ status: 503, json: { message: 'Injected load failure' } }), {
      times: 1,
    });
    await openMenu(page);
    await expect(page.getByRole('status')).toContainText('Could not load permissions');
    await expect(page.getByRole('button', { name: 'Save permissions' })).toBeDisabled();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toBeHidden();

    await openMenu(page);
    await expect(page.getByRole('checkbox', { name: 'Rotate objects' })).toBeEnabled();
    const checkboxes = page.getByRole('checkbox');
    await expect(checkboxes).toHaveCount(6);
    for (const checkbox of await checkboxes.all()) await expect(checkbox).toBeChecked();
    await page.getByRole('checkbox', { name: 'Rotate objects' }).uncheck();
    expect((await readPermissions(request, room)).rotate, 'edits applied before saving').toBe(true);
    await page.route(
      `${roomURL}/permissions`,
      route => route.fulfill({ status: 503, json: { message: 'Injected save failure' } }),
      { times: 1 },
    );
    await page.getByRole('button', { name: 'Save permissions' }).click();
    await expect(page.getByRole('status')).toContainText('Could not save permissions');
    await expect(page.getByRole('checkbox', { name: 'Rotate objects' })).not.toBeChecked();
    expect((await readPermissions(request, room)).rotate).toBe(true);
    await page.getByRole('button', { name: 'Save permissions' }).click();
    await expect(page.getByRole('status')).toContainText('Permissions saved');
    expect((await readPermissions(request, room)).rotate).toBe(false);
    await page.keyboard.press('Escape');
    await openMenu(page);
    await expect(page.getByRole('checkbox', { name: 'Rotate objects' })).toBeEnabled();
    await expect(page.getByRole('checkbox', { name: 'Rotate objects' })).not.toBeChecked();

    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole('button', { name: 'Save permissions' }).scrollIntoViewIfNeeded();
    await expect(page.getByRole('button', { name: 'Save permissions' })).toBeInViewport();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toBeHidden();

    await openMenu(guestPlayer!.page);
    await expect(guestPlayer!.page.getByRole('heading', { name: 'Player permissions' })).toHaveCount(0);
    await expect(guestPlayer!.page.getByRole('button', { name: 'Save permissions' })).toHaveCount(0);
    await expect(guestPlayer!.page.getByRole('button', { name: 'Stop room' })).toHaveCount(0);
    await guestPlayer!.page.keyboard.press('Escape');
    // Only the two deliberately injected HTTP failures are expected. Keep all
    // unrelated browser errors visible to the shared fixture's assertion.
    expect(browserErrors).toEqual([
      expect.stringContaining('503 (Service Unavailable)'),
      expect.stringContaining('503 (Service Unavailable)'),
    ]);
    browserErrors.splice(0, 2);
  },
);

test(
  'room permissions block a guest, exempt the owner, and survive reconnect and room restart',
  { tag: ['@behavior:permissions', '@behavior:multiplayer', '@behavior:permissions-persistence'] },
  async ({ player: { page, connection }, guestPlayer, room, request }) => {
    const guest = guestPlayer!;
    await openMenu(page);
    await expect(page.getByRole('checkbox', { name: 'Rotate objects' })).toBeEnabled();
    await page.getByRole('checkbox', { name: 'Rotate objects' }).uncheck();
    await page.getByRole('button', { name: 'Save permissions' }).click();
    await expect(page.getByRole('status')).toContainText('Permissions saved');
    await page.keyboard.press('Escape');
    await expectDeniedRotation(guest.page, guest.connection, room);

    const beforeOwner = getActor((await captureRoom(room)).state, '8ac7c6');
    await rotate(page, connection);
    await waitForActorStable(room, '8ac7c6', rotationChanged, beforeOwner);

    await guest.page.reload();
    await waitForClientReady(guest.page);
    await waitForRoomStable(room);
    expect(guest.connection.connectionCount).toBe(2);
    await expectDeniedRotation(guest.page, guest.connection, room);

    await openMenu(page);
    await page.getByRole('button', { name: 'Stop room' }).click();
    await expect.poll(() => roomIsRunning(room), { timeout: 30_000 }).toBe(false);
    await expect(page).toHaveURL(/\/games\/?$/);
    await expect(guest.page).toHaveURL(/\/games\/?$/);
    const restart = await request.post(`/api/v1/rooms/start/${room.roomCode}`, {
      headers: { Authorization: `Bearer ${room.authorToken}` },
    });
    await expect(restart).toBeOK();
    for (const player of [page, guest.page]) {
      await player.goto(`/room/${room.roomCode}`);
      await waitForClientReady(player);
    }
    await waitForRoomStable(room);
    expect((await readPermissions(request, room)).rotate).toBe(false);
    await expectDeniedRotation(guest.page, guest.connection, room);

    await openMenu(page);
    await expect(page.getByRole('checkbox', { name: 'Rotate objects' })).toBeEnabled();
    await expect(page.getByRole('checkbox', { name: 'Rotate objects' })).not.toBeChecked();
    await page.getByRole('checkbox', { name: 'Rotate objects' }).check();
    await page.getByRole('button', { name: 'Save permissions' }).click();
    await expect(page.getByRole('status')).toContainText('Permissions saved');
    await page.keyboard.press('Escape');
    const beforeGuest = getActor((await captureRoom(room)).state, '8ac7c6');
    await rotate(guest.page, guest.connection);
    await waitForActorStable(room, '8ac7c6', rotationChanged, beforeGuest);
  },
);
