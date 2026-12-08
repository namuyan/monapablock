-- monapablock schema 7: Monacard and IPFS pins.
--
-- A Monacard is an asset whose description is JSON of the form
--   {"monacard": {"name": …, "owner": …, "desc": …, "tag": …, "cid": "<IPFS CID>", "ver": "2"}}
-- The asset's description is that of its last valid issuance (core's assets_info), so every
-- issuance of an asset that has ever been a card adds a row: card holds the "monacard" object
-- as JSON, or NULL when the new description is not a card. The asset's last row is its card.
-- Append-only, so a rollback is a DELETE. counterblock (v9) did not know Monacards.
CREATE TABLE monacards (
  event_index INTEGER PRIMARY KEY,
  asset TEXT NOT NULL,
  card TEXT,
  cid TEXT,
  block_index INTEGER NOT NULL
);
CREATE INDEX monacards_asset_idx ON monacards (asset, event_index);
CREATE INDEX monacards_cid_idx ON monacards (cid);
CREATE INDEX monacards_block_idx ON monacards (block_index);

-- Pins requested from the IPFS node (kubo) for the CIDs seen on chain: Monacard images and,
-- as counterblock's ipfs.py did, ipfs:// extended asset info and the images it names.
-- Not rolled back: a CID stays pinned after its issuance is rolled back.
CREATE TABLE ipfs_pins (
  cid TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  tries INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  next_try_at INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
CREATE INDEX ipfs_pins_status_idx ON ipfs_pins (status, next_try_at);

INSERT INTO monacards (event_index, asset, card, cid, block_index)
SELECT h.event_index,
  h.asset,
  CASE WHEN json_valid(json_extract(h.params, '$.description'))
    AND json_type(json_extract(h.params, '$.description'), '$.monacard') = 'object'
    AND json_type(json_extract(h.params, '$.description'), '$.monacard.cid') = 'text'
  THEN json_extract(json_extract(h.params, '$.description'), '$.monacard') END,
  CASE WHEN json_valid(json_extract(h.params, '$.description'))
    AND json_type(json_extract(h.params, '$.description'), '$.monacard') = 'object'
    AND json_type(json_extract(h.params, '$.description'), '$.monacard.cid') = 'text'
  THEN json_extract(json_extract(h.params, '$.description'), '$.monacard.cid') END,
  h.block_index
FROM asset_history h
WHERE h.event IN ('ASSET_ISSUANCE', 'ASSET_TRANSFER', 'RESET_ISSUANCE')
  AND EXISTS (
    SELECT 1 FROM asset_history c
    WHERE c.asset = h.asset
      AND c.event_index <= h.event_index
      AND c.event IN ('ASSET_ISSUANCE', 'ASSET_TRANSFER', 'RESET_ISSUANCE')
      AND json_valid(json_extract(c.params, '$.description'))
      AND json_type(json_extract(c.params, '$.description'), '$.monacard') = 'object'
      AND json_type(json_extract(c.params, '$.description'), '$.monacard.cid') = 'text'
  );
