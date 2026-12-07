-- monapablock schema 5: counterblock's tracked_assets keeps no asset_longname for a
-- non-fungible asset (its longname is the asset group). Index time does the same from now on.
UPDATE assets SET asset_longname = NULL
WHERE asset_longname IS NOT NULL
  AND (
    SELECT coalesce(json_extract(h.params, '$.fungible'), 1) FROM asset_history h
    WHERE h.asset = assets.asset
      AND h.event IN ('ASSET_ISSUANCE', 'ASSET_TRANSFER', 'RESET_ISSUANCE')
    ORDER BY h.event_index LIMIT 1
  ) = 0;
