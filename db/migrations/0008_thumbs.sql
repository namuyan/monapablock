-- monapablock schema 8: thumbnails of Monacard images.
--
-- `index` makes a small WebP of every Monacard image (from the IPFS node) into
-- MB_DATA_DIR/thumbs/<cid>.webp, and `serve` returns it at /thumb/<cid>.webp. The web UI shows
-- only these (a card image is up to 10 MB). Content under a CID never changes, so this table
-- is not rolled back.
--   status: pending (to make, or to retry after next_try_at), ok (the file exists),
--           invalid (the content is not an image this can read; not retried)
CREATE TABLE ipfs_thumbs (
  cid TEXT PRIMARY KEY,
  status TEXT NOT NULL,
  tries INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  bytes INTEGER,
  width INTEGER,
  height INTEGER,
  next_try_at INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
CREATE INDEX ipfs_thumbs_status ON ipfs_thumbs (status, next_try_at);
