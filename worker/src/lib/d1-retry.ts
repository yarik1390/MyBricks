// D1 answers "D1 DB is overloaded. Requests queued for too long." when several
// jobs share a slot. It clears within seconds, so one such reply must not throw
// away a whole catalog import (weekly-import-sets, 2026-12-20). Only for
// statements that are safe to run twice.
const TRANSIENT = /overloaded|7429|too many requests queued|storage operation exceeded timeout|object to be reset|network connection lost/i;

export async function withD1Retry<T>(run: () => Promise<T>, delaysMs: number[] = [2000, 6000, 15000]): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await run();
    } catch (e) {
      if (i >= delaysMs.length || !TRANSIENT.test(String((e as Error)?.message ?? e))) throw e;
      await new Promise((r) => setTimeout(r, delaysMs[i]));
    }
  }
}
