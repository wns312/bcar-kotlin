ALTER TABLE visits ADD COLUMN visitor_id TEXT;
CREATE INDEX visits_by_visitor ON visits (COALESCE(visitor_id, id));
