-- Public photo rights and inquiry delivery are separately verified. Review
-- photos, broker contact data and old buyer inquiries are never copied.
CREATE TABLE shop_cards (
  listing_id TEXT NOT NULL REFERENCES inventory_stock(listing_id),
  version INTEGER NOT NULL,
  release_id TEXT NOT NULL,
  broker_id TEXT,
  vehicle_key TEXT NOT NULL,
  contact_ref TEXT NOT NULL,
  photo_hash TEXT NOT NULL CHECK(length(photo_hash)=64 AND photo_hash NOT GLOB '*[^a-f0-9]*'),
  disclosure TEXT NOT NULL CHECK(length(disclosure) BETWEEN 1 AND 1000),
  until_ms INTEGER NOT NULL,
  PRIMARY KEY(listing_id,version)
) STRICT;

-- No automatic fallback to brokerage when a previously transferred car closes.
CREATE TABLE shop_transfers (
  listing_id TEXT PRIMARY KEY REFERENCES inventory_stock(listing_id),
  broker_id TEXT NOT NULL,
  plate_key TEXT NOT NULL,
  presentation TEXT NOT NULL,
  source_release TEXT NOT NULL,
  version INTEGER NOT NULL,
  recorded_ms INTEGER NOT NULL DEFAULT (CAST(unixepoch('subsec')*1000 AS INTEGER)),
  UNIQUE(plate_key,presentation),
  FOREIGN KEY(listing_id,version) REFERENCES shop_cards(listing_id,version)
) STRICT;

CREATE INDEX shop_broker_source ON shop_transfers(broker_id,source_release);

CREATE TRIGGER shop_transfer_fixed BEFORE UPDATE ON shop_transfers
BEGIN
  SELECT RAISE(ABORT,'immutable_transfer');
END;

CREATE TRIGGER shop_transfer_keep BEFORE DELETE ON shop_transfers
BEGIN
  SELECT RAISE(ABORT,'immutable_transfer');
END;

CREATE TRIGGER shop_no_relist BEFORE INSERT ON inventory_legacy_plates
WHEN NEW.broker_id IS NOT NULL AND EXISTS (SELECT 1 FROM shop_transfers t
  WHERE t.plate_key=NEW.plate_key AND t.presentation=NEW.broker_presentation)
BEGIN
  SELECT RAISE(ABORT,'retired_broker');
END;

-- D1 applies the new head, durable transfer receipts and the pre-reviewed
-- approval together. Reuse the ordinary inventory guard and immutable journal.
CREATE TRIGGER shop_activate AFTER INSERT ON shop_transfers
BEGIN
  SELECT RAISE(ABORT,'invalid_transfer') WHERE NOT EXISTS (
    SELECT 1 FROM shop_cards c JOIN partner_listings l ON l.listing_id=c.listing_id
    JOIN inventory_stock s ON s.listing_id=l.listing_id
    JOIN inventory_owner_reviews r ON r.listing_id=c.listing_id AND r.version=c.version-1
      AND r.release_id=c.release_id AND r.broker_id=c.broker_id AND r.vehicle_key=c.vehicle_key
    WHERE c.listing_id=NEW.listing_id AND c.version=NEW.version AND c.broker_id=NEW.broker_id
      AND c.release_id=NEW.source_release AND l.plate_key=NEW.plate_key AND s.presentation=NEW.presentation
  );
  SELECT RAISE(ABORT,'retired_broker') WHERE EXISTS (
    SELECT 1 FROM inventory_legacy_plates x WHERE x.plate_key=NEW.plate_key AND x.broker_presentation=NEW.presentation
  );
  INSERT INTO inventory_events(actor_kind,actor_id,dealership_id,request_id,fingerprint,listing_id,action,expected_version,data)
  SELECT 'reviewer',r.reviewer_id,l.dealership_id,'transfer:'||r.request_id,r.release_id,l.listing_id,'approve',l.version,
    json_object('vehicleKey',r.vehicle_key,'ownerId',l.dealership_id,'ownershipRef',r.ownership_ref,'rightsRef',r.rights_ref)
  FROM inventory_owner_reviews r JOIN platform_permissions p ON p.id=r.reviewer_id AND p.can_review
  JOIN partner_listings l ON l.listing_id=r.listing_id AND l.version=r.version
  JOIN inventory_stock s ON s.listing_id=l.listing_id AND s.stock_state='pending' AND s.until_ms>NEW.recorded_ms
  JOIN inventory_enabled b ON b.id=s.binding_id AND b.region_code=l.region_code
  JOIN shop_cards c ON c.listing_id=l.listing_id AND c.version=NEW.version AND c.contact_ref=b.contact_ref
  WHERE r.release_id=NEW.source_release AND r.listing_id=NEW.listing_id AND r.version=NEW.version-1
    AND c.until_ms>NEW.recorded_ms AND (l.assigned_id IS NULL OR EXISTS (
      SELECT 1 FROM active_memberships m WHERE m.id=l.assigned_id AND m.dealership_id=l.dealership_id AND m.role='dealer'))
    AND NOT EXISTS (SELECT 1 FROM inventory_legacy_plates x WHERE x.plate_key=l.plate_key);
END;

CREATE VIEW shop_public AS
SELECT p.listing_id,p.release_id,p.dealership_id,p.version,p.region_code,p.price_manwon,
       o.shop_name,v.model_name,v.model_year,v.mileage_km,v.fuel,c.photo_hash,c.disclosure
FROM inventory_public p
JOIN inventory_stock s ON s.listing_id=p.listing_id
JOIN shop_cards c ON c.listing_id=p.listing_id AND c.version=p.version
  AND c.vehicle_key=s.vehicle_key AND c.contact_ref=p.contact_ref AND c.until_ms>unixepoch('subsec')*1000
JOIN inventory_review_vehicle v ON v.listing_id=p.listing_id
JOIN partner_applications o ON o.shop_id=p.dealership_id AND o.role='owner' AND o.state='active'
WHERE c.broker_id IS NULL OR EXISTS (SELECT 1 FROM shop_transfers t WHERE t.listing_id=c.listing_id
  AND t.broker_id=c.broker_id AND t.source_release=c.release_id AND t.version=c.version);

CREATE TRIGGER shop_lead_guard BEFORE INSERT ON consultations
WHEN EXISTS (SELECT 1 FROM shop_cards c WHERE c.listing_id=NEW.listing_id)
  AND NOT EXISTS (SELECT 1 FROM shop_public p WHERE p.listing_id=NEW.listing_id)
BEGIN
  SELECT RAISE(ABORT,'listing_unavailable');
END;
