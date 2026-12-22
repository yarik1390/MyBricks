# BricksVault pricing audit · 12 December 2026

**Keep the launch on hold.** The median absolute difference for 500 sealed sets was **16.97%**, above the proposed 10% limit. Only 153 sets were within 10%. The draft fixes a separate problem where different tools in the app could give different answers for the same set. It leaves the valuation model and saved holdings unchanged.

## Independent marketplace comparison

We compared BricksVault's USD fair values with [Bricknumber's published averages of completed Brick Owl sales](https://bricknumber.com/how-we-price). Brick Owl is a retired input in [the pricing code](../worker/src/lib/market-sources.ts) and absent from the returned evidence. This comparison measures agreement across marketplaces. Geography, fees, currency conversion, sale dates, sales volume and condition grading can each affect the result. We do not have individual invoices or the exact dates of those sales.

| Sealed sets | Sets | Median absolute difference | Median signed difference | Within 10% | Inside app range |
|---|---:|---:|---:|---:|---:|
| Fixed sample, 40 themes | 500 | 16.97% | +2.29% | 153 | 316 |
| Retired | 394 | 17.06% | +2.56% | 117 | 249 |
| In stock, not flagged retired | 35 | 15.68% | −2.87% | 12 | 17 |
| Other non-retired | 71 | 16.48% | +3.61% | 24 | 50 |
| All eligible sealed matches | 841 | 16.66% | +1.98% | 272 | 526 |

At the 90th percentile the sample difference reached 46.36%. A small median signed difference conceals large misses in both directions. A single percentage adjustment across the catalog would be a poor fix.

| Sample segment | Sets | Median absolute difference | Within 10% | Inside app range |
|---|---:|---:|---:|---:|
| Reference price under $50 | 124 | 19.68% | 28 | 76 |
| $50 to under $200 | 213 | 17.36% | 63 | 132 |
| $200 and above | 163 | 14.32% | 62 | 108 |
| Medium confidence | 201 | 17.36% | 60 | 92 |
| Low confidence | 292 | 16.15% | 92 | 221 |
| Estimated | 7 | 39.81% | 1 | 3 |

Medium confidence did not predict better agreement in this sample. Its range included the external average for only 45.8% of sets. The low-confidence ranges included 75.7%. Check range widths and evidence quality on another sample before changing the confidence labels or their thresholds. The seven estimated sets are too few to draw a general conclusion. There were no high-confidence matches.

**Built and opened copies.** Across 193 additional used comparisons, the median absolute difference was 21.66%, with 50 within 10%. The app quotes complete used sets. The external used category does not certify completeness. The app gave opened copies the same value as sealed copies on all 10,755 priced search rows. The opened-box adjustment requires fields missing from this response. Separate accuracy for opened, complete built and parts-only copies remains unverified.

## Can earlier estimates predict later sales?

[InstaSnipe's Brick Value methodology](https://bricks.instasnipe.com/about/) describes [eBay sold medians](https://bricks.instasnipe.com/) from 27 August through 25 November 2026. Each published median has at least five sales. The source selects popular sets and groups opened sets with used ones. Exclude 42233 because its random-box listing does not identify a specific model. That leaves 299 sealed and 220 used medians.

| BricksVault observation | Sealed matches | Median absolute difference | Used matches | Median absolute difference |
|---|---:|---:|---:|---:|
| 15 July offline catalog | 288 | 16.55% | — | — |
| 26 August historical fair values | 30 | 14.28% | 29 | 12.50% |
| 12 December search | 297 | 7.65% | 210 | 22.25% |

Only the first two rows predate the sales window. History was sparse and we did not fill gaps with later values. The last row shares eBay exposure with the pricing model and covers a different mix of sets. Its sealed result cannot establish future accuracy or demonstrate an improvement over July. Its used median signed difference was +20.70%, a reason to check condition matching before tuning the model.

## What changed on this branch

We replayed the same 10,905 public search records through the actual client functions from v669 and this draft. Of those, 150 had prices withheld. Tests compare unit prices rounded to cents, with two copies for the vault arithmetic check. These counts describe possible outcomes for a copy of each set. They do not measure user sessions, logged-in overrides or every screen.

| Check | v669 | Draft |
|---|---:|---:|
| Catalog vs sealed holding discrepancies | 0 | 0 |
| Two-copy vault arithmetic discrepancies across four conditions | 0 | 0 |
| Sealed calculator discrepancies out of 10,755 | 9,316 | 0 |
| Sealed calculator differences above 10% | 7,030 | 0 |
| Built calculator discrepancies | 10,006 of 10,755 | 0 of 7,117 quoted |
| Priced sealed estimates labeled “Market price” | 2,896 | 0 |
| Missing used quotes labeled “Market price” by the confidence helper | 3,638 | 0 |

- The deal and resale tools use the condition-specific holding value when a supported quote exists. Previously the tools preferred an individual eBay value or a formula. The flip calculator also applied an extra discount to some used quotes.
- Switching condition in the scanner refreshes the amount, price shortcut, verdict and resale calculator together. A typed purchase price survives the switch. A previous market-price selection clears.
- The draft withholds recommendations for 3,638 unquoted built copies and all parts-only copies. The detail page identifies the fallback condition. Portfolio totals still include proxies. This keeps the saved-value policy intact and leaves a risk of overstating the value of incomplete collections.
- In the priced search rows, 3,496 sealed estimates included an eBay sold feed, 4,266 included a price guide without that feed, 807 included asking data without either, and 2,186 had none of those signals. These counts describe inputs. A guide, listing or formula does not establish a verified transaction. Of the 10,755 displayed prices, 58 came from fallback fields without a sealed fair value.

## Remaining priorities

1. **Fix offline pricing before release.** The [deployed seed](https://bricksvault.app/data/seed-catalog.json) matched the checked-in 15 July v4 file byte for byte. Of 10,634 sets with both prices, 8,270 differed by over 10% relative to the online price. All 150 currently withheld rows still had a positive offline price. This measures snapshot drift. [The generator](../scripts/gen-seed-catalog.mjs) expects v5 and keeps the previous file on failure. Verify the build fetch, require a fresh compatible seed or omit stale prices, and check a cold offline install. No cause of the old deployment was assumed.
2. **Separate portfolio proxies from quoted totals.** Show how much of a vault relies on estimates. Give opened, complete built and parts-only copies distinct evidence requirements. Review the 32 cases where a used quote exceeded the sealed headline before imposing a cap.
3. **Run a prospective test.** Freeze IDs, prices, confidence and ranges before collecting new sales. Record market, currency, fees, exact condition, completeness and sale date. Keep the 500 sets here as a diagnostic sample. Use a fresh cohort to evaluate any tuning. Report coverage alongside the proposed median absolute error target below 10%, with no contradictions where a price is shown.

## Reproduction and limits

Run `node scripts/pricing-audit.mjs /path/to/snapshot` on commit `fe4d212` for the baseline and on the draft head for the replay. Run `node --test scripts/__tests__/pricing-audit.test.js` for synthetic checks. The audit makes no network requests. Historical inputs are required to reproduce the exact numbers. The repository excludes raw third-party data. A new capture will differ.

- `pages/<offset>.json` holds complete responses from `/api/sets/search?sort=az&min_pieces=50&max_year=2026&limit=100&offset=…`. There were 110 pages, 10,905 unique IDs and no degraded pages. This slice excludes small sets and future years. The 8,602 retired flags take precedence over stock, including four inconsistent rows. The remaining rows included 755 marked in stock and 1,548 others.
- `seed.json` is the deployed catalog with SHA-256 `4694547da4df825afa5978a344e296cec2288bf1ed9d30d75ecdd18ce328d885`.
- `bn.json` maps full set IDs to `{year, theme, condition, eur}`. Use explicit new or used labels from [theme cards](https://bricknumber.com/themes). We took the first, middle (rounded up) and last distinct pages for 43 selected themes, excluding cross-theme recommendations. Of 1,486 cards, 254 labeled only as two-year averages, 180 outside the catalog slice and seven uncertain IDs were excluded. Require full image SKU, consistent displayed number, matching year and similar normalized names. The name check used a Python SequenceMatcher ratio of at least 0.70 after lowercasing, replacing ampersands with “and”, applying NFKD and removing non-ASCII alphanumerics. The remaining 842 new and 203 used cards yielded 841 and 193 matching app quotes. The six-month averages can be rounded. We applied the [ECB USD rate](https://www.ecb.europa.eu/stats/eurofxref/eurofxref-hist-90d.xml) of 1.082 per EUR for 11 December. This standardizes the comparison date, without reconstructing transaction-day exchange rates.
- The selected theme slugs were adventurers, agents, animal-crossing, architecture, atlantis, avatar, bionicle, botanicals, brickheadz, bricklink-designer-program, castle, city, classic, creator, disney, dots, dreamzzz, duplo, elves, exo-force, fortnite, friends, harry-potter, hidden-side, icons, indiana-jones, jurassic-world, lego-art, lego-exclusive, lego-ideas-and-cuusoo, minecraft, monkie-kid, ninjago, pirates, seasonal, space, speed-champions, star-wars, super-heroes-dc, super-heroes-marvel, super-mario, technic, town.
- Select the lowest SHA-256 ranks of `BV-20261212/` plus full set ID within the three status quotas above. The quotas approximate the catalog status mix. The source favors sets with available sales and selected theme pages, so the results cannot be extrapolated to the whole catalog. SHA-256 of sorted selected IDs joined with LF, no trailing LF, is `1534390e75bbe293182f09de7fdf6179c97bcb5aa70a5e0172666dd4539f3b28`.
- `market.json` maps bare numbers to `{sealed, used}` with each value either `[medianUSD, count]` or null from the 19 Brick Value theme tables. Match the first edition only after checking names. `hist/<number>-<sealed|used>.json` holds the corresponding public set price-history response for new_sealed or used_complete. Missing dates stay missing.
- Each set has one vote per condition. Divide the difference between the app and external price by the external price. Take the median of absolute percentages for error and the median of signed percentages for direction. Positive means the app is higher. The 90th percentile uses nearest rank. Price ranges and the 10% threshold include both endpoints.
