import { ActorType, type DeckState } from '@tt/states';
import { ClientAction } from '@tt/actions';
import coordinates from '../fixtures/targeting/coordinates.json';
import { captureRoom } from '../support/api';
import { getActor, waitForActorStable, waitForRoomStable } from '../support/physics';
import { positionChanged } from '../support/transforms';
import { waitForClientReady, waitForRenderedFrames } from '../support/rendering';
import { expect, test, expectClientAction, expectMatchingCanvases } from '../test';

for (const variant of ['default', 'face-down-deck', 'depleting-containers'] as const) {
  test.describe(() => {
    test.use({ actorGuids: ['fb31d5'], fixtureVariant: variant });
    test(`card/deck lifecycle: draw and return to ${variant}`, async ({
      player: { page, connection },
      guestPlayer,
      room,
    }, testInfo) => {
      const initial = (await captureRoom(room)).state;
      const deck = initial.actorStates![0] as DeckState;
      const faceDown = variant === 'face-down-deck';
      const drawnGuid = (faceDown ? deck.cards[0] : deck.cards.at(-1))!.guid;
      const start =
        coordinates.profiles[faceDown ? 'face-down-deck' : variant === 'depleting-containers' ? variant : 'default']
          .fb31d5;
      await page.locator('canvas').focus();
      await page.mouse.move(start[0], start[1]);
      await waitForRenderedFrames(page);
      await expectClientAction(connection, ClientAction.PICK_ITEM, () => page.keyboard.press('KeyG'), deck.guid);
      await expect
        .poll(async () => (await captureRoom(room)).state.actorStates?.some(actor => actor.guid === drawnGuid))
        .toBe(true);
      // A two-card deck must become two real cards, including for the observer.
      if (deck.cards.length === 2) {
        await expect
          .poll(async () => (await captureRoom(room)).state.actorStates?.map(actor => actor.type))
          .toEqual([ActorType.CARD, ActorType.CARD]);
      }
      await expect(async () => {
        await expectClientAction(
          connection,
          ClientAction.MOVE_ACTOR,
          () => page.mouse.move(start[0] + 0.1, start[1]).then(() => page.mouse.move(start[0], start[1])),
          drawnGuid,
          1_000,
        );
      }).toPass({ timeout: 30_000, intervals: [100] });
      // Release above the remainder to rebuild the original deck.
      await page.mouse.down();
      await expectClientAction(connection, ClientAction.RELEASE_ACTOR, () => page.mouse.up(), drawnGuid);
      await expect.poll(async () => (await captureRoom(room)).state.actorStates?.length).toBe(1);
      const after = (await waitForRoomStable(room)).state.actorStates![0] as DeckState;
      expect(after.type).toBe(ActorType.DECK);
      expect(after.guid).not.toBe(deck.guid);
      expect(after.cards.map(card => card.guid)).toEqual(deck.cards.map(card => card.guid));
      expect(after.transformation!.position![1]).toBeGreaterThan(0.85);
      await expectMatchingCanvases(testInfo, `returned-${variant}`, [page, guestPlayer!.page]);
      // A fresh state load must agree with the live remove/spawn transitions.
      await guestPlayer!.page.reload();
      await waitForClientReady(guestPlayer!.page);
      await expectMatchingCanvases(testInfo, `rejoined-${variant}`, [page, guestPlayer!.page]);
    });
  });
}

test.describe(() => {
  test.use({ actorGuids: ['fb31d5', '8ac7c6'], fixtureVariant: 'group-decks' });
  test('card/deck lifecycle: drop a deck onto another deck', async ({
    player: { page, connection },
    guestPlayer,
    room,
  }, testInfo) => {
    const before = (await captureRoom(room)).state.actorStates! as DeckState[];
    const target = coordinates.profiles.default.fb31d5;
    const source = coordinates.profiles.default['8ac7c6'];
    await page.locator('canvas').focus();
    await page.mouse.move(source[0], source[1]);
    await expectClientAction(connection, ClientAction.PICK_ACTOR, () => page.mouse.down(), '8ac7c6');
    await expectClientAction(
      connection,
      ClientAction.MOVE_ACTOR,
      () => page.mouse.move(target[0], target[1], { steps: 30 }),
      '8ac7c6',
    );
    // Dragging preserves the grab offset. Measure how screen movements change
    // the held deck's world position, then align its center with the destination.
    const beforeSource = before.find(actor => actor.guid === '8ac7c6')!;
    const held = getActor((await waitForActorStable(room, '8ac7c6', positionChanged, beforeSource)).state, '8ac7c6');
    await page.mouse.move(target[0] + 10, target[1]);
    const movedX = getActor((await waitForActorStable(room, '8ac7c6', positionChanged, held)).state, '8ac7c6');
    await page.mouse.move(target[0] + 10, target[1] + 10);
    const movedY = getActor((await waitForActorStable(room, '8ac7c6', positionChanged, movedX)).state, '8ac7c6');
    const initialPosition = held.transformation!.position!;
    const xPosition = movedX.transformation!.position!;
    const currentPosition = movedY.transformation!.position!;
    const destination = before.find(actor => actor.guid === 'fb31d5')!.transformation!.position!;
    const ax = (xPosition[0] - initialPosition[0]) / 10;
    const az = (xPosition[2] - initialPosition[2]) / 10;
    const bx = (currentPosition[0] - xPosition[0]) / 10;
    const bz = (currentPosition[2] - xPosition[2]) / 10;
    const determinant = ax * bz - az * bx;
    expect(Math.abs(determinant)).toBeGreaterThan(0.0001);
    const dx = destination[0] - currentPosition[0];
    const dz = destination[2] - currentPosition[2];
    await page.mouse.move(
      target[0] + 10 + (dx * bz - dz * bx) / determinant,
      target[1] + 10 + (ax * dz - az * dx) / determinant,
      { steps: 10 },
    );
    await expect
      .poll(async () => {
        const state = (await captureRoom(room)).state.actorStates!;
        const from = state.find(actor => actor.guid === '8ac7c6')!.transformation!.position!;
        const to = state.find(actor => actor.guid === 'fb31d5')!.transformation!.position!;
        return Math.hypot(from[0] - to[0], from[2] - to[2]);
      })
      .toBeLessThan(0.3);
    await expectClientAction(connection, ClientAction.RELEASE_ACTOR, () => page.mouse.up(), '8ac7c6');
    await expect.poll(async () => (await captureRoom(room)).state.actorStates?.length).toBe(1);
    const grouped = (await waitForRoomStable(room)).state.actorStates![0] as DeckState;
    const cards = before.flatMap(deck => deck.cards.map(card => card.guid)).sort();
    expect(grouped.type).toBe(ActorType.DECK);
    expect(grouped.cards.map(card => card.guid).sort()).toEqual(cards);
    await expectMatchingCanvases(testInfo, 'grouped-decks', [page, guestPlayer!.page]);
  });
});
