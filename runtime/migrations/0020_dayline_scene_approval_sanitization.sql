-- Backfill explicit approvalStatus and scrub internal source_spans keys on existing dayline_curations scenes
UPDATE dayline_curations
SET scenes_json = (
  SELECT COALESCE(json_group_array(
    CASE
      WHEN json_type(sc.value, '$.source_spans') = 'array' THEN
        json_set(
          sc.value,
          '$.approvalStatus',
          CASE
            WHEN NULLIF(COALESCE(json_extract(sc.value, '$.approvalStatus'), ''), '') IS NOT NULL
              THEN json_extract(sc.value, '$.approvalStatus')
            WHEN (json_extract(sc.value, '$.id') LIKE 'highlight-%' OR json_extract(sc.value, '$.id') LIKE 'loki:%')
              AND EXISTS (
                SELECT 1
                FROM dayline_archive_summaries s
                WHERE s.video_no = COALESCE(
                  NULLIF(CAST(json_extract(sc.value, '$.originalVodId') AS TEXT), ''),
                  CASE WHEN dayline_curations.broadcast_key LIKE 'chzzk:%' THEN substr(dayline_curations.broadcast_key, 7) ELSE '' END
                )
                AND json_type(s.metadata_json, '$.lokiVersionCode') = 'integer'
                AND json_extract(s.metadata_json, '$.lokiVersionCode') >= 3000007000
                AND COALESCE(json_extract(s.metadata_json, '$.withdrawn'), 0) = 0
              )
              THEN 'approved'
            ELSE 'pending'
          END,
          '$.source_spans',
          json((
            SELECT COALESCE(json_group_array(
              json_remove(
                sp.value,
                '$.story_roles',
                '$.d1_refs',
                '$.d2_refs',
                '$.point_refs',
                '$.evidence_refs',
                '$.reason'
              )
            ), '[]')
            FROM json_each(json_extract(sc.value, '$.source_spans')) sp
          ))
        )
      ELSE
        json_set(
          sc.value,
          '$.approvalStatus',
          CASE
            WHEN NULLIF(COALESCE(json_extract(sc.value, '$.approvalStatus'), ''), '') IS NOT NULL
              THEN json_extract(sc.value, '$.approvalStatus')
            WHEN (json_extract(sc.value, '$.id') LIKE 'highlight-%' OR json_extract(sc.value, '$.id') LIKE 'loki:%')
              AND EXISTS (
                SELECT 1
                FROM dayline_archive_summaries s
                WHERE s.video_no = COALESCE(
                  NULLIF(CAST(json_extract(sc.value, '$.originalVodId') AS TEXT), ''),
                  CASE WHEN dayline_curations.broadcast_key LIKE 'chzzk:%' THEN substr(dayline_curations.broadcast_key, 7) ELSE '' END
                )
                AND json_type(s.metadata_json, '$.lokiVersionCode') = 'integer'
                AND json_extract(s.metadata_json, '$.lokiVersionCode') >= 3000007000
                AND COALESCE(json_extract(s.metadata_json, '$.withdrawn'), 0) = 0
              )
              THEN 'approved'
            ELSE 'pending'
          END
        )
    END
  ), '[]')
  FROM json_each(dayline_curations.scenes_json) sc
)
WHERE json_valid(scenes_json) = 1
  AND json_array_length(scenes_json) > 0;

UPDATE dayline_archive_state
SET version = version + 1
WHERE id = 1
  AND EXISTS (
    SELECT 1
    FROM dayline_curations
    WHERE json_valid(scenes_json) = 1
      AND json_array_length(scenes_json) > 0
  );
