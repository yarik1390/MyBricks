# BricksVault pricing reliability · 12 December 2026

**Keep the current prices and public confidence labels.** The new admin view helps reviewers find weak evidence. The offline checks below do not support predicting a percentage error from the score. The next data investment should be a prospective sample of completed sales from consenting sellers, particularly for thinly traded sets.

## Where to get better evidence

This is a desk review of provider documentation and the project's existing arrangements. Coverage below describes the available product. Commercial access, match rates and predictive accuracy need a sample and written scope before any purchase. No new subscriptions, provider calls from the app, partner outreach or data imports are part of this change.

| Priority and source | Coverage and accuracy limits | Access, cost and proposed use |
|---|---|---|
| 1 · Direct seller partnerships and opt-in ledgers | Exact transaction date, grade, market and price can be requested. Self-reporting, incomplete used sets, refunds and selection bias need checks. A shop's eBay export still belongs to the eBay family. | Start with the existing opt-in flow. No additional feed fee. Budget staff review and negotiate any partner fee separately. Seek independent shop or direct sales with rights to retain anonymized outcomes and compute aggregate errors. |
| 2 · [BrickLink sold guide](https://static.bricklink.com/alpha/default/api_wiki.html) | Six months of sales, new and used. Store country describes the seller. It cannot establish the buyer's market or completeness. A rolling guide can overlap the evaluation period. | Existing integration. [Terms](https://www.bricklink.com/help.asp?helpID=2436) specify 5,000 default calls per day and display age limits of six or 24 hours depending on content. 10,905 sets × two grades would take at least five full quota days before retries or other jobs. Prioritize a sample. Confirm commercial, display and retention scope before expanding. |
| 3 · [eBay seller orders](https://developer.ebay.com/develop/api/sell/fulfillment_api/order/getOrders) | Up to two years for an authorized seller. Line items could establish a paid price after removing bundles, returns and cancellations. Existing guide exposure limits independence. | Seller authorization alone does not establish reuse rights. Review the [API agreement](https://developer.ebay.com/develop/api-license-agreement), particularly aggregation, restricted data and onward distribution. Seek written approval, a fee quote and a deletion policy before development. No buyer details needed. |
| 4 · [eBay Product Research](https://www.ebay.com/help/selling/selling-tools/product-research?id=4853) and [Marketplace Insights](https://developer.ebay.com/develop/get-started/get-started-on-a-buying-application) | Product Research gives eligible sellers up to three years of sold comparisons. Review actual prices and shipping separately. Marketplace Insights is limited release. | Manual seller research can help inspect outliers. No general bulk license or cost assumed. Do not scrape, automate Seller Hub or build a dependency on restricted access. |
| Existing · [PriceCharting](https://www.pricecharting.com/api-documentation) | Daily CSV, current guide and set volume. The prices API excludes historical sales and price series. The [methodology](https://www.pricecharting.com/page/methodology) and project mapping warrant grouping with eBay. | No incremental purchase. The [project agreement summary](../worker/src/lib/partner-revenue.ts) records permission under the existing Legendary plan for the free app and a commercial agreement trigger at $1,000 monthly app revenue. That figure is a revenue threshold. Reconfirm scope before packaging additional data. |
| Historical · [Dobrynskaya, Mendeley Data, v1](https://doi.org/10.17632/v9hhs66vm3.1) | New and used averages for 2,322 sets in 2015 from 30 recent eBay sales via BrickPicker. Monthly series extend to April 2019, including 223 sets with longer runs. Too old for current absolute prices and shares eBay exposure. | CC BY 4.0, no dataset fee. Attribute and document changes for offline research. Limit to historical sensitivity work. Keep retired provider paths disabled. |
| Historical · [Polish data](https://doi.org/10.34808/s25h-sx91) and [methods](https://doi.org/10.1016/j.dib.2024.110056) | June 2018 to June 2023. The authors took monthly maxima and recorded missing months as zero. Neither represents a typical completed sale. | Research reference only. Confirm the file license separately from the article before reuse. No paid access investigated. Exclude from accuracy labels. |
| Hold · [Brickfact](https://brickfact.com/blog/research/lego-market-performance) | EUR sealed estimates may help investigate market trends. The authors describe smoothed operational estimates with uncertain source overlap. | Request a quote only for separately licensed, independently traceable sale outcomes. No production API rights or price assumed. |
| Excluded · [Brick Owl](https://www.brickowl.com/api_docs) and [BrickEconomy](https://www.brickeconomy.com/legal-terms-of-service) | Brick Owl offers daily GBP historical summaries and already supplied external benchmark data. Mixing that into the model contaminates the comparison. BrickEconomy estimates do not establish realized prices. | Keep these paths off. [Brick Owl terms](https://www.brickowl.com/terms) include attribution, a unique agent and marketplace permission conditions. BrickEconomy requires explicit consent for automated collection. No incremental spend. |

### Proposed pilot

Recruit five or more independent sellers per target market where feasible. Ask for a sample of 200 eligible transactions, split across sealed and documented complete used sets, with at least half from sets reporting under 20 annual units. This is a feasibility target. It will not support narrow estimates for every market. Include a random comparison group and publish match and abstention rates alongside errors.

Record exact set variant, sale date, venue family, sale market, grade and completeness evidence, quantity, item subtotal, currency, shipping, tax and refund state. Exclude mixed lots and refunded orders. Keep shipping and fees separate. Verify duplicates within and across feeds. Do not request buyer identities. Confirm permitted retention, withdrawal, aggregation, display, deletion and cost per eligible outcome in writing.

Freeze prices, source families and scores before the sale. Keep evaluation transactions out of the model inputs. Report median signed and absolute percentage errors, 90th percentile error and share within 10% by condition and liquidity, with uncertainty clustered by set and seller. Check both markets and missing coverage before considering a public label. No new accuracy target has been met.

## Using the draft

Open **Admin → Pricing → Reliability**, select a market and choose **Scan catalog**. The report is computed on demand. Cancel or retry without writing a price. The alert list opens the underlying set and shows the previous price, comparable sources, reason and score breakdown. Filter by alert, stale evidence or all quotes.

- Each admin-only GET reads up to 400 set keys plus a lookahead. Both grades use the same denominator, including unpriced sets. The scan covers stored v3 and v3-shadow states. Runtime fallback prices and loose estimates are outside scope. A scan spans multiple reads, so concurrent catalog edits can affect results. Failed scans discard partial results.
- Source usability is the fraction of sold family entries that are current, verified and grade-matched. The conflict count covers comparable groups with at least two eligible families. It cannot identify which provider was wrong.
- The separate global accuracy card uses the existing value check. Up to 20,000 recent opt-in sealed sale records from 365 days are paired to snapshots 1–14 days before sale. It needs 20 sales and five sellers. The market selector affects regional support only. No seller identities are returned to this dashboard.
- The score is a review heuristic. Each quote starts at zero. Five or more consenting sellers must support a set before sealed transaction counts are available. Five must also explicitly report the selected market for regional credit. Used-good and used-acceptable records cannot prove used completeness. No regional or direct volume credit is assigned to those grades.

| Factor | Points |
|---|---|
| Volume | 8, 18 or 25 for 5–19, 20–99 or 100+ eligible sealed transactions. With no qualifying count, a current guide proxy gives 3, 8 or 12 for 1–19, 20–99 or 100+ annual units. Never sum them or count a fixed model weight as sales. |
| Freshness | 20 when all matched sold families are current, 10 when only some are. Requires the stored freshness flag, a quote no more than 30 days old and current provider evidence. Observation and refresh timestamps can differ from actual sale dates. |
| Agreement | 20 for independent current sold families within a maximum-to-minimum ratio of 1.15, 10 above 1.15 and below 1.50. Estimates and asking prices provide no confirmation. |
| Identity and condition | 15 for verified identities across all sold families. 10 for at least one verified match to both condition and declared completeness. |
| Regional evidence | 10 for a qualifying sealed cohort in the selected market over the last 365 days. |

No eligible current family caps the score at 39. Alerts, stale evidence or uncertain identity cap it at 49. One current family caps it at 69. Scores of 70 or higher mean strong support. Missing, invalid and future dates receive no freshness credit. PriceCharting and eBay count once.

The report flags a doubling or halving against the latest earlier positive v3 snapshot of the same grade within 30 days, used above sealed, $500 or more with fewer than 20 reported sales or unknown volume, and current independent grade-matched sources at least 1.5× apart. History excludes today. Missing history suppresses only the change check. A flag is a request for review. The dashboard neither resolves the existing queue nor changes any valuation.

## Replay of the archived catalog

The [earlier experiment](pricing-experiment-2026-12-12.md) supplied the catalog, reference samples and fixed conversion of 1.082 USD per EUR. The archive lacks private transaction counts, market evidence, individual source timestamps and earlier snapshots. The replay uses the stored quote date and family freshness flags, with annual volume as a proxy. It cannot measure historical jumps or reproduce a live admin scan.

| Eligible quotes among 10,905 archived sets | Sealed | Used complete |
|---|---:|---:|
| Quotes | 10,697 | 7,117 |
| Below 50 | 8,626 | 7,102 |
| 50–69 | 2,071 | 15 |
| 70 or above | 0 | 0 |
| Stale or undated | 5,063 | 4,852 |
| Expensive with thin or unknown evidence | 207 | 69 |
| Used above sealed | — | 32 |

The rows can overlap. **The score did not consistently rank error.** On the newer sealed sample, median absolute differences were 30.30% below 50 (77 sets) and 19.21% at 50–69 (44). The earlier sample reversed that ordering at 19.18% (516) and 21.26% (152). All 621 matched used quotes scored below 50. Neither cohort tested the strong band. These comparisons use already reviewed labels, and prices from a different venue can disagree for reasons unrelated to valuation quality.

Reproduce with Node 24 and the private inputs described in the earlier experiment. The script prints only aggregates. Keep raw records outside version control.

```sh
node scripts/pricing-reliability.mjs ORIGINAL 2026-12-12 1.082 EARLIER.json NEW.json
```
