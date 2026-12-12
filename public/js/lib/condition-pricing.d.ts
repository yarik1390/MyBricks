export const USED_REFERENCE_RATIO: number;
export function conditionQuote(condition: unknown, sealed: number, used: number, newSales?: number): {value: number, basis: string};
export function isProxyBasis(basis: unknown): boolean;
export function calibratedRange<T extends {
  fair_value: number | null, low: number | null, high: number | null,
  independent_family_count: number, confidence: string, condition: string
}>(state: T): T;
