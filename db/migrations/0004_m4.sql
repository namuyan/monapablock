-- monapablock schema 4 (M4): counterblock's normalized balance history and asset owners.

-- counterblock keeps quantity_normalized / new_balance_normalized as floats summed message by
-- message (each credit or debit normalized with 8 significant digits). Only divisible assets
-- need them; rows indexed before schema 4 stay NULL until `reindex` (readers fall back).
ALTER TABLE balance_changes ADD COLUMN quantity_normalized REAL;
ALTER TABLE balance_changes ADD COLUMN new_balance_normalized REAL;

-- counterblock tracked_assets.owner changes: the creating issuance and each transfer that is
-- not a lock (its parse_issuance branches). Append-only, so a rollback is a DELETE.
CREATE TABLE asset_owners (
  event_index INTEGER PRIMARY KEY,
  asset TEXT NOT NULL,
  owner TEXT NOT NULL,
  block_index INTEGER NOT NULL
);
CREATE INDEX asset_owners_owner_idx ON asset_owners (owner);
CREATE INDEX asset_owners_asset_idx ON asset_owners (asset, event_index);
CREATE INDEX asset_owners_block_idx ON asset_owners (block_index);

INSERT INTO asset_owners (event_index, asset, owner, block_index)
SELECT h.event_index, h.asset, json_extract(h.params, '$.issuer'), h.block_index
FROM asset_history h
WHERE h.event IN ('ASSET_ISSUANCE', 'ASSET_TRANSFER', 'RESET_ISSUANCE')
  AND json_extract(h.params, '$.issuer') IS NOT NULL
  AND (
    NOT EXISTS (
      SELECT 1 FROM asset_history p
      WHERE p.asset = h.asset
        AND p.event IN ('ASSET_ISSUANCE', 'ASSET_TRANSFER', 'RESET_ISSUANCE')
        AND p.event_index < h.event_index
    )
    OR (
      coalesce(json_extract(h.params, '$.transfer'), 0) != 0
      AND NOT (
        coalesce(json_extract(h.params, '$.locked'), 0) != 0
        AND coalesce(json_extract(h.params, '$.fungible'), 1) != 0
      )
    )
  );
