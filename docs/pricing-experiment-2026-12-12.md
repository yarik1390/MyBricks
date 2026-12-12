# BricksVault pricing experiment · 12 December 2026

**Keep the current valuations.** A fitted model reduced the median sealed price difference on two samples, but worsened large misses and performed worse on the eBay comparison. A second approach helped with sales where completeness was unknown. That evidence cannot establish what a complete set is worth. Neither experiment changes an app price, alert, portfolio, saved snapshot or confidence label.

## What we measured

The audit compared **1,494 distinct sets outside the fitting sample**. Of these, 1,410 had a condition-specific quote and 84 had only a used estimate. The 227 newly matched sets provide the strongest test. Both models produced their predictions before scoring that sample. Earlier aggregate results for the other 1,267 sets had already been reviewed. These are same-period comparisons across venues, so none establishes accuracy on future sales.

The figures below are median absolute percentage differences, calculated per set against the external reference. Lower is better. The two candidate columns are independent alternatives, each starting from the same app quote. The final column shows the percentage of sets within 10% for the current model, the fitted model and the second approach, in that order.

| Sample and condition | Sets | Current | Fitted | Condition comparison | Within 10%, in order |
|---|---:|---:|---:|---:|---:|
| New sample, sealed | 121 | 24.83% | 22.34% | 24.83% | 17.4% / 20.7% / 18.2% |
| New sample, used quote | 64 | 68.22% | 69.25% | 37.83% | 10.9% / 7.8% / 14.1% |
| New sample, used estimate | 42 | 42.45% | 38.58% | 42.45% | 11.9% / 9.5% / 11.9% |
| Earlier sample, sealed | 668 | 19.88% | 19.03% | 19.48% | 28.1% / 28.4% / 28.4% |
| Earlier sample, used quote | 557 | 28.20% | 27.39% | 26.83% | 20.3% / 19.4% / 19.9% |
| Earlier sample, used estimate | 42 | 62.85% | 49.81% | 62.85% | 14.3% / 9.5% / 14.3% |

The earlier [19.59% sealed result](pricing-followup-2026-12-12.md) covered a fixed 500-set subset. Here we kept all 668 eligible sealed quotes. Comparing 19.59% directly with 19.03% would mix sample selection with model performance.

**Uncertainty and large errors.** On the new sealed sample the paired 95% bootstrap interval for the fitted change was −6.27 to +2.13 percentage points. The 90th percentile worsened from 75.12% to 80.12%. The same pattern occurred on the earlier sealed sample, from 63.84% to 71.97%. For the new used quotes the condition comparison improved the median by 30.39 points, with an interval of −48.19 to −14.77 points. Even then only 9 of 64 prices came within 10%. The interval reflects resampling these sets and cannot correct for theme selection, market differences or missing condition details.

### A second venue

[Brick Value](https://bricks.instasnipe.com/about/) reports eBay medians. We kept at least five transactions per median, dropped the ambiguous 42233 listing and removed training families. This check shares eBay exposure with the app, and some sets appear in both condition rows. It is separate from the 1,494-set count.

| Condition | Matches | Current | Fitted | Condition comparison |
|---|---:|---:|---:|---:|
| Sealed | 223 | 8.20% | 11.25% | 8.20% |
| Used | 150 | 25.42% | 37.38% | 15.22% |

The fitted model worsened both eBay results. The condition comparison had no effect on sealed quotes in this group. Its used improvement came with a different target, a broad used category that can include opened and incomplete sets. The paired interval was −14.65 to −4.55 percentage points. The earlier sample of 557 used references also shows the risk of systematic underpricing. Median signed difference moved from +16.62% to −11.03%.

## Where the misses come from

- **Thin sales evidence.** In the earlier sample, sealed sets with reported sales volume under 20 had a median gap of 37.92% (75 sets). At 100 or more it was 16.36% (254 sets). In the new sample the corresponding gaps were 30.94% (13) and 14.88% (37). The catalog volume is a proxy for liquidity. It does not measure activity on the reference venue.
- **Age and retirement.** In the earlier sample across both quoted conditions, sets under five years old had an 18.40% gap. Sets aged 15 years or older had a 29.21% gap. The fitted model helped in-stock sets (24.05% to 20.60%) while retired sets went from 24.48% to 24.90%. Condition mix and availability differ across these groups.
- **Theme effects vary.** On 65 sealed City sets the fitted median improved from 17.06% to 13.77%. On 47 Seasonal sets it worsened from 24.05% to 33.33%. The new used sample includes 15 Racers, 12 Legends of Chima and 10 Train sets. Only one of the 64 had reported volume of at least 100. The high used discrepancy should not be extrapolated to all used holdings.
- **Confidence needs validation.** For sealed sets in the earlier sample the fitted model's lower, middle and higher risk groups had median gaps of 11.82%, 13.83% and 26.95%. The new sample yielded 20.00%, 16.06% and 31.94%. The highest group identifies a review priority, but the ordering of the first two did not hold. No probability or new public rating is justified.

### Individual checks

We checked the set identity and condition against the linked references. These checks cannot verify transaction volumes or certify completeness. The examples below use the app snapshot in USD.

| Set | Evidence in the snapshot | Interpretation |
|---|---|---|
| [10743 Smokey’s Garage](https://bricknumber.com/set/10743-smokey-s-garage) | Sealed guide $91.08, internal estimate $33 | The guide and model diverge widely. Even the second approach gives $64.93 and misses badly. Recheck the guide mapping and recent transactions. |
| [3311 Camera Tower](https://bricknumber.com/set/3311-camera-tower) | $220 from the model alone, volume 2 | The sales sample was insufficient. Neither candidate has a strong basis for a precise correction. |
| [6657 Fire Patrol Copter](https://bricknumber.com/set/6657-fire-patrol-copter) | $19.15 complete, $3.82 with unknown completeness | The external used average sits much closer to the second figure. Preserve separate grades. |
| [8371 Extreme Power Bike](https://bricknumber.com/set/8371-extreme-power-bike) | $23.27 complete, $15.51 in the broad used experiment | The adjustment helped but remained over twice the used reference. Collect a verified complete sale before changing the quote. |

## How to reproduce

Use Node 22 or later. The [candidate module](../scripts/pricing-candidate.mjs) and [experiment runner](../scripts/pricing-experiment.mjs) only run offline. Supply the archived catalog and labels in the [original input format](pricing-audit-2026-12-12.md#reproduction-and-limits). The original directory contains the 110 catalog pages, the first training file as `bn.json` and the separate eBay file as `market.json`. Keep all raw reference data, coefficients and detailed outputs outside version control.

```sh
node scripts/pricing-experiment.mjs freeze /tmp/bv-frozen.json ORIGINAL 2026 1.082
node scripts/pricing-experiment.mjs score /tmp/bv-frozen.json ORIGINAL EARLIER.json NEW.json > /tmp/bv-results.json
node --test scripts/__tests__/pricing-experiment.test.js
```

The first command refuses to overwrite an existing file. Record the printed fingerprint before collecting or opening the evaluation labels. The second verifies the snapshot hash and training file, rejects repeated set families and reports both coverage and misses. Sample 1 is the earlier validation file, sample 2 the new file. A new capture will produce different values.

1. **Data.** The original 10,905-row catalog covers sets with at least 50 pieces through 2026. [Bricknumber](https://bricknumber.com/how-we-price) reports Brick Owl averages. Use only explicit new and used labels and the original conversion of 1.082 USD per EUR. Exclude undifferentiated two-year cards, recommendations, identity mismatches and previously used base numbers. The new input came from 51 remaining first pages and 44 additional interior pages of the [theme directory](https://bricknumber.com/themes). Of 410 cards, 73 lacked qualifying labels, 81 were outside the catalog, 14 failed identity checks and 11 overlapped prior sources. Four of 231 accepted references lacked an eligible app price. On the earlier file, 21 of 1,288 lacked a comparable price.
2. **Fit.** Use 841 sealed and 193 used quotes. For the fallback experiment, mask all used quotes and use the 203 training sets with used labels and sealed anchors. Divide set families into five deterministic folds. Regress the log reference-to-app ratio with robust weights and ridge regularization. Compare the baseline against structural features, then add theme, then evidence and liquidity. Select the smallest median absolute difference plus one quarter of the 90th percentile within training folds. All three segments selected the theme variant. Bound multipliers to two-thirds through 1.5. Estimate relative risk from held-out training residuals. Experimental coefficients stay isolated from the app.
3. **Condition comparison.** This second approach was designed after examining sample 1. It is exploratory on that sample and on the eBay check. For a single sealed guide at least double the internal model, move one-third of the log distance toward the model. For broad used references, move one-third of the log distance from a complete quote toward a lower, unknown-completeness quote from the same provider. Limit either reduction to one third. Leave other quotes unchanged. Do not apply a broad used price to a verified complete copy.
4. **Scoring.** Each comparison uses identical sets before and after. The bootstrap draws 2,000 paired resamples per group. The 10 largest baseline and fitted misses and the per-theme, age, status, confidence and volume breakdowns remain in the local report. The initial fitted predictions were frozen before scoring sample 1. The combined freeze retained those predictions exactly and added the condition comparison before scoring sample 2.

Combined forecast SHA-256 on Node 24.24.0 is `b3a1eae8a412051c8bdef7ee1cba63563c42eabb32ed34b5b834dce6e37a8a5b`. The two sorted direct-quote ID lists, joined with LF, hash to `eb3a33549dcf40740ff3236e2b79f13a351da444ba2515d3e003ddc510252954` and `92798408b15a4929f9f708a999b35af6d07e94db84a5f2997a0361bf2fd21635`.

## Decision before release

Keep the 10% sealed goal open. For the next evaluation, freeze predictions before the sale window and compare them with subsequent verified sales in the same country, currency and grade. Track sealed, opened, complete used and incomplete copies separately. Require a repeatable reduction in both the median and large misses without reducing coverage before considering a rollout. No country-specific multiplier can be justified by this dataset.
