-- monapablock schema 2: the DEX trade book (counterblock modules/dex parse_trade_book).
-- Existing databases need `reindex` from the start block to fill these tables.

-- counterblock `trades`: completed order matches, one row per match.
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

-- Order matches that pay MONA, kept until their completion (MONAPAY) turns them into trades.
-- counterblock fetched them back from counterpartyd; monapablock keeps the ORDER_MATCH params.
CREATE TABLE mona_order_matches (
  id TEXT PRIMARY KEY,
  block_index INTEGER NOT NULL,
  params TEXT NOT NULL
);
CREATE INDEX mona_order_matches_block_idx ON mona_order_matches (block_index);

-- First block whose trades are indexed: blocks indexed before this migration have none until
-- `reindex` (to a height below it) rebuilds them. rollbackTo lowers it.
INSERT INTO meta (key, value)
  SELECT 'trades_from', CAST(COALESCE(MAX(block_index) + 1, 0) AS TEXT) FROM blocks;
