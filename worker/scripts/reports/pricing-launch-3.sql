-- Pricing launch audit, pass 3 (read-only).

-- name: formula_ai_by_theme
SELECT COALESCE(ls.theme, '?') AS theme, COALESCE(ls.category, '?') AS category, ls.valuation_method, COUNT(*) AS n,
  ROUND(AVG(s.fair_value), 1) AS avg_value, MIN(substr(ls.cached_at, 1, 10)) AS oldest, MAX(substr(ls.cached_at, 1, 10)) AS newest,
  SUM(ls.pieces > 0) AS with_pieces, SUM(ls.brickset_msrp > 0) AS with_msrp
FROM set_valuation_state s JOIN lego_sets ls ON ls.set_num = s.set_num
WHERE s.condition = 'new_sealed' AND s.fair_value > 0
  AND (s.basis_json LIKE '%"provider_family":"formula"%' OR s.basis_json LIKE '%"provider_family":"ai"%')
  AND s.basis_json NOT LIKE '%"signal_type":"sold"%' AND s.basis_json NOT LIKE '%"signal_type":"modeled"%'
GROUP BY 1, 2, 3 ORDER BY n DESC LIMIT 60

-- name: formula_sample
SELECT ls.set_num, ls.name, ls.theme, ls.category, ls.year, ls.pieces, ls.retail_price, ls.brickset_msrp, ls.valuation_method, s.fair_value, ls.cached_at
FROM set_valuation_state s JOIN lego_sets ls ON ls.set_num = s.set_num
WHERE s.condition = 'new_sealed' AND s.fair_value > 0
  AND s.basis_json LIKE '%"provider_family":"formula"%'
  AND s.basis_json NOT LIKE '%"signal_type":"sold"%' AND s.basis_json NOT LIKE '%"signal_type":"modeled"%'
  AND COALESCE(ls.theme, '') NOT IN ('Gear', 'Books')
ORDER BY random() LIMIT 40

-- name: owned_estimate_kinds
SELECT
  CASE WHEN s.basis_json LIKE '%"signal_type":"sold"%' THEN 'sold'
       WHEN s.basis_json LIKE '%"signal_type":"modeled"%' THEN 'modeled'
       WHEN s.basis_json LIKE '%"provider_family":"value_model"%' THEN 'value_model'
       WHEN s.basis_json LIKE '%"provider_family":"formula"%' THEN 'formula'
       WHEN s.basis_json LIKE '%"provider_family":"ai"%' THEN 'ai'
       WHEN s.fair_value IS NULL THEN 'none' ELSE 'other' END AS kind, COUNT(*) AS n
FROM user_collection uc LEFT JOIN set_valuation_state s ON s.set_num = uc.set_num AND s.condition = 'new_sealed'
WHERE uc.deleted_at IS NULL GROUP BY 1
