import { describe, it, expect, vi } from 'vitest';
import { withD1Retry } from './d1-retry';

describe('withD1Retry', () => {
  it('retries an overloaded database until it answers', async () => {
    const run = vi.fn()
      .mockRejectedValueOnce(new Error('D1_ERROR: D1 DB is overloaded. Requests queued for too long.'))
      .mockResolvedValueOnce('ok');
    expect(await withD1Retry(run, [0, 0])).toBe('ok');
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('gives up after the last delay and never retries a real SQL error', async () => {
    const busy = vi.fn().mockRejectedValue(new Error('D1 DB is overloaded'));
    await expect(withD1Retry(busy, [0, 0])).rejects.toThrow('overloaded');
    expect(busy).toHaveBeenCalledTimes(3);
    const bad = vi.fn().mockRejectedValue(new Error('D1_ERROR: no such column: x'));
    await expect(withD1Retry(bad, [0, 0])).rejects.toThrow('no such column');
    expect(bad).toHaveBeenCalledTimes(1);
  });
});
