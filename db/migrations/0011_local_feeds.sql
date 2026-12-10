-- monapablock schema 11: keep what serve used to fetch from core on every block (load test,
-- docs/SPAMTEST.md): the recent v9 messages (get_last_n_messages) and every order match
-- (get_markets_list, get_market_details).
--
-- Both tables are append-only and carry block_index, so a rollback deletes rows like the
-- other tables. They are filled while indexing: an existing database needs one full
-- `monapablock reindex` (meta reindex_required; `index` stops and `serve` answers 503 until).

-- The newest v9 messages as core's events (event, params), at most RECENT_MESSAGES_KEEP rows.
CREATE TABLE recent_messages (
  event_index INTEGER PRIMARY KEY,
  block_index INTEGER NOT NULL,
  event TEXT NOT NULL,
  tx_hash TEXT,
  params TEXT NOT NULL
);
CREATE INDEX recent_messages_block_idx ON recent_messages (block_index);

-- Every order match (ORDER_MATCH), in the shape the market list needs.
CREATE TABLE order_matches (
  id TEXT PRIMARY KEY,                 -- tx0_hash_tx1_hash
  event_index INTEGER NOT NULL,
  block_index INTEGER NOT NULL,        -- block of the ORDER_MATCH event
  match_block INTEGER NOT NULL,        -- tx1_block_index (v9 order_matches.block_index)
  tx_index INTEGER NOT NULL,           -- max(tx0_index, tx1_index)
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

INSERT INTO meta (key, value)
  SELECT 'reindex_required', 'schema 11 indexes recent messages and every order match'
  WHERE EXISTS (SELECT 1 FROM blocks);
