-- Pricing launch audit, pass 1 (read-only).

-- name: cron_pricing_3d
SELECT name, status, COUNT(*) AS n, MAX(started_at) AS last_start,
  MAX(CASE WHEN status != 'ok' AND status != 'success' THEN substr(COALESCE(error, summary), 1, 240) END) AS sample_problem
FROM cron_runs
WHERE started_at >= datetime('now', '-3 days')
GROUP BY name, status ORDER BY name, status

-- name: cron_last_per_job
SELECT name, status, started_at, duration_ms, substr(COALESCE(error, summary), 1, 300) AS msg
FROM cron_runs c
WHERE id = (SELECT MAX(id) FROM cron_runs c2 WHERE c2.name = c.name)
  AND started_at >= datetime('now', '-30 days')
ORDER BY name

-- name: state_conf_new
SELECT confidence, evidence_quality, COUNT(*) AS n, SUM(fair_value IS NULL) AS null_value
FROM set_valuation_state WHERE condition = 'new_sealed' GROUP BY confidence, evidence_quality

-- name: signals_by_source
SELECT source, provider_family, signal_type, condition, match_status, COUNT(*) AS n,
  SUM(checked_at >= datetime('now', '-7 days')) AS checked_7d, MAX(checked_at) AS last_checked
FROM pricing_signals GROUP BY source, provider_family, signal_type, condition, match_status ORDER BY n DESC

-- name: lost_price_7d
SELECT h.set_num, ls.name, ls.year, ls.retail_price, h.fair_value AS value_7d_ago, h.confidence AS conf_7d_ago,
  s.fair_value AS value_now, s.confidence AS conf_now, ls.category
FROM set_valuation_history_v2 h
JOIN lego_sets ls ON ls.set_num = h.set_num
LEFT JOIN set_valuation_state s ON s.set_num = h.set_num AND s.condition = 'new_sealed'
WHERE h.condition = 'new_sealed' AND h.snapshot_date = date('now', '-7 days') AND h.fair_value > 0
  AND (s.fair_value IS NULL OR s.fair_value <= 0)
LIMIT 400

-- name: lost_price_7d_count
SELECT COUNT(*) AS n FROM set_valuation_history_v2 h
LEFT JOIN set_valuation_state s ON s.set_num = h.set_num AND s.condition = 'new_sealed'
WHERE h.condition = 'new_sealed' AND h.snapshot_date = date('now', '-7 days') AND h.fair_value > 0
  AND (s.fair_value IS NULL OR s.fair_value <= 0)

-- name: history_dates
SELECT snapshot_date, COUNT(*) AS n, SUM(fair_value > 0) AS priced FROM set_valuation_history_v2
WHERE condition = 'new_sealed' AND snapshot_date >= date('now', '-10 days') GROUP BY snapshot_date

-- name: moved_7d_big
SELECT h.set_num, ls.name, ls.year, ls.retired, ls.retail_price, h.fair_value AS v7, s.fair_value AS v_now,
  ROUND(s.fair_value / h.fair_value, 2) AS ratio, h.confidence AS c7, s.confidence AS c_now, s.basis_json, s.flags_json
FROM set_valuation_history_v2 h
JOIN set_valuation_state s ON s.set_num = h.set_num AND s.condition = 'new_sealed'
JOIN lego_sets ls ON ls.set_num = h.set_num
WHERE h.condition = 'new_sealed' AND h.snapshot_date = date('now', '-7 days') AND h.fair_value >= 20
  AND s.fair_value > 0 AND (s.fair_value / h.fair_value > 1.5 OR s.fair_value / h.fair_value < 0.67)
ORDER BY h.fair_value DESC LIMIT 300

-- name: moved_7d_count
SELECT SUM(s.fair_value / h.fair_value > 1.5) AS up50, SUM(s.fair_value / h.fair_value < 0.67) AS down33,
  SUM(s.fair_value / h.fair_value BETWEEN 0.9 AND 1.1) AS within10, COUNT(*) AS n
FROM set_valuation_history_v2 h
JOIN set_valuation_state s ON s.set_num = h.set_num AND s.condition = 'new_sealed'
WHERE h.condition = 'new_sealed' AND h.snapshot_date = date('now', '-7 days') AND h.fair_value >= 5 AND s.fair_value > 0

-- name: popular_sets
SELECT ls.set_num, ls.name, ls.theme, ls.year, ls.retired, ls.retail_price, ls.brickset_msrp, ls.exit_date, ls.lego_availability,
  s.fair_value, s.low, s.high, s.confidence, s.evidence_quality, s.sample_count, s.independent_family_count,
  s.basis_json, s.flags_json, s.evidence_at,
  (SELECT group_concat(p.source || ':' || p.signal_type || ':' || ROUND(p.value, 2) || ':' || COALESCE(p.sample_count, '') || ':' || substr(p.checked_at, 1, 10) || ':' || p.match_status, ' | ')
     FROM pricing_signals p WHERE p.set_num = ls.set_num AND p.condition = 'new_sealed') AS sigs
FROM lego_sets ls
LEFT JOIN set_valuation_state s ON s.set_num = ls.set_num AND s.condition = 'new_sealed'
WHERE ls.year >= 2014 AND ls.retail_price >= 60
  AND ls.theme IN ('Star Wars', 'Icons', 'Creator Expert', 'Technic', 'Harry Potter', 'Ideas', 'Marvel Super Heroes', 'Super Heroes Marvel', 'Architecture', 'Botanical Collection', 'Art', 'Disney', 'Ninjago', 'City', 'Super Mario', 'Lord of the Rings', 'Jurassic World', 'Batman', 'DC Comics Super Heroes', 'Speed Champions', 'Friends', 'Minecraft', 'Avatar', 'Wicked', 'Sonic the Hedgehog', 'Animal Crossing', 'Monkie Kid', 'Dreamzzz')
ORDER BY ls.retail_price DESC
LIMIT 700

-- name: owned_sets
SELECT uc.set_num, COUNT(*) AS owners, ls.name, ls.year, ls.retired, ls.retail_price, s.fair_value, s.low, s.high, s.confidence, s.basis_json, s.flags_json
FROM user_collection uc JOIN lego_sets ls ON ls.set_num = uc.set_num
LEFT JOIN set_valuation_state s ON s.set_num = uc.set_num AND s.condition = 'new_sealed'
WHERE uc.deleted_at IS NULL GROUP BY uc.set_num ORDER BY owners DESC LIMIT 300

-- name: ratio_buckets_recent
SELECT CASE WHEN ls.year >= 2025 THEN '2025+' WHEN ls.year >= 2023 THEN '2023-24' WHEN ls.year >= 2020 THEN '2020-22' ELSE 'older' END AS age,
  ls.retired,
  COUNT(*) AS n,
  SUM(s.fair_value / ls.retail_price < 0.5) AS under_half,
  SUM(s.fair_value / ls.retail_price < 0.75) AS under_75,
  SUM(s.fair_value / ls.retail_price > 2) AS over_2x,
  SUM(s.fair_value / ls.retail_price > 4) AS over_4x
FROM set_valuation_state s JOIN lego_sets ls ON ls.set_num = s.set_num
WHERE s.condition = 'new_sealed' AND s.fair_value > 0 AND ls.retail_price >= 10 AND ls.year >= 2010
GROUP BY 1, 2

-- name: recent_under_half
SELECT ls.set_num, ls.name, ls.theme, ls.year, ls.retired, ls.retail_price, ls.exit_date, s.fair_value, s.low, s.high, s.confidence, s.basis_json, s.flags_json,
  (SELECT group_concat(p.source || ':' || p.signal_type || ':' || ROUND(p.value, 2) || ':' || COALESCE(p.sample_count, '') || ':' || substr(p.checked_at, 1, 10), ' | ')
     FROM pricing_signals p WHERE p.set_num = ls.set_num AND p.condition = 'new_sealed' AND p.match_status IN ('verified','manual')) AS sigs
FROM set_valuation_state s JOIN lego_sets ls ON ls.set_num = s.set_num
WHERE s.condition = 'new_sealed' AND s.fair_value > 0 AND ls.retail_price >= 30 AND ls.year >= 2023
  AND s.fair_value / ls.retail_price < 0.55
ORDER BY ls.retail_price DESC LIMIT 250

-- name: accuracy_reports
SELECT report_date, overall_n, typical_miss_pct, bias_pct, within_band_pct, flag_count, substr(report_json, 1, 4000) AS j FROM price_accuracy_reports ORDER BY report_date DESC LIMIT 3

-- name: source_config
SELECT key, substr(value, 1, 2000) AS value FROM app_settings WHERE key IN ('source_config') OR key LIKE 'brickowl%' OR key LIKE 'pc_bulk%' OR key LIKE 'value_model%'
