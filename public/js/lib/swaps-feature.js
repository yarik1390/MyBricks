// Swaps switch. Swaps (trading sets with other collectors, with chat) are
// switched off since 2026-12-28 (owner's decision): Brick Owl's price API may
// only be used while BricksVault has no member-to-member trading. Swap data is
// kept. To bring swaps back, flip this to true AND set SWAPS_ENABLED = "1" in
// worker/wrangler.toml (the server refuses every /api/swaps call while it is
// off, which also covers older app builds that still show the screen).
export const SWAPS_ENABLED = false;
