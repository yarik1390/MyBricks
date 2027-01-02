// Per-user counters in the rate_limits table. One atomic upsert with RETURNING
// counts the hit and reads the new total, so concurrent requests can't both
// slip under a cap.

/** Start of the current UTC day or hour, as the ISO window key. */
export function windowStart(unit: 'day' | 'hour', now = new Date()): string {
  const d = new Date(now);
  if (unit === 'day') d.setUTCHours(0, 0, 0, 0);
  else d.setUTCMinutes(0, 0, 0);
  return d.toISOString();
}

/** Counts one hit for (subject, endpoint, window) and returns the new total. */
export async function countHit(db: D1Database, subject: string, endpoint: string, window: string): Promise<number> {
  const row = await db.prepare(`
    INSERT INTO rate_limits (user_id, endpoint, window_start, hit_count)
    VALUES (?, ?, ?, 1)
    ON CONFLICT (user_id, endpoint, window_start) DO UPDATE SET hit_count = rate_limits.hit_count + 1
    RETURNING hit_count
  `).bind(subject, endpoint, window).first<{ hit_count: number }>();
  return row?.hit_count ?? 0;
}
