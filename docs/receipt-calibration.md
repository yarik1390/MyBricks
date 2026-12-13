# Receipt accuracy and shadow prices

**Draft experiment · 13 December 2026 · no live price changes.** In Admin → Pricing → Pricing confidence, open **Receipt accuracy and shadow prices**. This compares the original quote and one fixed alternative against the same sales. The report recalculates on open or refresh. Zero matches or a hidden score means there is insufficient evidence.

## What enters the comparison

Only an administrator can request `GET /api/admin/pricing/receipt-calibration`. It accepts no observations, rates, thresholds or model parameters. The response is private, uncached and aggregate only. It never includes a sale ID, set number, seller identifier, image or fingerprint. If the read exceeds 3,000 receipts, the report returns a hold without publishing partial metrics.

1. Select the last 70 completed UTC sale dates. Use only active, human-verified `receipt-v1` contributions linked to a sale by the same seller. Review must have removed the image. Skip deleted sales, mismatched countries, mismatched USD totals, withdrawn or expired submissions and unsupported ledger sources. Refresh after any change. An already displayed report is a snapshot.
2. Require an exact edition, confirmed grade, market and valid quantity. Match the ledger's saved USD prediction to the same date, value, edition and condition in v3 history, 1–14 days before sale. Sealed maps to `new_sealed` and confirmed complete used to `used_complete`. Exclude missing or stale predictions. Current catalog prices cannot fill a gap. The catalog theme is a reporting label only.
3. For the shadow estimate, take the latest available v3 quote for that edition and grade 7–28 days before the original prediction. Move 25% of the difference toward this older price, capped at ±10% of the original. If the older price is absent, keep the original and count the sale. This tests whether smoothing temporary jumps helps without dropping difficult cases. The rule is fixed in code as `damped-v1` and learns nothing from evaluation sales.
4. Calculate the observed item price as receipt subtotal before fees, excluding shipping and tax, divided by quantity, in USD. Use USD directly. For other currencies the Worker requests the [ECB 90-day XML feed](https://www.ecb.europa.eu/stats/eurofxref/eurofxref-hist-90d.xml) once per applicable report. The request uses a fixed public URL with no receipt fields. Use USD per EUR divided by currency units per EUR, with EUR equal to one. Use the latest published date on or before the sale, at most seven days earlier. Missing rates exclude affected sales and block advancement. A feed outage never substitutes today's FX or the seller's recorded USD equivalent. See the [ECB reference rates](https://www.ecb.europa.eu/stats/policy_and_exchange_rates/euro_reference_exchange_rates/html/index.en.html).

## Reading the results

Each matched sale has one vote, regardless of quantity. Signed error is 100 × (prediction − receipt unit price) ÷ receipt unit price. Positive means too high. Show median absolute error, nearest-rank 90th percentile absolute error, share within 10% and median signed error. A bias flag needs at least 10% absolute median signed error and two thirds of errors strictly in the same direction. It is a diagnostic heuristic.

Report overall, by each 35-day period, condition, market, theme and original USD quote band (below 50, 50 to below 150, 150 to below 500, and 500 or more). Require 20 matched sales, five sellers and five set families per visible result. Variants with the same base number count as one family. Suppressed groups still contribute to the overall calculation.

## Decision rule

These are proposed screening thresholds for this experiment. They do not measure statistical significance. A candidate may move to **independent review only** if all checks pass.

- The full window begins on or after 14 December 2026, the first UTC day after the rule was specified.
- At least 200 matched sales, both grades and each matched market have enough evidence for the applicable report. Each period has at least 50 matches. No seller or set family contributes more than 20% overall.
- At least 80% of eligible verified receipts match and at least half the matches have an older quote. There are no unresolved FX exclusions.
- Across all matches and separately in each period, median absolute error falls at least two percentage points, the 90th percentile falls and the share within 10% holds or rises.
- No visible group loses more than two percentage points on those three measures or acquires a new directional bias flag.

The Worker always returns `promotion_allowed: false`. There is no publish action, pricing write, cron or production flag for this candidate. This is a retrospective replay of a fixed rule against dated inputs. It does not record contemporaneous shadow predictions. The two periods can share sellers and sets. Volunteer selection, re-submitted evidence, later refunds and possible overlap with underlying price sources limit conclusions. Even a favorable report requires a separately authorized, independently frozen evaluation. No receipt is transferred to the [200-sale pilot](sales-pilot.md) by this feature.

## Reproduce with synthetic fixtures

From the repository root, run the focused checks below. They cover authenticated review and withdrawal, exact history joins, exchange-rate dates and outages, unit pricing, suppression, adverse tail changes, repeated gains, mobile presentation and stale report removal. No real receipt or paid service is required.

```sh
npm --prefix worker test -- src/receipt-calibration.test.ts src/sale-receipts.test.ts
npm run e2e -- admin-navigation sold-prompt
```
