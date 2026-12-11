-- monapablock.db schema 1, written by `monapablock index` from counterparty-core's events.
--
-- Every table except meta, extinfo_state and ipfs_pins carries block_index, so a rollback is
-- DELETE ... WHERE block_index > ? (ROLLBACK_TABLES in src/indexer/db.ts). The tables are
-- filled while indexing from the start block; a change that needs older blocks again is made
-- with `monapablock reindex`. application_id marks this schema line (a database from an earlier
-- development version has 0 there and is refused with a message to delete it).
PRAGMA application_id = 1297107778; -- 'MPKB'

CREATE TABLE meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
-- Last block whose trades went into marketcap_history (counterblock last_block_assets_compiled).
INSERT INTO meta (key, value) VALUES ('marketcap_last_block', '0');

CREATE TABLE blocks (
  block_index INTEGER PRIMARY KEY,
  block_hash TEXT NOT NULL,
  previous_block_hash TEXT,
  block_time INTEGER NOT NULL,
  event_count INTEGER NOT NULL,
  first_event_index INTEGER,
  last_event_index INTEGER
);

-- Attributes needed to normalize quantities and name assets; first valid issuance wins.
-- asset_longname is NULL for a non-fungible asset (its longname is the asset group), as in
-- counterblock's tracked_assets.
CREATE TABLE assets (
  asset TEXT PRIMARY KEY,
  asset_longname TEXT,
  divisible INTEGER NOT NULL,
  block_index INTEGER NOT NULL
);
CREATE INDEX assets_longname_idx ON assets (asset_longname);

-- Valid issuance-related events per asset (counterblock tracked_assets._history).
CREATE TABLE asset_history (
  event_index INTEGER PRIMARY KEY,
  block_index INTEGER NOT NULL,
  block_time INTEGER NOT NULL,
  event TEXT NOT NULL,
  asset TEXT NOT NULL,
  tx_hash TEXT,
  params TEXT NOT NULL
);
CREATE INDEX asset_history_asset_idx ON asset_history (asset, block_index);
CREATE INDEX asset_history_block_idx ON asset_history (block_index);

-- counterblock tracked_assets.owner changes: the creating issuance and each transfer that is
-- not a lock (its parse_issuance branches).
CREATE TABLE asset_owners (
  event_index INTEGER PRIMARY KEY,
  asset TEXT NOT NULL,
  owner TEXT NOT NULL,
  block_index INTEGER NOT NULL
);
CREATE INDEX asset_owners_owner_idx ON asset_owners (owner);
CREATE INDEX asset_owners_asset_idx ON asset_owners (asset, event_index);
CREATE INDEX asset_owners_block_idx ON asset_owners (block_index);

-- Descriptions counterblock looks at (parse_issuance -> modify_extended_asset_info): the
-- creating issuance and each description change (quantity 0, neither a fungible lock nor a
-- transfer). The asset's last row is its description for extended info and Monacards.
CREATE TABLE asset_descriptions (
  event_index INTEGER PRIMARY KEY,
  asset TEXT NOT NULL,
  description TEXT,
  block_index INTEGER NOT NULL
);
CREATE INDEX asset_descriptions_asset_idx ON asset_descriptions (asset, event_index);
CREATE INDEX asset_descriptions_block_idx ON asset_descriptions (block_index);

-- Extended asset info fetch results, for the description row in event_index (a newer row
-- starts over). Not rolled back: a row whose event_index is no longer the asset's last is
-- ignored.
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

-- Monacards: an asset whose description (asset_descriptions) is JSON of the form
--   {"monacard": {"name": …, "owner": …, "desc": …, "tag": …, "cid": "<IPFS CID>", "ver": "2"}}
-- One row per description row of an asset that has ever been a card: card holds the
-- "monacard" object as JSON, or NULL when the description is no longer a card. The asset's
-- last row is its card. counterblock (v9) did not know Monacards.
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

-- counterblock balance_changes: at most one row per (address, asset, block). The normalized
-- columns are counterblock's floats summed message by message (each credit or debit
-- normalized with 8 significant digits); only divisible assets have them.
CREATE TABLE balance_changes (
  address TEXT NOT NULL,
  asset TEXT NOT NULL,
  block_index INTEGER NOT NULL,
  block_time INTEGER NOT NULL,
  quantity INTEGER NOT NULL,
  new_balance INTEGER NOT NULL,
  quantity_normalized REAL,
  new_balance_normalized REAL,
  PRIMARY KEY (address, asset, block_index)
);
CREATE INDEX balance_changes_asset_idx ON balance_changes (asset, block_index);
CREATE INDEX balance_changes_block_idx ON balance_changes (block_index);

-- counterblock transaction_stats, pre-aggregated per block and category.
CREATE TABLE tx_stats (
  block_index INTEGER NOT NULL,
  block_time INTEGER NOT NULL,
  category TEXT NOT NULL,
  count INTEGER NOT NULL,
  PRIMARY KEY (block_index, category)
);
CREATE INDEX tx_stats_time_idx ON tx_stats (block_time);

-- Every order match (ORDER_MATCH). The market list (get_markets_list, get_market_details)
-- reads all of them; a match paying MONA becomes a trade when it is completed later.
CREATE TABLE order_matches (
  id TEXT PRIMARY KEY,                 -- tx0_hash_tx1_hash
  event_index INTEGER NOT NULL,
  block_index INTEGER NOT NULL,        -- block of the ORDER_MATCH event
  match_block INTEGER NOT NULL,        -- tx1_block_index (v9 order_matches.block_index)
  tx0_index INTEGER NOT NULL,
  tx1_index INTEGER NOT NULL,
  tx0_address TEXT,
  tx1_address TEXT,
  forward_asset TEXT NOT NULL,
  forward_quantity INTEGER NOT NULL,
  backward_asset TEXT NOT NULL,
  backward_quantity INTEGER NOT NULL,
  completed INTEGER NOT NULL           -- 1 when the match was completed at once (no MONA)
);
CREATE INDEX order_matches_block_idx ON order_matches (block_index);

-- Matches completed later (ORDER_MATCH_UPDATE to completed: MONAPAY).
CREATE TABLE order_match_completions (
  id TEXT PRIMARY KEY,
  block_index INTEGER NOT NULL
);
CREATE INDEX order_match_completions_block_idx ON order_match_completions (block_index);

-- counterblock `trades` (modules/dex parse_trade_book): completed order matches.
CREATE TABLE trades (
  message_index INTEGER PRIMARY KEY,   -- core event_index of the match (or of its completion)
  block_index INTEGER NOT NULL,        -- block where the trade completed
  block_time INTEGER NOT NULL,
  order_match_id TEXT NOT NULL,
  order_match_tx0_index INTEGER NOT NULL,
  order_match_tx1_index INTEGER NOT NULL,
  order_match_tx0_address TEXT NOT NULL,
  order_match_tx1_address TEXT NOT NULL,
  base_asset TEXT NOT NULL,
  quote_asset TEXT NOT NULL,
  base_quantity INTEGER NOT NULL,
  quote_quantity INTEGER NOT NULL,
  base_quantity_normalized NUMERIC NOT NULL, -- int for indivisible assets (counterblock keeps ints)
  quote_quantity_normalized NUMERIC NOT NULL,
  unit_price REAL NOT NULL,
  unit_price_inverse REAL NOT NULL
);
CREATE INDEX trades_pair_time_idx ON trades (base_asset, quote_asset, block_time);
CREATE INDEX trades_time_idx ON trades (block_time);
CREATE INDEX trades_block_idx ON trades (block_index);

-- Market cap history (counterblock asset_marketcap_history), built from `trades` by the
-- indexer once it is caught up (counterblock compile_asset_market_info).
CREATE TABLE marketcap_history (
  block_index INTEGER NOT NULL,
  block_time INTEGER NOT NULL,
  asset TEXT NOT NULL,
  market_cap REAL NOT NULL,
  market_cap_as TEXT NOT NULL,
  message_index INTEGER NOT NULL      -- the trade that produced this point
);
CREATE INDEX marketcap_history_as_time_idx ON marketcap_history (market_cap_as, block_time);
CREATE INDEX marketcap_history_asset_idx ON marketcap_history (asset, market_cap_as, block_index);
CREATE INDEX marketcap_history_block_idx ON marketcap_history (block_index);

-- The newest v9 messages as core's events (event, params), at most RECENT_MESSAGES_KEEP rows
-- (get_last_n_messages).
CREATE TABLE recent_messages (
  event_index INTEGER PRIMARY KEY,
  block_index INTEGER NOT NULL,
  event TEXT NOT NULL,
  tx_hash TEXT,
  params TEXT NOT NULL
);
CREATE INDEX recent_messages_block_idx ON recent_messages (block_index);
