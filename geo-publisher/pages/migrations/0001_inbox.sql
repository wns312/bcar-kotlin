CREATE TABLE consultations (
  id INTEGER PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,
  receipt TEXT NOT NULL UNIQUE,
  listing_id TEXT NOT NULL,
  contact TEXT NOT NULL,
  message TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'in_progress', 'complete')),
  version INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  updated_by TEXT
) STRICT;

CREATE INDEX consultations_status_id ON consultations (status, id);

CREATE TABLE consultation_status_history (
  consultation_id INTEGER NOT NULL REFERENCES consultations(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('new', 'in_progress', 'complete')),
  changed_at INTEGER NOT NULL,
  changed_by TEXT NOT NULL,
  PRIMARY KEY (consultation_id, version)
) STRICT;

CREATE TABLE events (
  source TEXT NOT NULL CHECK (source IN ('browser', 'server')),
  event_id TEXT NOT NULL,
  schema_version INTEGER NOT NULL CHECK (schema_version = 1),
  name TEXT NOT NULL CHECK (name IN (
    'page_view', 'listing_view', 'search_submit', 'gallery_open', 'inspection_view',
    'consultation_open', 'consultation_submit', 'consultation_received'
  )),
  page TEXT NOT NULL CHECK (page IN ('home', 'inventory', 'detail', 'receipt')),
  listing_id TEXT,
  received_at INTEGER NOT NULL,
  PRIMARY KEY (source, event_id),
  CHECK ((source = 'server') = (name = 'consultation_received')),
  CHECK ((source = 'server') = (page = 'receipt'))
) STRICT;

CREATE INDEX events_received_at ON events (received_at);

CREATE TRIGGER consultation_received AFTER INSERT ON consultations
BEGIN
  INSERT INTO events (source, event_id, schema_version, name, page, listing_id, received_at)
  VALUES ('server', lower(hex(randomblob(16))), 1, 'consultation_received', 'receipt', NEW.listing_id, NEW.created_at);
END;

CREATE TRIGGER consultation_status_changed AFTER UPDATE OF status ON consultations
WHEN NEW.status <> OLD.status
BEGIN
  INSERT INTO consultation_status_history (consultation_id, version, status, changed_at, changed_by)
  VALUES (NEW.id, NEW.version, NEW.status, NEW.updated_at, NEW.updated_by);
END;
