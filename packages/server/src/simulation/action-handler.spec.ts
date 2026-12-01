import { CreateBox, Logger, Mesh } from '@babylonjs/core';
import { ClientAction } from '@tt/actions';
import { ActorType, type UnknownActorState } from '@tt/states';
import { wait } from '@tt/utils';
import { getPhSim } from '../../test/testUtils';
import { Client } from '../rooms/client';
import { initHavok } from '../utils';
import { ActionHandler } from './action-handler';
import { Bag, Card, Deck, ServerBase, Tile, TileStack } from './actors';
import { ServerActorBuilder } from './serverActorBuilder';

const PICK_HIGHT = 1;

describe('handleAction', () => {
  let actionHandler: ActionHandler;

  beforeAll(async () => {
    Logger.LogLevels = 0;

    await initHavok();
  });

  beforeEach(() => {
    actionHandler = new ActionHandler();
  });

  describe('PICK_ACTOR', () => {
    it('should picked actor raise actor on pick', async () => {
      const sim = getPhSim();
      new ServerBase(
        {
          type: ActorType.ACTOR,
          guid: 'box',
          name: 'box',
          transformation: { position: [0, 0.6, 0] },
          model: { meshURL: '' },
        },
        CreateBox('box', { size: 1 }),
      );
      sim.start();
      actionHandler.actors = sim.actors;
      actionHandler.client = new Client({
        code: 'client',
        roleId: 1,
        userId: 1,
        username: 'client',
      });
      actionHandler.client.pickHeight = PICK_HIGHT;

      await wait(100);
      actionHandler.handlePickActor('box');
      await wait(500);

      const state = sim.toState();
      const box = state.actorStates!.find(actor => actor.guid === 'box');
      expect(box!.transformation!.position![1]).toBeCloseTo(0.55 + PICK_HIGHT);
    });

    it('should raise picked actor once on several picks', async () => {
      const sim = getPhSim();
      new ServerBase(
        {
          type: ActorType.ACTOR,
          guid: 'box',
          name: 'box',
          transformation: { position: [0, 0.6, 0] },
          model: { meshURL: '' },
        },
        CreateBox('box', { size: 1 }),
      );
      sim.start();
      actionHandler.actors = sim.actors;
      actionHandler.client = new Client({
        code: 'client',
        roleId: 1,
        userId: 1,
        username: 'client',
      });
      actionHandler.client.pickHeight = PICK_HIGHT;

      await wait(100);
      actionHandler.handlePickActor('box');
      await wait(10);
      actionHandler.handlePickActor('box');
      await wait(10);
      actionHandler.handlePickActor('box');
      await wait(100);

      const state = sim.toState();
      const box = state.actorStates!.find(actor => actor.guid === 'box');
      expect(box!.transformation!.position![1]).toBeCloseTo(0.55 + PICK_HIGHT);
    });
  });

  describe('RELEASE_ACTOR', () => {
    it('should do nothing on release of non picked actor', () => {
      const sim = getPhSim();
      const box = new ServerBase(
        {
          type: ActorType.ACTOR,
          guid: 'box',
          name: 'box',
          transformation: { position: [0, 0.6, 0] },
          model: { meshURL: '' },
        },
        CreateBox('box', { size: 1 }),
      );
      actionHandler.actors = sim.actors;
      actionHandler.client = new Client({
        code: 'client',
        roleId: 1,
        userId: 1,
        username: 'client',
      });
      actionHandler.client.pickHeight = PICK_HIGHT;

      const before = sim.toState();
      const collisionCallback = vi.spyOn(box.body, 'setCollisionCallbackEnabled');

      try {
        actionHandler.handleReleaseActor('box');

        expect(sim.toState()).toEqual(before);
        expect(collisionCallback).not.toHaveBeenCalled();
      } finally {
        sim.engine.dispose();
      }
    });

    it('should return to previous state after pick - release', async () => {
      const sim = getPhSim();
      new ServerBase(
        {
          type: ActorType.ACTOR,
          guid: 'box',
          name: 'box',
          transformation: { position: [0, 0.6, 0] },
          model: { meshURL: '' },
        },
        CreateBox('box', { size: 1 }),
      );
      sim.start();
      actionHandler.actors = sim.actors;
      actionHandler.client = new Client({
        code: 'client',
        roleId: 1,
        userId: 1,
        username: 'client',
      });
      actionHandler.client.pickHeight = PICK_HIGHT;

      await wait(300);
      actionHandler.handlePickActor('box');
      await wait(10);
      actionHandler.handleReleaseActor('box');
      await wait(500);

      const state = sim.toState();
      const box = state.actorStates!.find(actor => actor.guid === 'box');
      expect(box!.transformation!.position![1]).toBeCloseTo(0.55);
    });
  });

  describe('releaseHeld', () => {
    it('releases only the actors held by the given client', async () => {
      const sim = getPhSim();
      new ServerBase(
        {
          type: ActorType.ACTOR,
          guid: 'box',
          name: 'box',
          transformation: { position: [0, 0.6, 0] },
          model: { meshURL: '' },
        },
        CreateBox('box', { size: 1 }),
      );
      new ServerBase(
        {
          type: ActorType.ACTOR,
          guid: 'other',
          name: 'other',
          transformation: { position: [3, 0.6, 0] },
          model: { meshURL: '' },
        },
        CreateBox('other', { size: 1 }),
      );
      sim.start();
      const holder = new Client({ code: 'holder', roleId: 1, userId: 1, username: 'holder' });
      const other = new Client({ code: 'other', roleId: 1, userId: 2, username: 'other' });

      await wait(100);
      await actionHandler.handleActions([{ type: ClientAction.PICK_ACTOR, payload: 'box' }], sim.actors, holder);
      // Simulate another player holding the second actor.
      sim.actors.find(actor => actor.guid === 'other')!.picked = other.code;

      actionHandler.releaseHeld(holder, sim.actors);

      expect(sim.actors.find(actor => actor.guid === 'box')!.picked).toBeNull();
      expect(sim.actors.find(actor => actor.guid === 'other')!.picked).toBe(other.code);
    });
  });

  describe('MOVE_ACTOR', () => {
    it('should not move non picked actor', async () => {
      const sim = getPhSim();
      new ServerBase(
        {
          type: ActorType.ACTOR,
          guid: 'box',
          name: 'box',
          transformation: { position: [0, 0.6, 0] },
          model: { meshURL: '' },
        },
        CreateBox('box', { size: 1 }),
      );
      sim.start();
      actionHandler.actors = sim.actors;
      actionHandler.client = new Client({
        code: 'client',
        roleId: 1,
        userId: 1,
        username: 'client',
      });
      actionHandler.client.pickHeight = PICK_HIGHT;

      await wait(100);
      actionHandler.handleMoveActor('box', [1, 0]);

      await wait(500);

      const state = sim.toState();
      const box = state.actorStates!.find(actor => actor.guid === 'box');
      expect(box!.transformation!.position![0]).toBeCloseTo(0);
      expect(box!.transformation!.position![1]).toBeCloseTo(0.55);
      expect(box!.transformation!.position![2]).toBeCloseTo(0);
    });

    it('should move picked actor', async () => {
      const sim = getPhSim();
      new ServerBase(
        {
          type: ActorType.ACTOR,
          guid: 'box',
          name: 'box',
          transformation: { position: [0, 0.6, 0] },
          model: { meshURL: '' },
        },
        CreateBox('box', { size: 1 }),
      );
      sim.start();
      actionHandler.actors = sim.actors;
      actionHandler.client = new Client({
        code: 'client',
        roleId: 1,
        userId: 1,
        username: 'client',
      });
      actionHandler.client.pickHeight = PICK_HIGHT;

      await wait(100);
      actionHandler.handlePickActor('box');
      actionHandler.handleMoveActor('box', [1, 0]);
      actionHandler.client.pickHeight = PICK_HIGHT;

      await wait(500);

      const state = sim.toState();
      const box = state.actorStates!.find(actor => actor.guid === 'box');
      expect(box!.transformation!.position![0]).toBeCloseTo(1);
      expect(box!.transformation!.position![1]).toBeCloseTo(0.55 + PICK_HIGHT);
      expect(box!.transformation!.position![2]).toBeCloseTo(0);
    });
  });

  describe('PICK_ITEM', () => {
    it('should spawn tile object', async () => {
      vi.spyOn(ServerActorBuilder, 'buildTile').mockImplementation(() => {
        return Promise.resolve(
          new Tile(
            {
              type: ActorType.TILE,
              tileType: 0,
              guid: 'tile',
              name: 'tile',
              faceURL: '',
            },
            CreateBox('box', { size: 1 }),
          ),
        );
      });
      const sim = getPhSim();

      new TileStack(
        {
          type: ActorType.TILE_STACK,
          tileType: 0,
          faceURL: 'https://i.imgur.com/1I4Z1Zb.png',
          guid: 'tileStack',
          name: 'tileStack',
          size: 3,
        },
        CreateBox('box', { size: 1 }),
      );
      sim.start();
      actionHandler.actors = sim.actors;
      actionHandler.client = new Client({
        code: 'client',
        roleId: 1,
        userId: 1,
        username: 'client',
      });
      actionHandler.client.pickHeight = PICK_HIGHT;

      await wait(100);
      await actionHandler.handlePickItem('tileStack');

      await wait(500);

      expect(sim.actors.length).toBe(2);
      expect((sim.actors[0] as TileStack).size).toBe(2);
    });

    it('replaces a two-card deck with the drawn card and its remainder', async () => {
      vi.spyOn(ServerActorBuilder, 'buildCard').mockImplementation(() => {
        return Promise.resolve(
          new Card(
            {
              type: ActorType.CARD,
              guid: 'card',
              name: 'card',
              faceURL: '',
              backURL: '',
              rows: 1,
              cols: 1,
              sequence: 0,
            },
            new Mesh('cardMesh'),
          ),
        );
      });

      const sim = getPhSim();
      new Deck(
        {
          guid: 'deck',
          name: 'deck',
          type: ActorType.DECK,
          cards: [
            {
              type: ActorType.CARD,
              guid: 'card',
              name: 'card',
              faceURL: '',
              backURL: '',
              cols: 1,
              rows: 1,
              sequence: 0,
            },
            {
              type: ActorType.CARD,
              guid: 'card',
              name: 'card',
              faceURL: '',
              backURL: '',
              cols: 1,
              rows: 1,
              sequence: 0,
            },
          ],
        },
        new Mesh('deckMesh'),
      );

      sim.start();
      actionHandler.actors = sim.actors;
      actionHandler.client = new Client({
        code: 'client',
        roleId: 1,
        userId: 1,
        username: 'client',
      });
      actionHandler.client.pickHeight = PICK_HIGHT;

      await wait(100);
      await actionHandler.handlePickItem('deck');

      await wait(500);
      expect(sim.actors.length).toBe(2);
      expect(sim.actors.every(actor => actor instanceof Card)).toBe(true);
      expect(new Set(sim.actors.map(actor => actor.guid)).size).toBe(2);

      const state = sim.toState();
      expect(state.actorStates!.length).toBe(2);
    });

    it('should draw fresh copies from an infinite bag without emptying it', async () => {
      const built: UnknownActorState[] = [];
      vi.spyOn(ServerActorBuilder, 'buildTile').mockImplementation(state => {
        built.push(state);
        return Promise.resolve(
          new Tile(
            {
              type: ActorType.TILE,
              tileType: 0,
              guid: state.guid,
              name: 'tile',
              faceURL: '',
            },
            CreateBox(`tile-${built.length}`, { size: 1 }),
          ),
        );
      });
      const sim = getPhSim();

      new Bag(
        {
          type: ActorType.BAG,
          guid: 'infbag',
          name: 'infbag',
          infinite: true,
          transformation: { position: [0, 0.6, 0] },
          model: { meshURL: '' },
          containedObjects: [
            {
              type: ActorType.TILE,
              tileType: 0,
              guid: 'coin',
              name: 'coin',
              faceURL: '',
              transformation: { position: [0, 0.6, 0] },
            },
          ],
        },
        CreateBox('infbag', { size: 1 }),
      );
      sim.start();
      actionHandler.actors = sim.actors;
      actionHandler.client = new Client({
        code: 'client',
        roleId: 1,
        userId: 1,
        username: 'client',
      });
      actionHandler.client.pickHeight = PICK_HIGHT;

      await wait(100);
      await actionHandler.handlePickItem('infbag');
      await wait(300);
      await actionHandler.handlePickItem('infbag');
      await wait(300);

      expect(built).toHaveLength(2);
      expect(built[0].guid).not.toBe(built[1].guid);
      expect(built.every(state => state.guid !== 'coin')).toBe(true);
      const bag = sim.actors.find(actor => actor.guid === 'infbag');
      if (!(bag instanceof Bag)) throw new Error('Expected the infinite bag actor');
      expect(bag.toState().containedObjects.map(item => item.guid)).toEqual(['coin']);
      expect(sim.actors.filter(actor => built.some(state => state.guid === actor.guid))).toHaveLength(2);
    });
  });

  describe('PICK_START', () => {
    it('should spawn object', async () => {
      vi.spyOn(ServerActorBuilder, 'buildTile').mockImplementation(() => {
        return Promise.resolve(
          new Tile(
            {
              type: ActorType.TILE,
              tileType: 0,
              guid: 'tile',
              name: 'tile',
              faceURL: '',
            },
            CreateBox('box', { size: 1 }),
          ),
        );
      });
      const sim = getPhSim();

      new TileStack(
        {
          type: ActorType.TILE_STACK,
          tileType: 0,
          faceURL: 'https://i.imgur.com/1I4Z1Zb.png',
          guid: 'tileStack',
          name: 'tileStack',
          size: 3,
        },
        CreateBox('box', { size: 1 }),
      );
      sim.start();
      actionHandler.actors = sim.actors;
      actionHandler.client = new Client({
        code: 'client',
        roleId: 1,
        userId: 1,
        username: 'client',
      });
      actionHandler.client.pickHeight = PICK_HIGHT;

      await wait(100);
      await actionHandler.handlePickItem('tileStack');

      await wait(500);

      expect(sim.actors.length).toBe(2);
      expect((sim.actors[0] as TileStack).size).toBe(2);
    });
  });
});
