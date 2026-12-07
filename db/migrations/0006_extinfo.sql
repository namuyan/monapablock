-- monapablock schema 6 (M5): counterblock's asset_extended_info.
--
-- counterblock (parse_issuance -> modify_extended_asset_info) looks at the description of the
-- creating issuance and of each description change: a .json URL (re)starts a fetch of the
-- asset info, anything else removes the entry. asset_descriptions keeps those descriptions
-- (append-only, so a rollback is a DELETE); the asset's last row decides its info_url.
CREATE TABLE asset_descriptions (
  event_index INTEGER PRIMARY KEY,
  asset TEXT NOT NULL,
  description TEXT,
  block_index INTEGER NOT NULL
);
CREATE INDEX asset_descriptions_asset_idx ON asset_descriptions (asset, event_index);
CREATE INDEX asset_descriptions_block_idx ON asset_descriptions (block_index);

-- Fetch results, for the description row in event_index (a newer row starts over).
-- Not rolled back: a row whose event_index is no longer the asset's last is ignored.
CREATE TABLE extinfo_state (
  asset TEXT PRIMARY KEY,
  event_index INTEGER NOT NULL,
  info_url TEXT NOT NULL,
  info_status TEXT NOT NULL,
  fetch_info_retry INTEGER NOT NULL,
  info_data TEXT NOT NULL,
  errors TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

INSERT INTO asset_descriptions (event_index, asset, description, block_index)
SELECT h.event_index, h.asset, json_extract(h.params, '$.description'), h.block_index
FROM asset_history h
WHERE h.event IN ('ASSET_ISSUANCE', 'ASSET_TRANSFER', 'RESET_ISSUANCE')
  AND (
    NOT EXISTS (
      SELECT 1 FROM asset_history p
      WHERE p.asset = h.asset
        AND p.event IN ('ASSET_ISSUANCE', 'ASSET_TRANSFER', 'RESET_ISSUANCE')
        AND p.event_index < h.event_index
    )
    OR (
      coalesce(json_extract(h.params, '$.transfer'), 0) = 0
      AND NOT (
        coalesce(json_extract(h.params, '$.locked'), 0) != 0
        AND coalesce(json_extract(h.params, '$.fungible'), 1) != 0
      )
      AND CAST(coalesce(json_extract(h.params, '$.quantity'), 0) AS TEXT) = '0'
    )
  );
