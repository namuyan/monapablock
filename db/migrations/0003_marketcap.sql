-- monapablock schema 3: market cap history (counterblock asset_marketcap_history).
-- Built from `trades` by the indexer once it is caught up (like counterblock's
-- compile_asset_market_info), so existing databases need no reindex.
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

-- Last block whose trades went into marketcap_history (counterblock last_block_assets_compiled).
INSERT INTO meta (key, value) VALUES ('marketcap_last_block', '0');
