-- Keep 0012's immutable journal intact. These versioned decisions neither change
-- the confirmation deadline nor transfer already-received consultations.
CREATE TABLE inventory_decisions (
  seq INTEGER PRIMARY KEY,
  listing_id TEXT NOT NULL REFERENCES inventory_stock(listing_id),
  prior_event INTEGER NOT NULL REFERENCES inventory_events(seq),
  expected_version INTEGER NOT NULL,
  actor_kind TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  action TEXT NOT NULL,
  assigned_id TEXT REFERENCES dealership_memberships(id),
  reason TEXT,
  vehicle_hash TEXT,
  recorded_ms INTEGER NOT NULL DEFAULT (CAST(unixepoch('subsec')*1000 AS INTEGER)),
  UNIQUE (actor_kind,actor_id,request_id),
  UNIQUE (listing_id,expected_version),
  CHECK ((action='vehicle') = (vehicle_hash IS NOT NULL)),
  CHECK ((action='vehicle' AND actor_kind='partner' AND assigned_id IS NULL AND reason IS NULL)
    OR (action='assign' AND actor_kind='partner' AND reason IS NULL)
    OR (action='pause' AND actor_kind='partner' AND assigned_id IS NULL AND reason IS NULL)
    OR (action='reject' AND actor_kind='reviewer' AND assigned_id IS NULL AND reason IS NOT NULL
      AND reason IN ('ownership','rights','identity','duplicate','price')))
) STRICT;

CREATE TRIGGER inventory_decision_apply AFTER INSERT ON inventory_decisions
BEGIN
  SELECT RAISE(ABORT,'duplicate_request') WHERE EXISTS (
    SELECT 1 FROM inventory_events WHERE actor_kind=NEW.actor_kind AND actor_id=NEW.actor_id AND request_id=NEW.request_id
  );
  SELECT RAISE(ABORT,'stock_unavailable') WHERE NOT EXISTS (
    SELECT 1 FROM partner_listings l JOIN inventory_stock s ON s.listing_id=l.listing_id
    WHERE l.listing_id=NEW.listing_id AND l.version=NEW.expected_version
      AND l.state IN ('submitted','published') AND s.stock_state IN ('available','pending','reserved','blocked')
      AND NEW.prior_event=(SELECT max(seq) FROM inventory_events WHERE listing_id=l.listing_id)
      AND ((NEW.action='reject' AND s.stock_state='pending'
          AND EXISTS (SELECT 1 FROM platform_permissions p WHERE p.id=NEW.actor_id AND p.can_review))
        OR (NEW.action='vehicle'
          AND EXISTS (SELECT 1 FROM listing_access x WHERE x.membership_id=NEW.actor_id
            AND x.dealership_id=l.dealership_id AND x.listing_id=l.listing_id)
          AND EXISTS (SELECT 1 FROM inventory_enabled b WHERE b.id=s.binding_id AND b.region_code=l.region_code))
        OR (NEW.action='pause' AND s.stock_state IN ('available','pending')
          AND EXISTS (SELECT 1 FROM listing_access x WHERE x.membership_id=NEW.actor_id AND x.listing_id=l.listing_id))
        OR (NEW.action='assign' AND l.assigned_id IS NOT NEW.assigned_id
          AND EXISTS (SELECT 1 FROM listing_access x WHERE x.membership_id=NEW.actor_id AND x.listing_id=l.listing_id AND x.can_manage)
          AND (NEW.assigned_id IS NULL OR EXISTS (SELECT 1 FROM active_memberships m
            WHERE m.id=NEW.assigned_id AND m.role='dealer' AND m.dealership_id=l.dealership_id))))
  );
  UPDATE partner_listings SET version=version+1,
    assigned_id=CASE WHEN NEW.action='assign' THEN NEW.assigned_id ELSE assigned_id END
    WHERE listing_id=NEW.listing_id;
  UPDATE inventory_stock SET stock_state=CASE
    WHEN NEW.action='reject' THEN 'blocked'
    -- The existing reserve hold already requires explicit renewal and re-review.
    WHEN NEW.action='pause' THEN 'reserved'
    WHEN stock_state='available' THEN 'pending'
    ELSE stock_state END WHERE listing_id=NEW.listing_id;
END;

CREATE TRIGGER inventory_decision_request BEFORE INSERT ON inventory_events
WHEN EXISTS (SELECT 1 FROM inventory_decisions d WHERE d.actor_kind=NEW.actor_kind
  AND d.actor_id=NEW.actor_id AND d.request_id=NEW.request_id)
BEGIN
  SELECT RAISE(ABORT,'duplicate_request');
END;

CREATE TRIGGER inventory_decision_fixed BEFORE UPDATE ON inventory_decisions
BEGIN
  SELECT RAISE(ABORT,'immutable_event');
END;

CREATE TRIGGER inventory_decision_keep BEFORE DELETE ON inventory_decisions
BEGIN
  SELECT RAISE(ABORT,'immutable_event');
END;

-- Stable per-listing ordering, even when several actions share a millisecond.
CREATE VIEW inventory_activity AS
SELECT listing_id, seq AS anchor, 0 AS step, action, recorded_ms,
       CASE WHEN action IN ('register','price') THEN data->>'priceManwon' END AS price_manwon,
       NULL AS reason FROM inventory_events
UNION ALL
SELECT listing_id, prior_event, seq, action, recorded_ms, NULL, reason FROM inventory_decisions;

-- One private, bounded review image per listing. Keep image bytes out of the
-- immutable journal, public inventory, list responses and public asset bucket.
CREATE TABLE inventory_review_vehicle (
  listing_id TEXT PRIMARY KEY REFERENCES inventory_stock(listing_id),
  version INTEGER NOT NULL CHECK (version>0),
  model_name TEXT NOT NULL CHECK (length(model_name) BETWEEN 1 AND 80),
  model_year INTEGER,
  mileage_km INTEGER CHECK (mileage_km BETWEEN 0 AND 9999999),
  fuel TEXT,
  photo BLOB CHECK (length(photo) BETWEEN 1 AND 98304)
) STRICT;
