-- monapablock schema 1: blocks, asset attributes and history, balance history, transaction stats.
-- Every table except meta carries block_index so that a rollback is DELETE ... WHERE block_index > ?.

CREATE TABLE meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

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
CREATE TABLE assets (
  asset TEXT PRIMARY KEY,
  asset_longname TEXT,
  divisible INTEGER NOT NULL,
  block_index INTEGER NOT NULL
);
CREATE INDEX assets_longname_idx ON assets (asset_longname);

-- Raw issuance-related events per asset (counterblock tracked_assets._history).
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

-- counterblock balance_changes: at most one row per (address, asset, block).
CREATE TABLE balance_changes (
  address TEXT NOT NULL,
  asset TEXT NOT NULL,
  block_index INTEGER NOT NULL,
  block_time INTEGER NOT NULL,
  quantity INTEGER NOT NULL,
  new_balance INTEGER NOT NULL,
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
