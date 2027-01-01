import type { Env } from '../types';
import { fetchTracked, isEdgeRefusal } from './http';

// Set parts, set minifigures and minifigure details come from Rebrickable's
// daily download files since 2027-01-01 (jobs/import-inventories.ts): its
// firewall refuses per-set API calls from Workers and its docs ask for the
// files. Alternate builds (MOCs) are not in the files, so they stay here.

export interface RebrickableAlternate {
  moc_num: string;
  name: string;
  num_parts: number | null;
  year: number | null;
  designer: string | null;
  // No moc_img_url: Rebrickable Terms 5.2 forbid using MOC images for any
  // purpose, so we never store or serve them (names/links only).
  moc_url: string | null;
}

// Fetch alternate builds (MOCs buildable from a set's parts) from Rebrickable,
// handling pagination. NOTE: the endpoint is /alternates/ (not /alts/, which
// 404s). Returns null only when the key is missing or the request hard-fails;
// an empty array means the set genuinely has no listed alternates.
export async function fetchSetAlternates(
  setNum: string,
  env: Env,
): Promise<RebrickableAlternate[] | null> {
  if (!env.REBRICKABLE_API_KEY) return null;
  const rb = setNum.includes('-') ? setNum : `${setNum}-1`;
  const alts: RebrickableAlternate[] = [];
  let url: string | null =
    `https://rebrickable.com/api/v3/lego/sets/${encodeURIComponent(rb)}/alternates/?page_size=100`;
  try {
    while (url) {
      // 403 here is per set, not a key problem: Rebrickable answers a bad key
      // with 401 "Invalid token", but refuses the alternates list of a few sets
      // (21066-1, 11370-1) with 403 every time. Treat that as "no alternates"
      // so the set is marked done instead of failing daily and flagging
      // Rebrickable as broken in Admin.
      const resp = await fetchTracked(env, 'rebrickable', url, {
        headers: { Authorization: `key ${env.REBRICKABLE_API_KEY}` },
      }, { okStatuses: [403, 404] });
      // The firewall's "Request blocked" page is also a 403, but HTML: that is
      // an outage, not "no alternates", so leave the set unmarked.
      if (isEdgeRefusal(resp)) {
        return alts.length ? alts : null;
      }
      if (resp.status === 404 || resp.status === 403) return alts; // no alternates for this set
      if (!resp.ok) return alts.length ? alts : null;
      const data = await resp.json() as { next?: string | null; results?: Array<{
        set_num: string; name: string; num_parts?: number; year?: number;
        designer_name?: string; moc_url?: string | null;
      }> };
      for (const r of data.results || []) {
        alts.push({
          moc_num: r.set_num,
          name: r.name,
          num_parts: r.num_parts ?? null,
          year: r.year ?? null,
          designer: r.designer_name || null,
          moc_url: r.moc_url || null,
        });
      }
      url = data.next || null;
    }
    return alts;
  } catch {
    return alts.length ? alts : null;
  }
}
