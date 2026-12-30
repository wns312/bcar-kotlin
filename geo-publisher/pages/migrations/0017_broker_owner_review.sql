-- Old snapshots and direct/unknown sales remain hard conflicts. Only the trusted
-- release producer can attach evidence to an immutable, complete snapshot.
ALTER TABLE inventory_legacy_plates ADD COLUMN broker_id TEXT;
ALTER TABLE inventory_legacy_plates ADD COLUMN broker_owner TEXT;
ALTER TABLE inventory_legacy_plates ADD COLUMN broker_presentation TEXT;

CREATE UNIQUE INDEX inventory_broker_identity ON inventory_legacy_plates(release_id,broker_id)
WHERE broker_id IS NOT NULL;

-- A name is only a review hint. Require one active matching shop, the entire
-- plate, the exact sale cycle, a verified binding and a current lead recipient.
CREATE VIEW inventory_owner_candidates AS
SELECT l.listing_id,l.version,l.dealership_id,h.release_id,x.broker_id,
       s.presentation,s.vehicle_key,b.contact_ref
FROM inventory_stock s
JOIN partner_listings l ON l.listing_id=s.listing_id AND l.dealership_id=s.dealership_id
JOIN inventory_enabled b ON b.id=s.binding_id AND b.dealership_id=l.dealership_id AND b.region_code=l.region_code
JOIN inventory_legacy_head h ON h.singleton=1 AND h.expires_ms>unixepoch('subsec')*1000
JOIN inventory_legacy_plates x ON x.release_id=h.release_id AND x.plate_key=l.plate_key
  AND x.broker_id IS NOT NULL AND x.broker_presentation=s.presentation
JOIN partner_applications o ON o.shop_id=l.dealership_id AND o.role='owner' AND o.state='active'
  AND replace(o.shop_name,' ','')=replace(x.broker_owner,' ','')
WHERE l.state IN ('submitted','published') AND s.stock_state='pending' AND s.trade='direct'
  AND s.until_ms>unixepoch('subsec')*1000 AND length(trim(b.contact_ref))>0
  AND NOT EXISTS (SELECT 1 FROM partner_applications other WHERE other.role='owner' AND other.state='active'
    AND other.shop_id<>l.dealership_id AND replace(other.shop_name,' ','')=replace(x.broker_owner,' ',''))
  AND (l.assigned_id IS NULL OR EXISTS (
    SELECT 1 FROM active_memberships m WHERE m.id=l.assigned_id AND m.dealership_id=l.dealership_id AND m.role='dealer'
  ));

-- Review never releases the duplicate guard, publishes an ad or moves a lead.
CREATE TABLE inventory_owner_reviews (
  listing_id TEXT NOT NULL REFERENCES inventory_stock(listing_id),
  version INTEGER NOT NULL,
  release_id TEXT NOT NULL,
  broker_id TEXT NOT NULL,
  reviewer_id TEXT NOT NULL REFERENCES platform_accounts(id),
  request_id TEXT NOT NULL,
  vehicle_key TEXT NOT NULL CHECK(length(vehicle_key)=64 AND vehicle_key NOT GLOB '*[^0-9a-f]*'),
  ownership_ref TEXT NOT NULL CHECK(length(ownership_ref)>0),
  rights_ref TEXT NOT NULL CHECK(length(rights_ref)>0),
  recorded_ms INTEGER NOT NULL DEFAULT (CAST(unixepoch('subsec')*1000 AS INTEGER)),
  PRIMARY KEY(listing_id,version,release_id),
  UNIQUE(reviewer_id,request_id)
) STRICT;

CREATE TRIGGER inventory_review_fixed BEFORE UPDATE ON inventory_owner_reviews
BEGIN
  SELECT RAISE(ABORT,'immutable_event');
END;

CREATE TRIGGER inventory_review_keep BEFORE DELETE ON inventory_owner_reviews
BEGIN
  SELECT RAISE(ABORT,'immutable_event');
END;

CREATE INDEX inventory_review_vehicle_key ON inventory_owner_reviews(release_id,vehicle_key);

-- Re-check the current version, permission and any intervening identity conflicts.
CREATE VIEW inventory_owner_verified AS
SELECT c.listing_id,c.version,c.release_id,c.broker_id,c.dealership_id,c.contact_ref,r.vehicle_key
FROM inventory_owner_candidates c
JOIN inventory_owner_reviews r ON r.listing_id=c.listing_id AND r.version=c.version
  AND r.release_id=c.release_id AND r.broker_id=c.broker_id
JOIN platform_permissions p ON p.id=r.reviewer_id AND p.can_review
WHERE (c.vehicle_key IS NULL OR c.vehicle_key=r.vehicle_key)
  AND NOT EXISTS (SELECT 1 FROM inventory_stock s WHERE s.vehicle_key=r.vehicle_key
    AND s.listing_id<>c.listing_id AND (s.presentation=c.presentation OR s.stock_state NOT IN ('sold','returned','withdrawn')))
  AND NOT EXISTS (SELECT 1 FROM inventory_owner_reviews other JOIN partner_listings l
    ON l.listing_id=other.listing_id AND l.version=other.version
    WHERE other.release_id=c.release_id AND other.vehicle_key=r.vehicle_key AND other.listing_id<>c.listing_id);

CREATE TRIGGER inventory_review_valid AFTER INSERT ON inventory_owner_reviews
BEGIN
  SELECT RAISE(ABORT,'invalid_approval') WHERE NOT EXISTS (
    SELECT 1 FROM inventory_owner_verified v WHERE v.listing_id=NEW.listing_id
      AND v.version=NEW.version AND v.release_id=NEW.release_id AND v.broker_id=NEW.broker_id
  );
END;
