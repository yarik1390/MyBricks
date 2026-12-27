/** Catalog columns every holdings query must select besides the prices, so a used
 *  copy without used sales is estimated by age and a set with no basis for any
 *  price counts as unpriced, exactly like the set page (holdingValueForRollout). */
export const holdingBasisColumns = (alias: string): string =>
  ['year', 'pieces', 'theme', 'retail_price', 'brickset_msrp', 'valuation_method'].map((c) => `${alias}.${c}`).join(', ');
