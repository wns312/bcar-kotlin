CREATE TABLE visits (
  id TEXT PRIMARY KEY,
  channel TEXT NOT NULL,
  medium TEXT NOT NULL,
  campaign TEXT,
  entry_page TEXT NOT NULL CHECK (entry_page IN ('home', 'inventory', 'saved', 'detail')),
  entry_listing TEXT,
  created_at INTEGER NOT NULL
) STRICT;

DROP TRIGGER consultation_received;
ALTER TABLE events RENAME TO events_v1;

CREATE TABLE events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source TEXT NOT NULL CHECK (source IN ('browser', 'server', 'agent')),
  event_id TEXT NOT NULL,
  schema_version INTEGER NOT NULL CHECK (schema_version IN (1, 2)),
  name TEXT NOT NULL CHECK (name IN (
    'page_view', 'listing_view', 'search_submit', 'gallery_open', 'inspection_view',
    'consultation_open', 'consultation_submit', 'consultation_received',
    'navigation', 'filter_change', 'filter_reset', 'sort_change', 'listing_click', 'favorite_add', 'favorite_remove',
    'photo_change', 'gallery_close', 'inspection_open', 'consultation_select', 'consultation_close',
    'consultation_failed', 'agent_view'
  )),
  page TEXT NOT NULL CHECK (page IN ('home', 'inventory', 'saved', 'detail', 'receipt')),
  listing_id TEXT,
  received_at INTEGER NOT NULL,
  visit_id TEXT REFERENCES visits(id),
  detail TEXT,
  step INTEGER CHECK (step BETWEEN 1 AND 1000000000),
  UNIQUE (source, event_id),
  CHECK ((source = 'server') = (name = 'consultation_received')),
  CHECK ((source = 'server') = (page = 'receipt')),
  CHECK ((source = 'agent') = (name = 'agent_view')),
  CHECK ((schema_version = 2 AND source <> 'agent') = (visit_id IS NOT NULL)),
  CHECK ((visit_id IS NOT NULL) = (step IS NOT NULL))
) STRICT;

INSERT INTO events (source, event_id, schema_version, name, page, listing_id, received_at)
SELECT source, event_id, schema_version, name, page, listing_id, received_at FROM events_v1;
DROP TABLE events_v1;
CREATE INDEX events_received_at ON events (received_at, id);
CREATE INDEX events_visit ON events (visit_id, step, id);

-- Pass attribution to the receipt event in the same transaction, then clear it from the inbox.
ALTER TABLE consultations ADD COLUMN pending_visit TEXT;
ALTER TABLE consultations ADD COLUMN pending_step INTEGER;
CREATE TRIGGER consultation_received AFTER INSERT ON consultations
BEGIN
  INSERT INTO events (source, event_id, schema_version, name, page, listing_id, received_at, visit_id, step)
  VALUES ('server', lower(hex(randomblob(16))), CASE WHEN NEW.pending_visit IS NULL THEN 1 ELSE 2 END,
          'consultation_received', 'receipt', NEW.listing_id, NEW.created_at, NEW.pending_visit, NEW.pending_step);
  UPDATE consultations SET pending_visit = NULL, pending_step = NULL WHERE id = NEW.id AND NEW.pending_visit IS NOT NULL;
END;
