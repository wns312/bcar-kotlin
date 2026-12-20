-- Only a random first-party browser ID is needed. No account or network identifiers.
CREATE TABLE analytics_admin_browsers (
  visitor_id TEXT PRIMARY KEY,
  marked_at INTEGER NOT NULL
) STRICT;

-- Classify on read so the same rule covers earlier visits and later events.
-- Visits without a browser ID, legacy events and bot requests remain visible.
CREATE VIEW classified_events AS
SELECT e.*, EXISTS (
  SELECT 1 FROM visits v JOIN analytics_admin_browsers b ON b.visitor_id = v.visitor_id
  WHERE v.id = e.visit_id
) AS is_internal
FROM events e;

CREATE VIEW report_events AS SELECT * FROM classified_events WHERE is_internal = 0;
