-- monapablock schema 9: thumbnails moved to their own database (MB_DATA_DIR/thumbs.db,
-- src/indexer/thumbs.ts), so they survive a reindex and are kept in one file instead of
-- thousands. The state table of schema 8 and the thumbs/ folder are no longer used (the folder
-- can be deleted).
DROP TABLE IF EXISTS ipfs_thumbs;
DELETE FROM meta WHERE key = 'thumb_settings';
