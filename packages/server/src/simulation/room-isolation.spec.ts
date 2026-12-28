import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Loader } from '@tt/loader';
import { MimeType } from '@tt/mime-resolver';
import { ActorType, type DeckState } from '@tt/states';
import { initHavok } from '../utils';
import { Deck } from './actors';
import { AssetsManager } from './actors/assets-manager';
import { SimulationFactory } from './simulation.factory';

function deck(guid: string): DeckState {
  return {
    type: ActorType.DECK,
    guid,
    name: guid,
    cards: ['bottom', 'top'].map(name => ({
      type: ActorType.CARD,
      guid: guid + name,
      name,
      faceURL: 'face',
      backURL: 'back',
      rows: 1,
      cols: 1,
      sequence: 0,
    })),
  };
}

beforeAll(async () => {
  await initHavok();
});
beforeEach(() => {
  const url = 'data:' + readFileSync(join(__dirname, '../../../../assets/Card.obj'), 'utf8');
  vi.spyOn(Loader, 'fetchFile').mockImplementation(path =>
    Promise.resolve(path === AssetsManager.CARD_MODEL_URL ? { url, mime: MimeType.OBJ } : null),
  );
});
afterEach(() => vi.restoreAllMocks());

it('keeps a drawn card and its remainder in the original room checkpoint after a second room opens', async () => {
  const factory = new SimulationFactory();
  const first = await factory.create({ actorStates: [deck('a')] });
  const second = await factory.create({});
  try {
    const source = first.actors[0];
    if (!(source instanceof Deck)) throw new Error('Expected the original deck');
    const card = await source.pickItem('drawer', 1);
    expect(card?.guid).toBe('atop');
    expect(
      first
        .toState()
        .actorStates?.map(actor => actor.guid)
        .sort(),
    ).toEqual(['abottom', 'atop']);
    expect(second.toState().actorStates).toEqual([]);
  } finally {
    first.dispose();
    second.dispose();
  }
});

it('loads simultaneous deck saves into their own rooms', async () => {
  const factory = new SimulationFactory();
  const rooms = await Promise.all(['a', 'b'].map(guid => factory.create({ actorStates: [deck(guid)] })));
  try {
    expect(rooms.map(room => room.actors.map(actor => actor.guid))).toEqual([['a'], ['b']]);
  } finally {
    rooms.forEach(room => room.dispose());
  }
});
