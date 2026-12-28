import { TTSParser } from '../src';

describe('TTSParser - parseTransform', () => {
  beforeEach(() => {
    TTSParser.reset();
  });

  it.each(['Infinity', '-Infinity', 'NaN'])(
    'omits non-finite position components during simulation import: %s',
    value => {
      expect(
        TTSParser.parseTransform({
          posX: value,
          posY: 0,
          posZ: 0,
          rotX: 0,
          rotY: 0,
          rotZ: 0,
          scaleX: 1,
          scaleY: 1,
          scaleZ: 1,
        }),
      ).toEqual({ rotation: [0, 0, 0], scale: [1, 1, 1] });
    },
  );

  it.each([
    { sign: 'positive', position: [10, 20, 30], degrees: [45, 90, 180] },
    { sign: 'negative', position: [-10, -20, -30], degrees: [-45, -90, -180] },
    { sign: 'zero', position: [0, 0, 0], degrees: [0, 0, 0] },
  ])('should parse $sign position and rotation values', ({ position, degrees }) => {
    const [posX, posY, posZ] = position;
    const [rotX, rotY, rotZ] = degrees;
    expect(TTSParser.parseTransform({ posX, posY, posZ, rotX, rotY, rotZ, scaleX: 1, scaleY: 1, scaleZ: 1 })).toEqual({
      position,
      rotation: degrees.map(deg => (deg * Math.PI) / 180),
      scale: [1, 1, 1],
    });
  });
});
