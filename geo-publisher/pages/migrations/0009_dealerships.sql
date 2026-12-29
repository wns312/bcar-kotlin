CREATE TABLE platform_accounts (
  id TEXT PRIMARY KEY,
  issuer TEXT NOT NULL,
  subject TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('master','admin')),
  state TEXT NOT NULL CHECK (state IN ('active','suspended','ended')),
  issued_by TEXT REFERENCES platform_accounts(id),
  UNIQUE (issuer, subject),
  CHECK ((role = 'master') = (issued_by IS NULL))
) STRICT;

CREATE VIEW platform_permissions AS
SELECT id, issuer, subject, role = 'master' AS can_manage_admins, role = 'admin' AS can_review
FROM platform_accounts WHERE state = 'active';

CREATE TRIGGER check_admin_issuer BEFORE INSERT ON platform_accounts
WHEN NEW.role = 'admin'
BEGIN
  SELECT RAISE(ABORT, 'master_required') WHERE NOT EXISTS (
    SELECT 1 FROM platform_permissions WHERE id = NEW.issued_by AND can_manage_admins
  );
END;

CREATE TRIGGER fixed_platform_identity BEFORE UPDATE ON platform_accounts
WHEN NEW.id <> OLD.id OR NEW.issuer <> OLD.issuer OR NEW.subject <> OLD.subject
  OR NEW.role <> OLD.role OR NEW.issued_by IS NOT OLD.issued_by OR OLD.state = 'ended'
BEGIN
  SELECT RAISE(ABORT, 'immutable_platform_identity');
END;

CREATE TRIGGER keep_active_master BEFORE UPDATE OF state ON platform_accounts
WHEN OLD.role = 'master' AND OLD.state = 'active' AND NEW.state <> 'active'
BEGIN
  SELECT RAISE(ABORT, 'last_master') WHERE NOT EXISTS (
    SELECT 1 FROM platform_permissions WHERE can_manage_admins AND id <> OLD.id
  );
END;

CREATE TRIGGER keep_platform_history BEFORE DELETE ON platform_accounts
BEGIN
  SELECT RAISE(ABORT, 'immutable_platform_identity');
END;

CREATE TABLE partner_users (
  id TEXT PRIMARY KEY,
  state TEXT NOT NULL CHECK (state IN ('active','suspended','closed'))
) STRICT;

CREATE TABLE dealerships (
  id TEXT PRIMARY KEY,
  authority TEXT NOT NULL,
  registration TEXT NOT NULL,
  region_code TEXT NOT NULL CHECK (region_code GLOB '[0-9][0-9][0-9][0-9][0-9]'),
  state TEXT NOT NULL CHECK (state IN ('pending','active','suspended','closed')),
  UNIQUE (authority, registration)
) STRICT;

CREATE INDEX active_shops_by_region ON dealerships(region_code) WHERE state = 'active';

CREATE TABLE dealership_memberships (
  id TEXT PRIMARY KEY,
  dealership_id TEXT NOT NULL REFERENCES dealerships(id),
  user_id TEXT NOT NULL REFERENCES partner_users(id),
  role TEXT NOT NULL CHECK (role IN ('owner','dealer')),
  state TEXT NOT NULL CHECK (state IN ('pending','active','suspended','rejected','ended')),
  verified_by TEXT REFERENCES platform_accounts(id),
  accepted_by TEXT,
  valid_until_ms INTEGER,
  UNIQUE (dealership_id, id),
  FOREIGN KEY (dealership_id, accepted_by) REFERENCES dealership_memberships(dealership_id, id),
  CHECK (state <> 'active' OR (verified_by IS NOT NULL AND
         (role = 'owner' OR accepted_by IS NOT NULL)))
) STRICT;

CREATE INDEX memberships_by_user ON dealership_memberships(user_id);

CREATE UNIQUE INDEX current_membership ON dealership_memberships(dealership_id, user_id, role)
  WHERE state IN ('pending','active','suspended');

CREATE UNIQUE INDEX one_active_dealer ON dealership_memberships(user_id)
  WHERE state = 'active' AND role = 'dealer';

CREATE UNIQUE INDEX one_active_owner ON dealership_memberships(dealership_id)
  WHERE state = 'active' AND role = 'owner';

CREATE VIEW active_memberships AS
SELECT m.id, m.dealership_id, m.user_id, m.role
FROM dealership_memberships m
JOIN partner_users u ON u.id = m.user_id
JOIN dealerships d ON d.id = m.dealership_id
WHERE u.state = 'active' AND d.state = 'active' AND m.state = 'active'
  AND (m.valid_until_ms IS NULL OR m.valid_until_ms > unixepoch('subsec') * 1000);

CREATE TRIGGER fixed_membership BEFORE UPDATE ON dealership_memberships
WHEN NEW.id <> OLD.id OR NEW.dealership_id <> OLD.dealership_id OR NEW.user_id <> OLD.user_id
  OR NEW.role <> OLD.role OR OLD.state IN ('ended','rejected')
BEGIN
  SELECT RAISE(ABORT, 'immutable_membership');
END;

CREATE TRIGGER start_pending BEFORE INSERT ON dealership_memberships
WHEN NEW.state <> 'pending'
BEGIN
  SELECT RAISE(ABORT, 'start_pending');
END;

CREATE TRIGGER check_platform_review BEFORE UPDATE OF state, verified_by ON dealership_memberships
WHEN NEW.state = 'active' AND NEW.verified_by IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'active_admin_required') WHERE NOT EXISTS (
    SELECT 1 FROM platform_permissions WHERE id = NEW.verified_by AND can_review
  );
END;

CREATE TABLE manager_grants (
  id INTEGER PRIMARY KEY,
  dealership_id TEXT NOT NULL,
  dealer_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  granted_at_ms INTEGER NOT NULL DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER)),
  ended_at_ms INTEGER,
  end_reason TEXT CHECK (end_reason IN ('revoked','membership','account','dealership')),
  FOREIGN KEY (dealership_id, dealer_id) REFERENCES dealership_memberships(dealership_id, id),
  FOREIGN KEY (dealership_id, owner_id) REFERENCES dealership_memberships(dealership_id, id),
  CHECK ((ended_at_ms IS NULL) = (end_reason IS NULL)),
  CHECK (ended_at_ms >= granted_at_ms)
) STRICT;

CREATE UNIQUE INDEX one_open_grant ON manager_grants(dealer_id) WHERE ended_at_ms IS NULL;

CREATE INDEX grants_by_owner ON manager_grants(owner_id) WHERE ended_at_ms IS NULL;

CREATE TRIGGER check_manager_grant BEFORE INSERT ON manager_grants
BEGIN
  SELECT RAISE(ABORT, 'invalid_delegation') WHERE NEW.ended_at_ms IS NOT NULL OR NOT EXISTS (
    SELECT 1 FROM active_memberships o JOIN active_memberships d ON d.dealership_id = o.dealership_id
    WHERE o.id = NEW.owner_id AND o.dealership_id = NEW.dealership_id AND o.role = 'owner'
      AND d.id = NEW.dealer_id AND d.role = 'dealer' AND d.user_id <> o.user_id
  );
END;

CREATE TRIGGER close_grant_only BEFORE UPDATE ON manager_grants
WHEN NEW.id <> OLD.id OR NEW.dealership_id <> OLD.dealership_id OR NEW.dealer_id <> OLD.dealer_id
  OR NEW.owner_id <> OLD.owner_id OR NEW.granted_at_ms <> OLD.granted_at_ms
  OR OLD.ended_at_ms IS NOT NULL OR NEW.ended_at_ms IS NULL
BEGIN
  SELECT RAISE(ABORT, 'immutable_grant');
END;

CREATE TRIGGER keep_grant_history BEFORE DELETE ON manager_grants
BEGIN
  SELECT RAISE(ABORT, 'immutable_grant');
END;

CREATE VIEW membership_permissions AS
SELECT a.*, (a.role = 'owner' OR EXISTS (
  SELECT 1 FROM manager_grants g JOIN active_memberships o ON o.id = g.owner_id
  WHERE g.dealer_id = a.id AND g.dealership_id = a.dealership_id
    AND g.ended_at_ms IS NULL AND o.role = 'owner'
)) AS can_manage
FROM active_memberships a;

CREATE TABLE partner_sessions (
  digest TEXT PRIMARY KEY,
  membership_id TEXT NOT NULL REFERENCES dealership_memberships(id),
  verified_at_ms INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  CHECK (expires_at_ms > verified_at_ms AND expires_at_ms <= verified_at_ms + 43200000)
) STRICT;

CREATE INDEX sessions_by_membership ON partner_sessions(membership_id);

CREATE INDEX sessions_by_expiry ON partner_sessions(expires_at_ms);

CREATE VIEW active_partner_sessions AS
SELECT s.digest, s.verified_at_ms, m.id AS membership_id, m.dealership_id, m.user_id, m.role, m.can_manage
FROM partner_sessions s JOIN membership_permissions m ON m.id = s.membership_id
WHERE s.expires_at_ms > unixepoch('subsec') * 1000;

CREATE TRIGGER close_membership_grants AFTER UPDATE OF state, valid_until_ms ON dealership_memberships
WHEN OLD.state = 'active' AND (NEW.state <> 'active'
  OR OLD.valid_until_ms <= unixepoch('subsec') * 1000 OR NEW.valid_until_ms <= unixepoch('subsec') * 1000)
BEGIN
  DELETE FROM partner_sessions WHERE membership_id = OLD.id;
  UPDATE manager_grants SET ended_at_ms = CAST(unixepoch('subsec') * 1000 AS INTEGER), end_reason = 'membership'
  WHERE ended_at_ms IS NULL AND (owner_id = OLD.id OR dealer_id = OLD.id);
END;

CREATE TRIGGER close_account_grants AFTER UPDATE OF state ON partner_users
WHEN NEW.state <> 'active'
BEGIN
  DELETE FROM partner_sessions WHERE membership_id IN (SELECT id FROM dealership_memberships WHERE user_id = OLD.id);
  UPDATE manager_grants SET ended_at_ms = CAST(unixepoch('subsec') * 1000 AS INTEGER), end_reason = 'account'
  WHERE ended_at_ms IS NULL AND (owner_id IN (SELECT id FROM dealership_memberships WHERE user_id = OLD.id)
    OR dealer_id IN (SELECT id FROM dealership_memberships WHERE user_id = OLD.id));
END;

CREATE TRIGGER close_dealership_grants AFTER UPDATE OF state ON dealerships
WHEN NEW.state <> 'active'
BEGIN
  DELETE FROM partner_sessions WHERE membership_id IN (SELECT id FROM dealership_memberships WHERE dealership_id = OLD.id);
  UPDATE manager_grants SET ended_at_ms = CAST(unixepoch('subsec') * 1000 AS INTEGER), end_reason = 'dealership'
  WHERE ended_at_ms IS NULL AND dealership_id = OLD.id;
END;

CREATE TRIGGER check_dealer_approval BEFORE UPDATE OF state ON dealership_memberships
WHEN NEW.role = 'dealer' AND NEW.state = 'active' AND OLD.state <> 'active'
BEGIN
  SELECT RAISE(ABORT, 'shop_approval_required') WHERE NOT EXISTS (
    SELECT 1 FROM membership_permissions a
    WHERE a.id = NEW.accepted_by AND a.dealership_id = NEW.dealership_id
      AND a.can_manage AND a.user_id <> NEW.user_id
  );
END;

CREATE TABLE partner_listings (
  listing_id TEXT PRIMARY KEY,
  dealership_id TEXT NOT NULL REFERENCES dealerships(id),
  assigned_id TEXT,
  region_code TEXT NOT NULL CHECK (region_code GLOB '[0-9][0-9][0-9][0-9][0-9]'),
  plate_key TEXT NOT NULL CHECK (
    substr(plate_key, -5) GLOB '[가-힣][0-9][0-9][0-9][0-9]' AND (
      substr(plate_key, 1, length(plate_key)-5) GLOB '[0-9][0-9]' OR
      substr(plate_key, 1, length(plate_key)-5) GLOB '[0-9][0-9][0-9]' OR
      substr(plate_key, 1, length(plate_key)-5) GLOB '[가-힣][가-힣][0-9][0-9]' OR
      substr(plate_key, 1, length(plate_key)-5) GLOB '[가-힣][가-힣][0-9][0-9][0-9]'
    )
  ),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  state TEXT NOT NULL CHECK (state IN ('draft','submitted','published','retired')),
  UNIQUE (dealership_id, listing_id),
  FOREIGN KEY (dealership_id, assigned_id) REFERENCES dealership_memberships(dealership_id, id)
) STRICT;

CREATE INDEX assigned_listings ON partner_listings(dealership_id, assigned_id, listing_id);

CREATE INDEX published_by_region ON partner_listings(region_code) WHERE state = 'published';

CREATE UNIQUE INDEX one_active_plate ON partner_listings(plate_key)
  WHERE state IN ('submitted','published');

CREATE VIEW listing_access AS
SELECT a.user_id, a.id AS membership_id, a.dealership_id, l.listing_id, a.can_manage
FROM membership_permissions a JOIN partner_listings l ON l.dealership_id = a.dealership_id
WHERE a.can_manage OR l.assigned_id = a.id;

CREATE TRIGGER fixed_listing BEFORE UPDATE OF dealership_id, listing_id, plate_key ON partner_listings
BEGIN
  SELECT RAISE(ABORT, 'immutable_listing');
END;

CREATE TRIGGER check_listing_transition BEFORE UPDATE OF state ON partner_listings
WHEN (OLD.state = 'retired' AND NEW.state <> 'retired')
  OR (OLD.state = 'published' AND NEW.state NOT IN ('published','retired'))
BEGIN
  SELECT RAISE(ABORT, 'invalid_listing_transition');
END;

CREATE TABLE dealership_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  require_mapping INTEGER NOT NULL CHECK (require_mapping IN (0,1))
) STRICT;
INSERT INTO dealership_settings (id, require_mapping) VALUES (1, 0);

CREATE TABLE consultation_scope (
  consultation_id INTEGER PRIMARY KEY,
  listing_id TEXT NOT NULL,
  dealership_id TEXT NOT NULL,
  assigned_id TEXT,
  FOREIGN KEY (consultation_id) REFERENCES consultations(id) ON DELETE CASCADE,
  FOREIGN KEY (dealership_id, listing_id) REFERENCES partner_listings(dealership_id, listing_id),
  FOREIGN KEY (dealership_id, assigned_id) REFERENCES dealership_memberships(dealership_id, id)
) STRICT;

CREATE INDEX dealership_inbox ON consultation_scope(dealership_id, consultation_id DESC);

CREATE INDEX dealer_inbox ON consultation_scope(dealership_id, assigned_id, consultation_id DESC);

CREATE TRIGGER match_consultation BEFORE INSERT ON consultation_scope
BEGIN
  SELECT RAISE(ABORT, 'listing_mismatch') WHERE NOT EXISTS (
    SELECT 1 FROM consultations WHERE id = NEW.consultation_id AND listing_id = NEW.listing_id
  );
END;

CREATE TRIGGER fixed_receipt_listing BEFORE UPDATE OF listing_id ON consultations
WHEN EXISTS (SELECT 1 FROM consultation_scope WHERE consultation_id = OLD.id)
BEGIN
  SELECT RAISE(ABORT, 'immutable_consultation');
END;

CREATE TRIGGER fixed_consultation BEFORE UPDATE OF consultation_id, listing_id, dealership_id ON consultation_scope
BEGIN
  SELECT RAISE(ABORT, 'immutable_consultation');
END;

CREATE TRIGGER route_consultation AFTER INSERT ON consultations
WHEN EXISTS (SELECT 1 FROM partner_listings WHERE listing_id = NEW.listing_id)
  OR NOT EXISTS (SELECT 1 FROM dealership_settings WHERE id = 1 AND require_mapping = 0)
BEGIN
  INSERT INTO consultation_scope (consultation_id, listing_id, dealership_id, assigned_id)
  SELECT NEW.id, l.listing_id, l.dealership_id, a.id
  FROM partner_listings l JOIN dealerships d ON d.id = l.dealership_id
  LEFT JOIN active_memberships a ON a.dealership_id = l.dealership_id
    AND a.id = l.assigned_id AND a.role = 'dealer'
  WHERE l.listing_id = NEW.listing_id AND l.state = 'published' AND d.state = 'active';
  SELECT RAISE(ABORT, 'listing_unavailable') WHERE NOT EXISTS (
    SELECT 1 FROM consultation_scope WHERE consultation_id = NEW.id
  );
END;

CREATE VIEW consultation_access AS
SELECT a.user_id, a.id AS membership_id, a.dealership_id, s.consultation_id
FROM membership_permissions a JOIN consultation_scope s ON s.dealership_id = a.dealership_id
WHERE a.can_manage OR s.assigned_id = a.id;

CREATE VIEW legacy_consultations AS
SELECT c.* FROM consultations c
WHERE NOT EXISTS (SELECT 1 FROM consultation_scope WHERE consultation_id = c.id);
