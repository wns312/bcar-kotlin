-- Apply only after the dealership admin migrations. No legacy data is backfilled or changed.
-- Fail before creating objects if the expected admin contract is absent.
SELECT s.digest, s.dealership_id, s.can_manage, a.listing_id, p.can_review, c.consultation_id
FROM active_partner_sessions s, listing_access a, platform_permissions p, consultation_scope c WHERE 0;

CREATE TABLE inventory_bindings (
  id TEXT PRIMARY KEY,
  dealership_id TEXT NOT NULL REFERENCES dealerships(id),
  source TEXT NOT NULL CHECK (source IN ('carmodoo','manual')),
  external_agency TEXT NOT NULL,
  evidence_ref TEXT NOT NULL,
  contact_ref TEXT NOT NULL,
  verified_by TEXT NOT NULL REFERENCES platform_accounts(id),
  expires_ms INTEGER NOT NULL,
  revoked_ms INTEGER,
  revoked_by TEXT REFERENCES platform_accounts(id),
  UNIQUE (dealership_id, id)
) STRICT;

CREATE UNIQUE INDEX inventory_current_binding ON inventory_bindings(source,external_agency) WHERE revoked_ms IS NULL;

CREATE VIEW inventory_enabled AS
SELECT b.*, d.region_code FROM inventory_bindings b
JOIN dealerships d ON d.id=b.dealership_id AND d.state='active'
WHERE b.revoked_ms IS NULL AND b.expires_ms > unixepoch('subsec')*1000
  AND substr(d.region_code,1,4) <> '4111'
  AND EXISTS (SELECT 1 FROM active_memberships m WHERE m.dealership_id=d.id AND m.role='owner');

-- An opaque, verified stable vehicle identity. Never use the plate alone as the permanent ID.
CREATE TABLE inventory_vehicles (
  vehicle_key TEXT PRIMARY KEY,
  first_verified_ms INTEGER NOT NULL
) STRICT;

CREATE TABLE inventory_stock (
  listing_id TEXT PRIMARY KEY,
  dealership_id TEXT NOT NULL,
  binding_id TEXT NOT NULL,
  external_id TEXT NOT NULL,
  presentation TEXT NOT NULL,
  trade TEXT NOT NULL CHECK (trade='direct'),
  price_manwon INTEGER NOT NULL CHECK (price_manwon BETWEEN 1 AND 10000000),
  stock_state TEXT NOT NULL CHECK (stock_state IN ('pending','available','reserved','sold','returned','withdrawn','blocked')),
  vehicle_key TEXT REFERENCES inventory_vehicles(vehicle_key),
  ownership_ref TEXT,
  rights_ref TEXT,
  confirmed_ms INTEGER NOT NULL,
  until_ms INTEGER NOT NULL,
  approved_by TEXT REFERENCES platform_accounts(id),
  approved_version INTEGER,
  UNIQUE(binding_id,external_id,presentation),
  UNIQUE(vehicle_key,presentation),
  FOREIGN KEY (dealership_id,binding_id) REFERENCES inventory_bindings(dealership_id,id),
  FOREIGN KEY (dealership_id,listing_id) REFERENCES partner_listings(dealership_id,listing_id)
) STRICT;

CREATE UNIQUE INDEX inventory_one_vehicle ON inventory_stock(vehicle_key)
WHERE stock_state NOT IN ('sold','returned','withdrawn');

CREATE INDEX inventory_by_presentation ON inventory_stock(presentation);

CREATE INDEX inventory_by_agency ON inventory_stock(dealership_id,stock_state,until_ms);

-- Staged by a trusted publication process. Do not switch until the entire release is verified.
CREATE TABLE inventory_legacy_plates (
  release_id TEXT NOT NULL,
  plate_key TEXT NOT NULL,
  PRIMARY KEY(release_id,plate_key)
) STRICT;

CREATE TABLE inventory_legacy_head (
  singleton INTEGER PRIMARY KEY CHECK (singleton=1),
  generation INTEGER NOT NULL CHECK (generation>0),
  release_id TEXT NOT NULL,
  expires_ms INTEGER NOT NULL,
  expected_count INTEGER NOT NULL CHECK (expected_count>0)
) STRICT;

CREATE VIEW inventory_public AS
SELECT l.listing_id, l.dealership_id, l.version, l.region_code, s.price_manwon, s.until_ms,
       b.contact_ref, h.release_id
FROM inventory_stock s
JOIN partner_listings l ON l.listing_id=s.listing_id AND l.dealership_id=s.dealership_id
JOIN inventory_enabled b ON b.id=s.binding_id AND b.dealership_id=l.dealership_id AND b.region_code=l.region_code
JOIN inventory_legacy_head h ON h.singleton=1 AND h.expires_ms > unixepoch('subsec')*1000
WHERE s.stock_state='available' AND s.trade='direct' AND l.state='published'
  AND s.approved_version=l.version AND s.until_ms > unixepoch('subsec')*1000
  AND s.vehicle_key IS NOT NULL AND s.ownership_ref IS NOT NULL AND s.rights_ref IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM inventory_legacy_plates x WHERE x.release_id=h.release_id AND x.plate_key=l.plate_key)
  AND (l.assigned_id IS NULL OR EXISTS (
    SELECT 1 FROM active_memberships m WHERE m.id=l.assigned_id AND m.dealership_id=l.dealership_id AND m.role='dealer'
  ));

-- Keep the legacy routing trigger intact. A missing partner mapping cannot enter the legacy inbox.
CREATE TRIGGER inventory_inquiry_guard BEFORE INSERT ON consultations
WHEN length(NEW.listing_id)=22 AND substr(NEW.listing_id,1,1)='p'
  AND substr(NEW.listing_id,2) NOT GLOB '*[^0-9a-f]*'
BEGIN
  SELECT RAISE(ABORT,'listing_unavailable') WHERE NOT EXISTS (
    SELECT 1 FROM inventory_public WHERE listing_id=NEW.listing_id
  );
END;

-- A command and its outcome share one SQLite statement. Retried requests never fire AFTER INSERT twice.
CREATE TABLE inventory_events (
  seq INTEGER PRIMARY KEY,
  actor_kind TEXT NOT NULL CHECK (actor_kind IN ('partner','reviewer')),
  actor_id TEXT NOT NULL,
  dealership_id TEXT NOT NULL REFERENCES dealerships(id),
  request_id TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  listing_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('register','price','renew','reserve','withdraw','sold','return','approve','block','unblock')),
  expected_version INTEGER NOT NULL,
  data TEXT NOT NULL CHECK(json_valid(data)),
  recorded_ms INTEGER NOT NULL DEFAULT (CAST(unixepoch('subsec')*1000 AS INTEGER)),
  UNIQUE(actor_kind,actor_id,request_id)
) STRICT;

CREATE INDEX inventory_event_history ON inventory_events(listing_id,seq);

CREATE INDEX inventory_dealership_activity ON inventory_events(dealership_id,recorded_ms);

CREATE TRIGGER inventory_immutable_update BEFORE UPDATE ON inventory_events
BEGIN
  SELECT RAISE(ABORT,'immutable_event');
END;

CREATE TRIGGER inventory_immutable_delete BEFORE DELETE ON inventory_events
BEGIN
  SELECT RAISE(ABORT,'immutable_event');
END;

CREATE TRIGGER inventory_event_collision BEFORE INSERT ON inventory_events
WHEN EXISTS (SELECT 1 FROM inventory_events e WHERE e.actor_kind=NEW.actor_kind AND e.actor_id=NEW.actor_id
  AND e.request_id=NEW.request_id AND (e.fingerprint<>NEW.fingerprint OR e.dealership_id<>NEW.dealership_id))
BEGIN
  SELECT RAISE(ABORT,'duplicate_request');
END;

CREATE TRIGGER inventory_register AFTER INSERT ON inventory_events WHEN NEW.action='register'
BEGIN
  SELECT RAISE(ABORT,'invalid_binding') WHERE NEW.actor_kind<>'partner' OR NEW.expected_version<>0
    OR NOT EXISTS (SELECT 1 FROM inventory_enabled b WHERE b.dealership_id=NEW.dealership_id
      AND b.id=NEW.data->>'bindingId' AND b.external_agency=NEW.data->>'ownerAgencyKey'
      AND b.region_code=NEW.data->>'regionCode');
  SELECT RAISE(ABORT,'membership_required') WHERE NOT EXISTS (
    SELECT 1 FROM membership_permissions m WHERE m.id=NEW.actor_id AND m.dealership_id=NEW.dealership_id
      AND (m.can_manage OR m.id=NEW.data->>'assignedId')
  );
  SELECT RAISE(ABORT,'invalid_assignee') WHERE NEW.data->>'assignedId' IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM active_memberships a WHERE a.id=NEW.data->>'assignedId'
      AND a.dealership_id=NEW.dealership_id AND a.role='dealer');
  -- Retrying a closed presentation with another source ID must not silently reopen it.
  SELECT RAISE(ABORT,'closed_presentation') WHERE EXISTS (
    SELECT 1 FROM partner_listings l JOIN inventory_stock s ON s.listing_id=l.listing_id
    WHERE l.plate_key=NEW.data->>'plate' AND s.presentation=NEW.data->>'presentation' AND l.state='retired'
  );
  INSERT INTO partner_listings(listing_id,dealership_id,assigned_id,region_code,plate_key,state)
  VALUES(NEW.listing_id,NEW.dealership_id,NEW.data->>'assignedId',NEW.data->>'regionCode',NEW.data->>'plate','submitted');
  INSERT INTO inventory_stock(listing_id,dealership_id,binding_id,external_id,presentation,trade,price_manwon,
    stock_state,confirmed_ms,until_ms)
  VALUES(NEW.listing_id,NEW.dealership_id,NEW.data->>'bindingId',NEW.data->>'externalId',NEW.data->>'presentation',
    NEW.data->>'trade',NEW.data->>'priceManwon','pending',NEW.recorded_ms,NEW.recorded_ms+(NEW.data->>'validityMs'));
END;

CREATE TRIGGER inventory_transition AFTER INSERT ON inventory_events WHEN NEW.action<>'register'
BEGIN
  SELECT RAISE(ABORT,'stock_unavailable') WHERE NOT EXISTS (
    SELECT 1 FROM partner_listings l JOIN inventory_stock s ON s.listing_id=l.listing_id
    WHERE l.listing_id=NEW.listing_id AND l.dealership_id=NEW.dealership_id AND l.state IN ('submitted','published')
      AND s.stock_state NOT IN ('sold','returned','withdrawn')
      AND (l.version=NEW.expected_version OR NEW.action IN ('sold','return','withdraw','block'))
  );
  SELECT RAISE(ABORT,'access_denied') WHERE NOT (
    (NEW.actor_kind='partner' AND NEW.action IN ('price','renew','reserve','sold','return','withdraw')
      AND EXISTS (SELECT 1 FROM listing_access a WHERE a.membership_id=NEW.actor_id
        AND a.dealership_id=NEW.dealership_id AND a.listing_id=NEW.listing_id))
    OR (NEW.actor_kind='reviewer' AND NEW.action IN ('approve','block','unblock')
      AND EXISTS (SELECT 1 FROM platform_permissions p WHERE p.id=NEW.actor_id AND p.can_review))
  );
  SELECT RAISE(ABORT,'invalid_binding') WHERE NEW.action IN ('approve','price','renew') AND NOT EXISTS (
    SELECT 1 FROM inventory_stock s JOIN inventory_enabled b ON b.id=s.binding_id
    JOIN partner_listings l ON l.listing_id=s.listing_id AND l.region_code=b.region_code
    WHERE s.listing_id=NEW.listing_id AND s.stock_state<>'blocked'
  );
  SELECT RAISE(ABORT,'cannot_release_hold') WHERE NEW.action='reserve'
    AND EXISTS (SELECT 1 FROM inventory_stock WHERE listing_id=NEW.listing_id AND stock_state='blocked');
  SELECT RAISE(ABORT,'cannot_release_hold') WHERE NEW.action='unblock'
    AND NOT EXISTS (SELECT 1 FROM inventory_stock WHERE listing_id=NEW.listing_id AND stock_state='blocked');
  SELECT RAISE(ABORT,'invalid_approval') WHERE NEW.action='approve' AND NOT EXISTS (
    SELECT 1 FROM inventory_stock s WHERE s.listing_id=NEW.listing_id
    AND s.stock_state='pending' AND s.until_ms>NEW.recorded_ms
    AND (s.vehicle_key IS NULL OR s.vehicle_key=NEW.data->>'vehicleKey')
    AND s.dealership_id=NEW.data->>'ownerId'
  );

  INSERT INTO inventory_vehicles(vehicle_key,first_verified_ms)
    SELECT NEW.data->>'vehicleKey',NEW.recorded_ms WHERE NEW.action='approve'
    ON CONFLICT(vehicle_key) DO NOTHING;
  UPDATE partner_listings SET version=version+1, state=CASE
      WHEN NEW.action IN ('sold','return','withdraw') THEN 'retired'
      WHEN NEW.action='approve' THEN 'published' ELSE state END
    WHERE listing_id=NEW.listing_id;
  UPDATE inventory_stock SET
    stock_state=CASE NEW.action
      WHEN 'sold' THEN 'sold' WHEN 'return' THEN 'returned' WHEN 'withdraw' THEN 'withdrawn'
      WHEN 'approve' THEN 'available' WHEN 'block' THEN 'blocked' WHEN 'unblock' THEN 'pending' WHEN 'reserve' THEN 'reserved'
      WHEN 'price' THEN CASE WHEN stock_state='reserved' THEN 'reserved' ELSE 'pending' END
      WHEN 'renew' THEN 'pending' END,
    price_manwon=CASE WHEN NEW.action='price' THEN NEW.data->>'priceManwon' ELSE price_manwon END,
    confirmed_ms=CASE WHEN NEW.action='renew' THEN NEW.recorded_ms ELSE confirmed_ms END,
    until_ms=CASE WHEN NEW.action='renew' THEN NEW.recorded_ms+(NEW.data->>'validityMs') ELSE until_ms END,
    vehicle_key=CASE WHEN NEW.action='approve' THEN NEW.data->>'vehicleKey' ELSE vehicle_key END,
    ownership_ref=CASE WHEN NEW.action='approve' THEN NEW.data->>'ownershipRef' ELSE ownership_ref END,
    rights_ref=CASE WHEN NEW.action='approve' THEN NEW.data->>'rightsRef' ELSE rights_ref END,
    approved_by=CASE WHEN NEW.action='approve' THEN NEW.actor_id ELSE approved_by END,
    approved_version=CASE WHEN NEW.action='approve' THEN NEW.expected_version+1 ELSE approved_version END
    WHERE listing_id=NEW.listing_id;
  SELECT RAISE(ABORT,'publication_blocked') WHERE NEW.action='approve'
    AND NOT EXISTS (SELECT 1 FROM inventory_public WHERE listing_id=NEW.listing_id);
END;

CREATE TRIGGER inventory_release_complete BEFORE INSERT ON inventory_legacy_head
BEGIN
  SELECT RAISE(ABORT,'partial_release') WHERE
    NEW.expires_ms <= unixepoch('subsec')*1000 OR NEW.expected_count <> (SELECT count(*) FROM inventory_legacy_plates WHERE release_id=NEW.release_id);
END;

CREATE TRIGGER inventory_release_immutable BEFORE UPDATE ON inventory_legacy_head
BEGIN
  SELECT RAISE(ABORT,'replace_head_atomically');
END;

CREATE TRIGGER inventory_plate_add BEFORE INSERT ON inventory_legacy_plates
WHEN EXISTS (SELECT 1 FROM inventory_legacy_head WHERE release_id=NEW.release_id)
BEGIN
  SELECT RAISE(ABORT,'current_release');
END;

CREATE TRIGGER inventory_plate_lock BEFORE DELETE ON inventory_legacy_plates
WHEN EXISTS (SELECT 1 FROM inventory_legacy_head WHERE release_id=OLD.release_id)
BEGIN
  SELECT RAISE(ABORT,'current_release');
END;

CREATE TRIGGER inventory_plate_fixed BEFORE UPDATE ON inventory_legacy_plates
BEGIN
  SELECT RAISE(ABORT,'immutable_plate');
END;

CREATE TRIGGER inventory_binding_disable_only BEFORE UPDATE ON inventory_bindings
WHEN OLD.revoked_ms IS NOT NULL OR NEW.revoked_ms IS NULL OR NEW.revoked_by IS NULL
  OR OLD.id<>NEW.id OR OLD.dealership_id<>NEW.dealership_id OR OLD.source<>NEW.source
  OR OLD.external_agency<>NEW.external_agency OR OLD.evidence_ref<>NEW.evidence_ref
  OR OLD.contact_ref<>NEW.contact_ref OR OLD.verified_by<>NEW.verified_by OR OLD.expires_ms<>NEW.expires_ms
BEGIN
  SELECT RAISE(ABORT,'immutable_binding');
END;
