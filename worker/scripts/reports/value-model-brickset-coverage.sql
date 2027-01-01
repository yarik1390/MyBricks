-- How much of the value model's training set has Brickset-sourced fields
-- (Rebrickable Terms 5.4 / AI Policy: no Rebrickable content in model training).

-- name: coverage
SELECT COUNT(*) AS train_rows,
       SUM(CASE WHEN brickset_enriched_at IS NOT NULL THEN 1 ELSE 0 END) AS bs_enriched,
       SUM(CASE WHEN launch_date IS NOT NULL THEN 1 ELSE 0 END) AS has_launch_date,
       SUM(CASE WHEN subtheme IS NOT NULL AND subtheme != '' THEN 1 ELSE 0 END) AS has_subtheme,
       SUM(CASE WHEN theme_group IS NOT NULL THEN 1 ELSE 0 END) AS has_theme_group,
       SUM(CASE WHEN brickset_set_id IS NOT NULL THEN 1 ELSE 0 END) AS has_bs_id,
       SUM(CASE WHEN brickset_msrp > 0 THEN 1 ELSE 0 END) AS has_bs_msrp,
       SUM(CASE WHEN brickset_rating > 0 THEN 1 ELSE 0 END) AS has_bs_rating,
       SUM(CASE WHEN year < 2000 THEN 1 ELSE 0 END) AS pre2000,
       SUM(CASE WHEN year < 2000 AND brickset_enriched_at IS NOT NULL THEN 1 ELSE 0 END) AS pre2000_bs
FROM lego_sets WHERE bl_new_value > 0 AND bl_new_qty >= 5 AND year > 0

-- name: catalog
SELECT COUNT(*) AS sets,
       SUM(CASE WHEN brickset_enriched_at IS NOT NULL THEN 1 ELSE 0 END) AS bs_enriched,
       SUM(CASE WHEN launch_date IS NOT NULL THEN 1 ELSE 0 END) AS has_launch_date,
       SUM(CASE WHEN theme_group IS NOT NULL THEN 1 ELSE 0 END) AS has_theme_group,
       SUM(CASE WHEN image_url LIKE '%rebrickable%' THEN 1 ELSE 0 END) AS rb_image,
       SUM(CASE WHEN brickset_image_urls IS NOT NULL THEN 1 ELSE 0 END) AS bs_images
FROM lego_sets

-- name: training_images
SELECT source, COUNT(*) AS n, COUNT(DISTINCT set_num) AS sets FROM training_images GROUP BY source
