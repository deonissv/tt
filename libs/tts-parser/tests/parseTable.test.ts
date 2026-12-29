import { CHESS5 } from '@tt/demo-saves';
import { TTSParser } from '../src';

describe('TTSParser - parseTable', () => {
  beforeEach(() => {
    TTSParser.reset();
  });

  it('should omit a missing table URL from the chess5 save state', () => {
    expect(TTSParser.parseTable(CHESS5.OBJ)).toEqual({
      type: 'CircleGlass',
    });
  });

  it.each([
    ['Table_Circular', 'Circle'],
    ['Table_Glass', 'CircleGlass'],
    ['Table_Hexagon', 'Hexagon'],
    ['Table_Octagon', 'Octagon'],
    ['Table_Poker', 'Poker'],
    ['Table_RPG', 'Rectangle'],
    ['Table_Custom', 'CustomRectangle'],
  ])('should map %s to the %s table type', (Table, type) => {
    const TableURL = 'http://example.com/table';
    expect(TTSParser.parseTable({ Table, TableURL })).toEqual({ type, url: TableURL });
  });

  it.each(['', 'Unknown_Table_Type'])('should return no table for type "%s"', Table => {
    expect(TTSParser.parseTable({ Table, TableURL: 'http://example.com/table' })).toBeNull();
  });
});
