# Pricing follow-up · 12 December 2026

**Keep the draft out of production.** A second sample of 500 sealed sets across 49 themes missed the proposed 10% target. The median absolute difference was **19.59%** and 139 of 500 estimates were within 10%. The new ranges described uncertainty better. The point estimates for sealed sets and directly quoted used sets are unchanged.

## Offline catalog

Both the [web build](https://github.com/yarik1390/MyBricks/actions/runs/48889386018/job/150351650020) and [Android build](https://github.com/yarik1390/MyBricks/actions/runs/48889386204/job/150351650104) logged an HTTP 500 fetching the page at offset 25,000. The generator kept the July snapshot and exited successfully. The reason for the server error is unknown.

The draft bundles a single 12 December v5 generation with 28,986 distinct sets. The 15-page refresh returned 17,762 barcode entries covering 11,759 sets. A second capture using 5,000-row pages yielded the same prices but barcodes on only 2,647 sets. Compared with the [original audit](pricing-audit-2026-12-12.md) search records, 10,704 online and offline prices match to the cent. Another 42 are within 10% and 9 exceed 10%. All 150 withheld online prices remain absent offline. The old snapshot had 8,270 differences above 10% among 10,634 comparable prices. This measures consistency across snapshots taken at different times.

The generator now requests 2,000 rows per page, retries failed pages, restarts an inconsistent generation and checks for repeated IDs, a shrinking catalog or lost barcode coverage. It writes the completed file atomically and preserves the oldest page timestamp. If both attempts fail, a compatible backup up to seven days old is accepted with a warning. Without one, the refresh fails visibly. After seven days the client keeps identification, barcode and original retail information while removing resale estimates, forecasts and deals on load. The service worker revalidates the file and falls back to its cached copy during an outage.

## Second sample

| Comparison | Sets | Median absolute difference | Median signed difference | Within 10% | Inside old range | Inside new range |
|---|---:|---:|---:|---:|---:|---:|
| Sealed sample | 500 | 19.59% | +6.01% | 139 | 304 | 362 |
| Medium confidence | 125 | 21.00% | +9.52% | 33 | 47 | 89 |
| Low confidence | 344 | 18.83% | +3.90% | 100 | 238 | 254 |
| Estimated | 31 | 33.69% | +2.80% | 6 | 19 | 19 |
| Used with direct quotes | 557 | 28.20% | +16.62% | 113 | 263 | 401 |

The sealed sample included 394 retired sets, 35 marked in stock and 71 other non-retired sets. Their median differences were 20.21%, 26.71% and 16.17% respectively. All 668 eligible sealed matches had a median difference of 19.88%. The original 16.97% and the new 19.59% describe different sets. The change cannot establish a trend in pricing quality.

[Bricknumber](https://bricknumber.com/how-we-price) reports six-month averages from Brick Owl sales. We retained only explicit new and used labels. We used the original catalog snapshot and currency conversion, selected additional pages and removed IDs present in either original reference source. These are different sets within the same observation period. A future sales test still requires collecting transactions after freezing model outputs.

## Condition values

- **Built with evidence.** Prefer a complete used quote, followed by existing used-sale data. The external used category cannot certify completeness. All but one of the 599 used references were retired, limiting generalization.
- **Built without evidence.** The median used-to-sealed ratio was 58.52% across 160 paired [eBay sales medians](https://bricks.instasnipe.com/about/) outside the original Bricknumber set. The draft uses 59% of sealed as a rough estimate. On the 42 missing-quote cases this reduced median absolute difference from 94.74% to 62.85%. Only 6 were within 10%. This remains too uncertain for recommendations. If the 557 direct quotes are deliberately masked, the ratio yields 54.83% median difference, substantially worse than retaining direct quotes.
- **Opened but unbuilt.** Keep the existing new-sale cap where supported. Otherwise, when a lower used quote and a sealed quote both exist, use their midpoint and show the formula. When the two anchors are unavailable or inverted, retain the sealed reference with an estimate label. The midpoint is a design choice. No source isolated opened, unbuilt sales. In the 10,755-row replay, 7,080 opened values now differ from sealed.
- **Parts.** A used reference cannot price missing parts precisely. Mark this as a proxy and keep it out of deal recommendations.

The vault shows the amount of the total derived from condition proxies. The draft still includes these estimates in totals and performance calculations. The shared quote logic applies to guest holdings, signed-in accounts and future snapshots. A later rollout could produce a one-time change in reported portfolio values. Historical snapshots have not been rewritten. The synthetic used and midpoint estimates cannot trigger price alerts.

## Confidence and reproduction

The [calibration code](../scripts/pricing-holdout.mjs) measures absolute deviation relative to the app price for range sizing. It takes the 75th percentile in each original single-source group and rounds up to five percentage points. The resulting minimum half-widths are 30% for medium sealed, 35% for low sealed and 40% for used. Missing and wider ranges stay intact. The estimated and multi-source bands are unchanged. Coverage improved from 60.8% to 72.4% for sealed and from 47.2% to 72.0% for used. Neither reached 75%. Medium confidence also failed to outperform low confidence on point accuracy. Do not promise a probability of sale at the displayed value.

Run `node scripts/pricing-holdout.mjs /path/to/original-snapshot /path/to/second-bn.json`. The two inputs follow the [original audit format](pricing-audit-2026-12-12.md). The second file came from 90 previously unused interior theme pages and 50 other first pages, excluding global recommendations. Of 2,211 cards, 413 had a two-year average without a condition label, 440 were outside the catalog slice, 17 failed identity checks and 53 overlapped the earlier sources. Of 689 remaining sealed cards, 668 had a directly comparable quote. Use the same hash ranking and status quotas as before. The second sample's sorted ID digest is `621d17a9a4b16869418b90991efa0a8e00b494727fd02f0f0df1e9d8699ecd39`. The raw external data remains outside the repository.

Before considering release, measure opened and complete built copies separately using dated, condition-verified sales in the same market. Review the impact on existing owners and compare each proposed point adjustment against a fresh sample. Widening a range cannot meet the point accuracy target.

## Regional resale comparisons and transaction quality

This draft adds a separate comparison in the price explanation for France, Germany, the Netherlands, the UK, the US, Canada and Australia. The shop setting selects the comparison the reader sees. The sale form starts with a blank country. Existing sales, imports, currency and account settings never supply an inferred sale country.

The comparison uses the last 365 UTC calendar days, including today. It requires the same catalog number, recorded grade and explicit sale country. Only transactions from accounts currently sharing prices qualify. A missing comparison discloses no sample size. At least five different accounts must contribute. For each seller take the median gross USD price per set across their transactions, then the median across those sellers. Convert for display. Fees affect proceeds separately. The comparison is descriptive and has no independent weight in the headline value.

The nightly global community signal still includes both purchases and sales. It now reads earlier and single-copy sales from the ledger, suppresses duplicate legacy holdings, gives each contributor one median and removes ineligible groups on the next completed run. Opened boxes and parts do not enter the sealed or built groups. Imported BrickLink lines keep separate dates, grades, quantities and totals. An import that disagrees with the active holding quantity is skipped with a warning. A BrickLink new or used label alone cannot certify a sealed or complete set. Imported purchases and sale lines are excluded from condition-specific community prices. The importer skips sale lines with refunds, impossible dates or future dates. Each holding and its ledger lines are written in one transaction. A larger file can commit in several batches, so a failed submission can be retried without duplicating already recorded holdings.

The public accuracy check requires 20 eligible sealed transactions from at least five sharing accounts. It uses up to the latest 20,000 qualifying sales over 365 days. Each transaction is compared with the most recent condition-matched snapshot from 1–14 days earlier. Same-day snapshots, legacy values without dates and today's price are ineligible. Large errors count. This avoids excluding misses based on what the model predicted.

These are self-reported sales. The app cannot verify settlement, condition, historical exchange rates or individual seller identity. The optional market and snapshot fields start empty on old records. No live observations were used to validate these changes. Before using local prices to adjust valuations, freeze the current estimates, collect subsequent sales and compare errors on the same set, condition and market. Report coverage as well as error. The earlier 19.59% result remains the independent sealed benchmark.
