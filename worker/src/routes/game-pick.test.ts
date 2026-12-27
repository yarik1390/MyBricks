import { describe, it, expect } from 'vitest';
import { pickDailyRounds, VALUE_BANDS } from './game';

const pool = Array.from({ length: 400 }, (_, i) => ({
  set_num: `S${String(i).padStart(3, '0')}-1`,
  // Spread values 20..1499 so every band has sets.
  value: 20 + (i * 1479) / 399,
}));

describe('Price It daily pick', () => {
  it('gives five distinct sets, the same for the same day', () => {
    const a = pickDailyRounds(pool, '2026-12-27');
    const b = pickDailyRounds(pool, '2026-12-27');
    expect(a).toHaveLength(5);
    expect(new Set(a.map(s => s.set_num)).size).toBe(5);
    expect(a.map(s => s.set_num)).toEqual(b.map(s => s.set_num));
    expect(pickDailyRounds(pool, '2026-12-28').map(s => s.set_num)).not.toEqual(a.map(s => s.set_num));
  });

  it('mixes price bands instead of five expensive sets', () => {
    for (const day of ['2026-12-27', '2027-01-01', '2027-03-15']) {
      const picked = pickDailyRounds(pool, day);
      for (const [lo, hi] of VALUE_BANDS) {
        expect(picked.some(s => s.value >= lo && s.value < hi)).toBe(true);
      }
    }
  });

  it('still fills five rounds when a band is empty', () => {
    const narrow = pool.filter(s => s.value >= 150 && s.value < 400);
    expect(pickDailyRounds(narrow, '2026-12-27')).toHaveLength(5);
    expect(pickDailyRounds(narrow.slice(0, 3), '2026-12-27')).toHaveLength(3);
  });
});
