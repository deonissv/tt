import { useActorFixtures } from '../../test/actor-fixtures';
import { ActorType, type ActorState, type BagState } from '@tt/states';
import { Client } from '../rooms/client';
import { ActionHandler } from './action-handler';
import { ServerBase } from './actors';
const fixtures = useActorFixtures();
const player = new Client({ userId: 1, username: 'player', code: 'player', roleId: 2 });
player.pickHeight = 2;
player.rotationStep = Math.PI / 2;

const actorState = (locked = false): ActorState => ({
  type: ActorType.ACTOR,
  guid: 'actor',
  name: 'actor',
  model: { meshURL: 'actor.obj' },
  locked,
});

const bagState = (size: number): BagState => ({
  type: ActorType.BAG,
  guid: 'bag',
  name: 'bag',
  containedObjects: Array.from({ length: size }, (_, index) => ({
    ...actorState(),
    guid: `item-${index}`,
  })),
});

const runtimeActor = (state: ActorState | BagState) => {
  const actor = state.type === ActorType.BAG ? fixtures.bag(state) : fixtures.actor(state);
  const spies = {
    pick: vi.spyOn(actor, 'pick').mockReturnValue(undefined),
    pickItem:
      state.type === ActorType.BAG && 'pickItem' in actor
        ? vi.spyOn(actor, 'pickItem').mockResolvedValue(null)
        : vi.fn(),
    shuffle:
      state.type === ActorType.BAG && 'shuffle' in actor
        ? vi.spyOn(actor, 'shuffle').mockReturnValue(undefined)
        : vi.fn(),
    move: vi.spyOn(actor, 'move').mockReturnValue(undefined),
    release: vi.spyOn(actor, 'release').mockReturnValue(undefined),
  };
  return Object.assign(actor, { spies });
};

describe('ActionHandler portable rules', () => {
  let handler: ActionHandler;

  beforeEach(() => {
    vi.clearAllMocks();
    handler = new ActionHandler();
    handler.client = player;
  });

  it('rejects picking a locked actor before invoking runtime behavior', () => {
    const actor = runtimeActor(actorState(true));
    handler.actors = [actor];

    handler.handlePickActor('actor');

    expect(actor.spies.pick).not.toHaveBeenCalled();
  });

  it('rejects extraction from an empty container before invoking runtime behavior', async () => {
    const actor = runtimeActor(bagState(0));
    handler.actors = [actor];

    await handler.handlePickItem('bag');

    expect(actor.spies.pickItem).not.toHaveBeenCalled();
  });

  it('allows extraction when portable container rules pass', async () => {
    const actor = runtimeActor(bagState(1));
    handler.actors = [actor];

    await handler.handlePickItem('bag');

    expect(actor.spies.pickItem).toHaveBeenCalledWith(
      player.code,
      player.pickHeight,
      undefined,
      player.connectionId,
      expect.any(Function),
    );
  });

  it('allows extraction from a locked container like Tabletop Simulator does', async () => {
    const lockedBag = { ...bagState(1), locked: true };
    const actor = runtimeActor(lockedBag);
    handler.actors = [actor];

    await handler.handlePickItem('bag');

    expect(actor.spies.pickItem).toHaveBeenCalledWith(
      player.code,
      player.pickHeight,
      undefined,
      player.connectionId,
      expect.any(Function),
    );
  });

  it('rejects grabbing a locked container before invoking runtime behavior', () => {
    const actor = runtimeActor({ ...bagState(1), locked: true });
    handler.actors = [actor];

    handler.handlePickActor('bag');

    expect(actor.spies.pick).not.toHaveBeenCalled();
  });

  it('requires at least two items before invoking shuffle behavior', () => {
    const actor = runtimeActor(bagState(1));
    handler.actors = [actor];

    handler.handleShuffle('bag');

    expect(actor.spies.shuffle).not.toHaveBeenCalled();
  });

  it('allows shuffle when portable container rules pass', () => {
    const actor = runtimeActor(bagState(2));
    handler.actors = [actor];

    handler.handleShuffle('bag');

    expect(actor.spies.shuffle).toHaveBeenCalledWith();
  });

  it('rejects container actions on an ordinary actor before calling unsupported methods', async () => {
    const actor = runtimeActor(actorState());
    handler.actors = [actor];

    await handler.handlePickItem('actor');
    handler.handleShuffle('actor');

    expect(actor.spies.pickItem).not.toHaveBeenCalled();
    expect(actor.spies.shuffle).not.toHaveBeenCalled();
  });

  it('does not add unsupported operations to the base actor', () => {
    expect(ServerBase.prototype).not.toHaveProperty('pickItem');
    expect(ServerBase.prototype).not.toHaveProperty('shuffle');
    expect(ServerBase.prototype).not.toHaveProperty('roll');
  });

  it.each([null, 'another-player'])('rejects moving and releasing a pawn held by %s', holder => {
    const actor = runtimeActor(actorState());
    actor.picked = holder;
    handler.actors = [actor];

    handler.handleMoveActor('actor', [1, 2]);
    handler.handleReleaseActor('actor');

    expect(actor.spies.move).not.toHaveBeenCalled();
    expect(actor.spies.release).not.toHaveBeenCalled();
  });

  it('allows the holding player to move and release the actor', () => {
    const actor = runtimeActor(actorState());
    actor.picked = player.code;
    handler.actors = [actor];

    handler.handleMoveActor('actor', [1, 2]);
    handler.handleReleaseActor('actor');

    expect(actor.spies.move).toHaveBeenCalledWith(1, 2);
    expect(actor.spies.release).toHaveBeenCalledWith();
  });
});
