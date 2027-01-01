import type { Env } from '../types';
import { runServiceTest } from '../lib/service-tests';
import { recordIntegrationAttempt, clearIntegrationBlock, type IntegrationName } from '../lib/integration-health';
import { configuredFirecrawlKeys, recoverFirecrawlKeys } from '../lib/firecrawl-keys';
import { firecrawlEnabled } from '../lib/pricing-flags';

// Daily health probes. Admin > Overview judges each service by the last real
// call it saw, so a service that is only used on demand (push, a fallback AI
// provider) went "stale" after two quiet days, and a revoked key was only
// noticed when a user's scan tripped over it. These probes are free key or
// reachability checks (no tokens, no metered credits), recorded like any other
// call, so the panel always has same-day evidence and a fixed key clears its
// issue (and its routing block) by itself within a day.
//
// Not probed here: services with hourly real traffic (BrickLink, eBay, Bright
// Data) and Amazon, whose own job records every call once it is switched on.
export const PROBED: Array<{ test: string; service: IntegrationName }> = [
  { test: 'd1', service: 'd1' },
  { test: 'supabase', service: 'supabase' },
  { test: 'google', service: 'google' },
  { test: 'push', service: 'push' },
  { test: 'gemini', service: 'gemini' },
  { test: 'groq', service: 'groq' },
  { test: 'openai', service: 'openai' },
  { test: 'openrouter', service: 'openrouter' },
  { test: 'opencodex', service: 'opencodex' },
  { test: 'firebase', service: 'firebase' },
  { test: 'resend', service: 'email' },
  { test: 'rebrickable', service: 'rebrickable' },
];

/**
 * Record a successful probe or Admin "Test" like a real call and lift the
 * service's routing block. Before, a passing Admin Test left an old 401 (and
 * its 24h block) in place, so Admin kept showing the error and the provider
 * stayed skipped even though the key was fixed.
 */
export async function recordProbeResult(env: Env, test: string, r: { ok: boolean; status?: string; detail: string } | null) {
  const entry = PROBED.find((p) => p.test === test);
  if (!entry || !r || r.status === 'unconfigured') return;
  await recordIntegrationAttempt(env, entry.service, r.ok, r.ok ? undefined : r.detail);
  if (r.ok) await clearIntegrationBlock(env, entry.service);
}

export async function runHealthProbes(env: Env) {
  const results: Record<string, string> = {};
  for (const { test, service } of PROBED) {
    const r = await runServiceTest(env, test);
    // Unconfigured services stay "not set up"; a probe must not invent evidence.
    if (!r || r.status === 'unconfigured') { results[service] = 'skipped'; continue; }
    await recordIntegrationAttempt(env, service, r.ok, r.ok ? undefined : r.detail);
    if (r.ok) await clearIntegrationBlock(env, service);
    results[service] = r.ok ? 'ok' : r.detail.slice(0, 80);
  }

  // Firecrawl: un-latch keys that were topped up. When every key is still
  // empty the stored "no credits left" error stays as the evidence. Skipped
  // while Firecrawl is retired (firecrawlEnabled is a hard off since 2026-12-02).
  if (firecrawlEnabled(env) && configuredFirecrawlKeys(env).length) {
    const fc = await recoverFirecrawlKeys(env);
    if (fc.withCredits > 0) await recordIntegrationAttempt(env, 'firecrawl', true);
    results.firecrawl = `${fc.withCredits}/${fc.keys} key(s) with credits, ${fc.recovered} recovered`;
  }
  return results;
}
