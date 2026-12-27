import { describe, expect, it } from 'vitest';
import { displayMinifig, roundedEstimate } from './minifig-display';

const now = Date.parse('2026-12-26T12:00:00Z');
const fig = { fig_num: 'fig-1', current_value: 37.41, source: 'bricklink', ebay_value: 30, cached_at: '2026-12-26 01:00:00' };

describe('displayMinifig', () => {
  it('shows a BrickLink figure as it is for 24 hours', () => {
    expect(displayMinifig(fig, now)).toEqual(fig);
  });
  it('shows only a rounded, unnamed estimate afterwards', () => {
    expect(displayMinifig({ ...fig, cached_at: '2026-12-25 11:00:00' }, now)).toEqual({
      fig_num: 'fig-1', current_value: 35, source: null, ebay_value: null, cached_at: '2026-12-25 11:00:00', value_is_estimate: true,
    });
    expect(displayMinifig({ ...fig, cached_at: null }, now)).toMatchObject({ current_value: 35, source: null });
  });
  it('leaves unpriced figures alone and never rounds a price to zero', () => {
    expect(displayMinifig({ fig_num: 'x', current_value: null, source: null }, now)).toEqual({ fig_num: 'x', current_value: null, source: null });
    expect([0.12, 3.26, 12.4, 63, 214, 1290].map(roundedEstimate)).toEqual([0.5, 3.5, 12, 65, 210, 1300]);
  });
});
