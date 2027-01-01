-- Pricing launch audit, pass 2 (read-only).

-- name: over_2x_current
SELECT ls.set_num, ls.name, ls.theme, ls.year, ls.retired, ls.retail_price, ls.brickset_msrp, ls.lego_availability, ls.exit_date,
  s.fair_value, s.confidence, s.basis_json, s.flags_json,
  (SELECT group_concat(p.source || ':' || p.signal_type || ':' || ROUND(p.value, 2) || ':' || COALESCE(p.sample_count, '') || ':' || substr(p.checked_at, 1, 10), ' | ')
     FROM pricing_signals p WHERE p.set_num = ls.set_num AND p.condition = 'new_sealed' AND p.match_status IN ('verified','manual')) AS sigs
FROM set_valuation_state s JOIN lego_sets ls ON ls.set_num = s.set_num
WHERE s.condition = 'new_sealed' AND s.fair_value > 0 AND ls.retail_price >= 10 AND ls.year >= 2023 AND ls.retired = 0
  AND s.fair_value / ls.retail_price > 2
ORDER BY s.fair_value / ls.retail_price DESC LIMIT 200

-- name: estimate_only_big
SELECT ls.set_num, ls.name, ls.theme, ls.category, ls.year, ls.pieces, ls.retail_price, ls.brickset_msrp, ls.valuation_method, ls.current_value,
  s.fair_value, s.low, s.high, s.confidence, s.basis_json, s.flags_json
FROM set_valuation_state s JOIN lego_sets ls ON ls.set_num = s.set_num
WHERE s.condition = 'new_sealed' AND s.fair_value >= 1000
  AND s.basis_json NOT LIKE '%"signal_type":"sold"%' AND s.basis_json NOT LIKE '%"signal_type":"modeled"%'
ORDER BY s.fair_value DESC LIMIT 200

-- name: estimate_only_big_count
SELECT SUM(s.fair_value >= 1000) AS over1k, SUM(s.fair_value >= 5000) AS over5k,
  SUM(s.basis_json LIKE '%"provider_family":"formula"%') AS formula_any,
  SUM(s.basis_json LIKE '%"provider_family":"ai"%') AS ai_any
FROM set_valuation_state s
WHERE s.condition = 'new_sealed' AND s.fair_value > 0
  AND s.basis_json NOT LIKE '%"signal_type":"sold"%' AND s.basis_json NOT LIKE '%"signal_type":"modeled"%'

-- name: headline_family_mix
SELECT
  CASE WHEN basis_json LIKE '%"signal_type":"sold"%' THEN 'sold'
       WHEN basis_json LIKE '%"signal_type":"modeled"%' THEN 'modeled'
       WHEN basis_json LIKE '%"provider_family":"value_model"%' THEN 'value_model'
       WHEN basis_json LIKE '%"provider_family":"formula"%' THEN 'formula'
       WHEN basis_json LIKE '%"provider_family":"ai"%' THEN 'ai'
       ELSE 'other' END AS kind,
  confidence, COUNT(*) AS n
FROM set_valuation_state WHERE condition = 'new_sealed' AND fair_value > 0 GROUP BY 1, 2

-- name: formula_ai_sets
SELECT s.set_num, ls.name, ls.category, ls.year, ls.pieces, ls.retail_price, ls.valuation_method, s.fair_value, s.confidence, s.flags_json
FROM set_valuation_state s JOIN lego_sets ls ON ls.set_num = s.set_num
WHERE s.condition = 'new_sealed' AND s.fair_value > 0
  AND (s.basis_json LIKE '%"provider_family":"formula"%' OR s.basis_json LIKE '%"provider_family":"ai"%')
  AND s.basis_json NOT LIKE '%"signal_type":"sold"%' AND s.basis_json NOT LIKE '%"signal_type":"modeled"%'
ORDER BY s.fair_value DESC LIMIT 60

-- name: cmf_boxes
SELECT s.set_num, ls.name, ls.year, ls.retail_price, s.fair_value, s.confidence, s.basis_json
FROM set_valuation_state s JOIN lego_sets ls ON ls.set_num = s.set_num
WHERE s.condition = 'new_sealed' AND (ls.name LIKE '%Sealed Box%' OR ls.name LIKE '%Complete - All%') AND ls.year >= 2019
ORDER BY ls.year DESC LIMIT 60

-- name: no_value_popular_themes
SELECT ls.theme, COUNT(*) AS sets, SUM(s.fair_value IS NULL OR s.fair_value <= 0) AS no_value
FROM lego_sets ls LEFT JOIN set_valuation_state s ON s.set_num = ls.set_num AND s.condition = 'new_sealed'
WHERE ls.year >= 2015 AND ls.retail_price >= 20 AND COALESCE(ls.category, 'Normal') = 'Normal'
GROUP BY ls.theme HAVING no_value > 0 ORDER BY no_value DESC LIMIT 30

-- name: no_value_recent_normal
SELECT ls.set_num, ls.name, ls.theme, ls.year, ls.retail_price, ls.brickset_msrp, ls.pieces, ls.category, ls.valuation_method, s.flags_json, s.basis_json
FROM lego_sets ls LEFT JOIN set_valuation_state s ON s.set_num = ls.set_num AND s.condition = 'new_sealed'
WHERE ls.year >= 2020 AND ls.retail_price >= 20 AND COALESCE(ls.category, 'Normal') = 'Normal'
  AND (s.fair_value IS NULL OR s.fair_value <= 0)
ORDER BY ls.retail_price DESC LIMIT 80

-- name: pc_stale
SELECT SUM(checked_at < datetime('now', '-14 days')) AS stale14, SUM(checked_at < datetime('now', '-90 days')) AS stale90,
  SUM(checked_at < datetime('now', '-150 days')) AS stale150, COUNT(*) AS n
FROM pricing_signals WHERE source = 'pricecharting' AND condition = 'new_sealed' AND match_status IN ('verified','manual')

-- name: brickowl_rows
SELECT signal_type, COUNT(*) AS n, MIN(checked_at) AS oldest, MAX(checked_at) AS newest FROM pricing_signals WHERE source = 'brickowl_history' GROUP BY signal_type
