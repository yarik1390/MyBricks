import { cloudflareTest } from '@cloudflare/vitest-pool-workers';
import { defineConfig } from 'vitest/config';

// Quiet Wrangler's log output during test runs. On Windows the pool's Wrangler
// child otherwise tries to write rotating log files and spams permission noise;
// `none` keeps `vitest run` output clean cross-platform. Respect an explicit
// override so a developer can still raise the level when debugging the pool.
process.env.WRANGLER_LOG ||= 'none';

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: {
        configPath: './wrangler.toml',
      },
      // The OPENCODEX_VPC (Workers VPC) binding is remote-only. Tests stub it, and
      // a remote proxy session would need live Cloudflare credentials in CI.
      remoteBindings: false,
      // Keep the Pro paywall on in tests (wrangler.toml turns on the early-access
      // free launch), so the gated paths stay covered. Early-access tests pass
      // their own env with EARLY_ACCESS_PRO: '1'.
      // Firecrawl is retired in production (FIRECRAWL_ENABLED=0 in wrangler.toml);
      // the dormant lane keeps its test coverage, so tests leave it on.
      // Swaps are switched off in production (SWAPS_ENABLED=0); the dormant
      // route keeps its coverage, and family-swaps.test.ts checks the off switch.
      // The SIGLIP service (bricksvault-siglip, a Container) doesn't exist in
      // tests: answer 503 so scans take the no-second-opinion path. Suites that
      // test SigLIP pass their own fake.
      miniflare: {
        bindings: { EARLY_ACCESS_PRO: '0', FIRECRAWL_ENABLED: '1', SWAPS_ENABLED: '1' },
        serviceBindings: { SIGLIP: async () => new Response('siglip unavailable in tests', { status: 503 }) },
      },
    }),
  ],
});

