# Portfolio exposure and resale estimates

Open **Vault → Insights → Portfolio exposure**. The first three rows show the largest sets by share of eligible resale value. Repeated copies of the same set count together. The opposite list links to the three largest gaps in purchase costs, ranked by the value of the copies that lack a price. Tracked copies open their Passport. Other holdings open the set editor.

Choose **What if I sell?** to try a theme, include or exclude prices inferred from other conditions, vary the sale price by up to 50% in either direction and enter a seller fee and shipping per copy. The overview always covers the collection. Filters affect only the calculation below them. Changing the history range keeps the scenario open. Reset clears the assumptions.

## How to read the numbers

- **Vault value** continues to use each set’s main condition for consistency with existing snapshots. For individually tracked copies, the new gain and resale figures use each condition’s own quote. They can differ from the headline value.
- **Recorded cost** in the Vault includes all recorded purchases. Paper gain and the gainers and losers list compare only copies with both a usable estimate and a recorded cost. A zero price counts as a gift. Blank prices stay unknown. A percentage requires a positive cost.
- **Net proceeds** cover all eligible copies, including those without a purchase price. Seller fees apply to the adjusted sale price. Shipping is a fixed expense per copy. Both default to zero.
- **Net gain, return and break-even** use only copies with known costs. Break-even is the total gross price needed to recover those costs plus their shipping, divided by one minus the fee rate. Tax, minimum fees and bundled shipping are outside this model.
- The calculation uses USD internally and the current display currency for entry and output. If conversion is unavailable the panel identifies USD as the fallback. Prices are estimates. No scenario records a sale, contributes to the verified-sales pilot, changes a quote or stores calculator inputs.

## Worked check

Suppose two sealed copies are worth $100 each. One cost $80 and the other has no recorded cost. A third, used copy was a gift and has an estimated value of $60. The resale estimate is $260, the known cost is $80 and the paper gain is $80. The main-condition Vault value remains $300.

With a 25% price increase, 10% fee and $5 shipping per copy, gross proceeds are $325 and net proceeds are $277.50. The two copies with recorded costs net $170, giving a $90 gain, 112.5% return and $100 gross break-even. Excluding the inferred used price leaves two sealed copies and one known cost.

## Data limits

The private collection read adds active copy counts, counts with a cost, summed costs and unit quotes grouped by condition. It excludes other owners, sold copies and deleted copies. It adds no copy identifiers or notes. A stale breakdown with conflicting quantities is omitted from the calculation. Standard holdings and local guest records use their saved unit cost and condition. Older cached data without a breakdown needs a fresh collection read.

The calculator excludes incomplete sets, upcoming releases, missing or withheld quotes, pending new holdings and standalone minifigures. Completeness is recorded at set level. Historical snapshots, existing API headline totals, annualized return sorting, realized sales and the pricing model are unchanged. This draft requires no schema migration.
