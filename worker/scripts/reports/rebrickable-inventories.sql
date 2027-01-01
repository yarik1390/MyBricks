-- Rebrickable download-file import (PR #290), read-only health check.

-- name: runs
SELECT id, name, status, started_at, finished_at, heartbeat_at, duration_ms, substr(COALESCE(error, summary), 1, 400) AS msg
FROM cron_runs
WHERE name IN ('rebrickable-inventories', 'weekly-import-sets', 'weekly-import-figs')
  AND started_at >= datetime('now', '-2 days')
ORDER BY id DESC LIMIT 20

-- name: counts
SELECT (SELECT COUNT(*) FROM rb_set_inventories) AS inventories,
       (SELECT COUNT(*) FROM rb_parts) AS parts,
       (SELECT COUNT(*) FROM rb_colors) AS colors,
       (SELECT COUNT(*) FROM rb_part_images) AS images,
       (SELECT COUNT(DISTINCT set_num) FROM set_minifigs) AS sets_with_figs,
       (SELECT COUNT(*) FROM lego_sets WHERE minifigs > 0) AS sets_minifig_count,
       (SELECT COUNT(*) FROM minifigs WHERE appears_in_sets IS NOT NULL) AS figs_with_meta,
       (SELECT SUM(LENGTH(parts)) FROM rb_set_inventories) AS parts_bytes,
       (SELECT value FROM app_settings WHERE key = 'rb_inventories_version') IS NOT NULL AS pass_complete
