-- monapablock schema 10: a Monacard follows counterblock's description, not core's.
--
-- Schema 7 took every valid issuance's description, as core does. But issuing more, locking
-- and transferring usually carry an empty description (e.g. REALCOIN.2026), which core then
-- reports as the asset's description, so such cards disappeared. counterblock (and the
-- Monacard sites that read it) change the description only on the creating issuance and on a
-- description change (quantity 0, neither a fungible lock nor a transfer): the rows of
-- asset_descriptions. Rebuild monacards from those.
DELETE FROM monacards;

INSERT INTO monacards (event_index, asset, card, cid, block_index)
SELECT d.event_index,
  d.asset,
  CASE WHEN json_valid(d.description)
    AND json_type(d.description, '$.monacard') = 'object'
    AND json_type(d.description, '$.monacard.cid') = 'text'
  THEN json_extract(d.description, '$.monacard') END,
  CASE WHEN json_valid(d.description)
    AND json_type(d.description, '$.monacard') = 'object'
    AND json_type(d.description, '$.monacard.cid') = 'text'
  THEN json_extract(d.description, '$.monacard.cid') END,
  d.block_index
FROM asset_descriptions d
WHERE EXISTS (
  SELECT 1 FROM asset_descriptions c
  WHERE c.asset = d.asset
    AND c.event_index <= d.event_index
    AND json_valid(c.description)
    AND json_type(c.description, '$.monacard') = 'object'
    AND json_type(c.description, '$.monacard.cid') = 'text'
);
