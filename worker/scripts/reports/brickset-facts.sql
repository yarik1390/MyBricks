-- brickset-facts job (Brickset year/theme/pieces for the value model), read-only.

-- name: runs
SELECT id, name, status, started_at, finished_at, duration_ms, substr(COALESCE(error, summary), 1, 400) AS msg
FROM cron_runs WHERE name IN ('brickset-facts', 'train-value-model') AND started_at >= datetime('now', '-2 days')
ORDER BY id DESC LIMIT 10

-- name: facts
SELECT COUNT(*) AS facts, MIN(year) AS min_year, MAX(year) AS max_year,
       (SELECT value FROM app_settings WHERE key = 'bs_facts_cursor') AS cursor,
       (SELECT COUNT(*) FROM lego_sets ls JOIN brickset_facts bf ON bf.set_num = ls.set_num) AS in_catalog,
       (SELECT COUNT(*) FROM lego_sets ls JOIN brickset_facts bf ON bf.set_num = ls.set_num WHERE ls.bl_new_value > 0 AND ls.bl_new_qty >= 5) AS train_rows
FROM brickset_facts

-- name: quota
SELECT service, day, used FROM api_quota WHERE service = 'brickset' ORDER BY day DESC LIMIT 3
