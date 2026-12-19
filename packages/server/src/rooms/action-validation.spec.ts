import { Logger } from '@nestjs/common';
import { ClientAction } from '@tt/actions';
import type { MockInstance } from 'vitest';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { parseClientActions } from './action-validation';

describe('parseClientActions', () => {
  let warn: MockInstance<Logger['warn']>;

  beforeEach(() => {
    warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('passes a well-formed batch through unchanged', () => {
    const actions = [
      { type: ClientAction.PICK_ACTOR, payload: 'box' },
      { type: ClientAction.MOVE_ACTOR, payload: { guid: 'box', position: [1.5, -2] } },
      { type: ClientAction.CURSOR, payload: [10, 20] },
      { type: ClientAction.SET_PICK_HEIGHT, payload: 2 },
      { type: ClientAction.SET_ROTATION_STEP, payload: Math.PI / 2 },
      { type: ClientAction.CLOSE, payload: null },
      { type: ClientAction.NICKNAME, payload: 'alice' },
    ];

    expect(parseClientActions(actions)).toEqual(actions);
  });

  it('drops malformed frames', () => {
    expect(parseClientActions('not-an-array')).toEqual([]);
    expect(parseClientActions(null)).toEqual([]);
    expect(parseClientActions(['junk', 42, null])).toEqual([]);
  });

  it('rejects non-finite and non-numeric move deltas', () => {
    const run = (position: unknown) =>
      parseClientActions([{ type: ClientAction.MOVE_ACTOR, payload: { guid: 'b', position } }]);

    expect(run([NaN, 1])).toEqual([]);
    expect(run(['1', 1])).toEqual([]);
    expect(run([Infinity, 1])).toEqual([]);
  });

  it.each([undefined, null, false, 1, 'move', {}, { guid: 'box' }])('rejects malformed move payload %j', payload => {
    expect(parseClientActions([{ type: ClientAction.MOVE_ACTOR, payload }])).toEqual([]);
  });

  it.each([undefined, null, false, 1, '', 'g'.repeat(65), ['box'], { length: 1 }])(
    'rejects move guid %j with otherwise valid coordinates',
    guid => {
      expect(parseClientActions([{ type: ClientAction.MOVE_ACTOR, payload: { guid, position: [1, 2] } }])).toEqual([]);
    },
  );

  describe.each([ClientAction.CURSOR, ClientAction.MOVE_ACTOR])('%s coordinates', type => {
    const action = (position: unknown) => ({
      type,
      payload: type === ClientAction.CURSOR ? position : { guid: 'box', position },
    });

    it.each(
      [
        undefined,
        null,
        '12',
        { 0: 1, 1: 2, length: 2 },
        [],
        [1],
        [1, 2, 3],
        [NaN, 1],
        [1, NaN],
        [Infinity, 1],
        [1, -Infinity],
        ['1', 2],
        [1, '2'],
        [true, 2],
        [1, null],
      ].map(position => ({ position })),
    )('rejects $position', ({ position }) => {
      expect(parseClientActions([action(position)])).toEqual([]);
    });

    it('preserves zero and negative coordinates without changing the input', () => {
      const input = action([0, -2.5]);
      expect(parseClientActions([input])).toEqual([input]);
      expect(input).toEqual(action([0, -2.5]));
    });
  });

  describe.each([ClientAction.SET_PICK_HEIGHT, ClientAction.SET_ROTATION_STEP])('%s payload', type => {
    it.each([undefined, null, false, '1', NaN, Infinity, -Infinity, [], {}])('rejects %j', payload => {
      expect(parseClientActions([{ type, payload }])).toEqual([]);
    });

    it.each([0, 0.5])('preserves the valid value %s', payload => {
      expect(parseClientActions([{ type, payload }])).toEqual([{ type, payload }]);
    });

    it('clamps a negative value to zero', () => {
      expect(parseClientActions([{ type, payload: -1 }])).toEqual([{ type, payload: 0 }]);
    });
  });

  it('clamps oversized move deltas', () => {
    const [msg] = parseClientActions([
      { type: ClientAction.MOVE_ACTOR, payload: { guid: 'b', position: [1000, -1000] } },
    ]);

    expect(msg).toEqual({ type: ClientAction.MOVE_ACTOR, payload: { guid: 'b', position: [25, -25] } });
  });

  it('clamps pick height and rotation step ranges', () => {
    const [low, high, step] = parseClientActions([
      { type: ClientAction.SET_PICK_HEIGHT, payload: -5 },
      { type: ClientAction.SET_PICK_HEIGHT, payload: 99 },
      { type: ClientAction.SET_ROTATION_STEP, payload: 100 },
    ]);

    expect(low).toEqual({ type: ClientAction.SET_PICK_HEIGHT, payload: 0 });
    expect(high).toEqual({ type: ClientAction.SET_PICK_HEIGHT, payload: 10 });
    expect(step).toEqual({ type: ClientAction.SET_ROTATION_STEP, payload: Math.PI * 2 });
  });

  it('rejects invalid guid payloads', () => {
    const run = (payload: unknown) => parseClientActions([{ type: ClientAction.FLIP, payload }]);

    expect(run('')).toEqual([]);
    expect(run(42)).toEqual([]);
    expect(run('g'.repeat(65))).toEqual([]);
    expect(run('card')).toEqual([{ type: ClientAction.FLIP, payload: 'card' }]);
  });

  describe.each([
    ClientAction.PICK_ITEM,
    ClientAction.PICK_ACTOR,
    ClientAction.RELEASE_ACTOR,
    ClientAction.ROLL,
    ClientAction.SHUFFLE,
    ClientAction.FLIP,
    ClientAction.CW,
    ClientAction.CCW,
  ])('%s guid', type => {
    it.each(['g', 'g'.repeat(64)])('accepts a guid at the length boundary', payload => {
      expect(parseClientActions([{ type, payload }])).toEqual([{ type, payload }]);
    });

    it.each([undefined, null, false, 1, '', 'g'.repeat(65), ['box'], { length: 1 }])(
      'rejects invalid guid %j',
      payload => {
        expect(parseClientActions([{ type, payload }])).toEqual([]);
      },
    );
  });

  it('accepts a move guid at the maximum length', () => {
    const action = { type: ClientAction.MOVE_ACTOR, payload: { guid: 'g'.repeat(64), position: [1, 2] } };
    expect(parseClientActions([action])).toEqual([action]);
  });

  it.each([undefined, null, false, 1, '', ['alice'], { length: 1 }])('rejects nickname %j', payload => {
    expect(parseClientActions([{ type: ClientAction.NICKNAME, payload }])).toEqual([]);
  });

  it.each([undefined, false, 0, '', [], {}])('rejects a close action with payload %j', payload => {
    expect(parseClientActions([{ type: ClientAction.CLOSE, payload }])).toEqual([]);
  });

  it('drops unknown action types', () => {
    expect(parseClientActions([{ type: 'HACK', payload: { guid: 'b' } }])).toEqual([]);
    expect(parseClientActions([{ type: 'HACK', payload: 'box' }])).toEqual([]);
  });

  it('keeps valid actions in order around rejected entries and reports the rejection count', () => {
    const first = { type: ClientAction.PICK_ACTOR, payload: 'box' };
    const second = { type: ClientAction.CURSOR, payload: [1, 2] };
    expect(parseClientActions([null, first, { type: 'HACK', payload: 'box' }, second, 42])).toEqual([first, second]);
    expect(warn).toHaveBeenCalledExactlyOnceWith('Rejected 3 malformed client actions');
  });

  it('reports a single rejected action', () => {
    expect(parseClientActions([{ type: ClientAction.FLIP, payload: '' }])).toEqual([]);
    expect(warn).toHaveBeenCalledExactlyOnceWith('Rejected 1 malformed client action');
  });

  it('does not warn for empty or valid batches', () => {
    expect(parseClientActions([])).toEqual([]);
    const action = { type: ClientAction.CLOSE, payload: null };
    expect(parseClientActions([action])).toEqual([action]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('truncates oversized batches', () => {
    const batch = Array.from({ length: 150 }, () => ({ type: ClientAction.PICK_ACTOR, payload: 'box' }));

    expect(parseClientActions(batch)).toHaveLength(100);
  });
});
