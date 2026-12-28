import { InMemoryRoomRegistry } from './room-registry';
import type { RoomServer } from './room-server';

function makeRoom(code: string): RoomServer {
  return { room: { code } } as RoomServer;
}

describe('InMemoryRoomRegistry', () => {
  let registry: InMemoryRoomRegistry;

  beforeEach(() => {
    registry = new InMemoryRoomRegistry();
  });

  it('treats a missing code as absent', () => {
    expect(registry.get('nope')).toBeUndefined();
    expect(registry.has('nope')).toBe(false);
    expect(() => registry.delete('nope')).not.toThrow();
  });

  it('stores, retrieves and deletes rooms independently by their code', () => {
    const a = makeRoom('a');
    const b = makeRoom('b');
    registry.set(a);
    registry.set(b);
    expect(registry.get('a')).toBe(a);
    expect(registry.get('b')).toBe(b);

    registry.delete('a');

    expect(registry.has('a')).toBe(false);
    expect(registry.get('a')).toBeUndefined();
    expect(registry.has('b')).toBe(true);
  });

  it('overwrites an existing room on set', () => {
    const second = makeRoom('abc');
    registry.set(makeRoom('abc'));
    registry.set(second);
    expect(registry.get('abc')).toBe(second);
  });
});
