-- Nullable for earlier visits and attributed traffic. Never backfill from later actions.
ALTER TABLE visits ADD COLUMN direct_country TEXT;
ALTER TABLE visits ADD COLUMN direct_device TEXT;
ALTER TABLE visits ADD COLUMN direct_browser TEXT;
ALTER TABLE visits ADD COLUMN direct_app TEXT;
ALTER TABLE visits ADD COLUMN direct_query_keys TEXT;
ALTER TABLE visits ADD COLUMN direct_bot_hint TEXT;
