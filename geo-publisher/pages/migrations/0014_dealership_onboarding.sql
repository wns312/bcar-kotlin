-- Only a dedicated, verified Access application can link a person to this directory.
-- Existing partner_users, staff accounts and administrators are never matched by email.
CREATE TABLE partner_identities (
  id TEXT PRIMARY KEY REFERENCES partner_users(id),
  issuer TEXT NOT NULL,
  subject TEXT NOT NULL,
  email TEXT NOT NULL COLLATE NOCASE,
  UNIQUE(issuer,subject),
  UNIQUE(issuer,email)
) STRICT;

CREATE TRIGGER partner_identity_start BEFORE INSERT ON partner_identities
BEGIN
  INSERT INTO partner_users VALUES(NEW.id,'active');
END;

CREATE TRIGGER partner_identity_fixed BEFORE UPDATE ON partner_identities
BEGIN
  SELECT RAISE(ABORT,'immutable_identity');
END;

-- A pending application is not a dealership or a membership. The approved
-- application ID becomes its membership ID, distinct from the person and shop.
CREATE TABLE partner_applications (
  id TEXT PRIMARY KEY,
  shop_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK(role IN ('owner','dealer')),
  issuer TEXT NOT NULL,
  email TEXT NOT NULL COLLATE NOCASE,
  user_id TEXT REFERENCES partner_identities(id),
  applicant TEXT,
  shop_name TEXT,
  region TEXT,
  business_no TEXT,
  authority TEXT,
  registration TEXT,
  invited_by TEXT REFERENCES dealership_memberships(id),
  state TEXT NOT NULL CHECK(state IN ('invited','pending','active','rejected','cancelled','suspended','ended')),
  version INTEGER NOT NULL DEFAULT 1 CHECK(version>=1),
  created_ms INTEGER NOT NULL,
  changed_ms INTEGER NOT NULL,
  actor_kind TEXT NOT NULL CHECK(actor_kind IN ('applicant','owner','reviewer')),
  actor_id TEXT NOT NULL,
  reason TEXT NOT NULL CHECK(length(reason) BETWEEN 1 AND 200),
  business_ref TEXT,
  registration_ref TEXT,
  identity_ref TEXT,
  CHECK((role='owner' AND invited_by IS NULL AND length(shop_name)>0 AND shop_name IS NOT NULL
    AND region IS NOT NULL AND region GLOB '[1-9][0-9][0-9][0-9][0-9]' AND region NOT LIKE '4111%'
    AND business_no IS NOT NULL AND length(business_no)=10 AND business_no NOT GLOB '*[^0-9]*'
    AND authority IS NOT NULL AND registration IS NOT NULL)
    OR (role='dealer' AND invited_by IS NOT NULL AND shop_name IS NULL AND region IS NULL
      AND business_no IS NULL AND authority IS NULL AND registration IS NULL)),
  CHECK(state IN ('invited','cancelled') OR (user_id IS NOT NULL AND applicant IS NOT NULL)),
  CHECK(state<>'active' OR (identity_ref IS NOT NULL AND
    (role='dealer' OR (business_ref IS NOT NULL AND registration_ref IS NOT NULL))))
) STRICT;

CREATE UNIQUE INDEX one_owner_application ON partner_applications(user_id,authority,registration)
  WHERE role='owner' AND state IN ('pending','active','suspended');
CREATE UNIQUE INDEX one_verified_business ON partner_applications(business_no)
  WHERE role='owner' AND state IN ('active','suspended');
CREATE UNIQUE INDEX one_dealer_application ON partner_applications(shop_id,email)
  WHERE role='dealer' AND state IN ('invited','pending','active','suspended');
CREATE INDEX partner_invitations ON partner_applications(issuer,email,changed_ms);
CREATE INDEX partner_review_queue ON partner_applications(state,changed_ms);
CREATE INDEX partner_shop_members ON partner_applications(shop_id,role,state);

CREATE TABLE partner_application_history (
  application_id TEXT NOT NULL REFERENCES partner_applications(id),
  version INTEGER NOT NULL,
  state TEXT NOT NULL,
  changed_ms INTEGER NOT NULL,
  actor_kind TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  PRIMARY KEY(application_id,version)
) STRICT;

CREATE TRIGGER partner_history_fixed BEFORE UPDATE ON partner_application_history
BEGIN
  SELECT RAISE(ABORT,'immutable_history');
END;

CREATE TRIGGER partner_history_kept BEFORE DELETE ON partner_application_history
BEGIN
  SELECT RAISE(ABORT,'immutable_history');
END;

CREATE TRIGGER partner_start AFTER INSERT ON partner_applications
BEGIN
  SELECT RAISE(ABORT,'invalid_application') WHERE NEW.version<>1 OR NEW.created_ms<>NEW.changed_ms
    OR NOT ((NEW.role='owner' AND NEW.state='pending' AND NEW.actor_kind='applicant'
      AND NEW.actor_id=NEW.user_id AND EXISTS (
        SELECT 1 FROM partner_identities i JOIN partner_users u ON u.id=i.id
        WHERE i.id=NEW.user_id AND u.state='active' AND i.issuer=NEW.issuer AND i.email=NEW.email))
      OR (NEW.role='dealer' AND NEW.state='invited' AND NEW.actor_kind='owner'
        AND NEW.actor_id=NEW.invited_by AND NEW.user_id IS NULL AND EXISTS (
          SELECT 1 FROM active_memberships o JOIN partner_identities i ON i.id=o.user_id
          WHERE o.id=NEW.invited_by AND o.role='owner' AND o.dealership_id=NEW.shop_id
            AND i.issuer=NEW.issuer AND i.email<>NEW.email)));
  INSERT INTO partner_application_history VALUES
    (NEW.id,NEW.version,NEW.state,NEW.changed_ms,NEW.actor_kind,NEW.actor_id,NEW.reason);
END;

-- The transition, its audit row, the dealership and membership writes all
-- run in one statement. Any conflict rolls back the complete transition.
CREATE TRIGGER partner_transition AFTER UPDATE ON partner_applications
BEGIN
  SELECT RAISE(ABORT,'immutable_application') WHERE NEW.id<>OLD.id OR NEW.shop_id<>OLD.shop_id
    OR NEW.role<>OLD.role OR NEW.invited_by IS NOT OLD.invited_by OR NEW.created_ms<>OLD.created_ms
    OR NEW.issuer<>OLD.issuer OR NEW.email<>OLD.email OR NEW.version<>OLD.version+1
    OR NEW.changed_ms<OLD.changed_ms OR NEW.business_no IS NOT OLD.business_no
    OR NEW.authority IS NOT OLD.authority OR NEW.registration IS NOT OLD.registration
    OR NEW.region IS NOT OLD.region OR NEW.shop_name IS NOT OLD.shop_name
    OR (OLD.state<>'invited' AND (NEW.user_id IS NOT OLD.user_id OR NEW.applicant IS NOT OLD.applicant))
    OR (OLD.state<>'pending' AND (NEW.business_ref IS NOT OLD.business_ref
      OR NEW.registration_ref IS NOT OLD.registration_ref OR NEW.identity_ref IS NOT OLD.identity_ref));

  SELECT RAISE(ABORT,'invalid_transition') WHERE NOT COALESCE((
    (NEW.actor_kind='applicant' AND OLD.state='invited' AND NEW.state='pending'
      AND NEW.user_id=NEW.actor_id AND EXISTS (
        SELECT 1 FROM partner_identities i JOIN partner_users u ON i.id=u.id
        JOIN active_memberships o ON o.id=NEW.invited_by AND o.dealership_id=NEW.shop_id
        WHERE i.id=NEW.user_id AND i.issuer=NEW.issuer AND i.email=NEW.email AND u.state='active'
          AND o.role='owner' AND o.user_id<>i.id))
    OR (NEW.actor_kind='owner' AND NEW.role='dealer' AND NEW.invited_by=NEW.actor_id
      AND EXISTS (SELECT 1 FROM active_memberships o WHERE o.id=NEW.invited_by
        AND o.dealership_id=NEW.shop_id AND o.role='owner')
      AND ((OLD.state IN ('invited','pending') AND NEW.state='cancelled')
        OR (OLD.state IN ('active','suspended') AND NEW.state='ended')))
    OR (NEW.actor_kind='reviewer' AND EXISTS (
        SELECT 1 FROM platform_permissions p WHERE p.id=NEW.actor_id AND p.can_review)
      AND ((OLD.state='pending' AND NEW.state IN ('active','rejected'))
        OR (OLD.state='active' AND NEW.state='suspended')
        OR (OLD.state='suspended' AND NEW.state='active')))),0);

  SELECT RAISE(ABORT,'account_inactive') WHERE NEW.state='active' AND NOT EXISTS (
    SELECT 1 FROM partner_users WHERE id=NEW.user_id AND state='active');
  INSERT INTO dealerships(id,authority,registration,region_code,state)
    SELECT NEW.shop_id,NEW.authority,NEW.registration,NEW.region,'active'
    WHERE NEW.role='owner' AND OLD.state='pending' AND NEW.state='active';
  INSERT INTO dealership_memberships(id,dealership_id,user_id,role,state)
    SELECT NEW.id,NEW.shop_id,NEW.user_id,NEW.role,'pending'
    WHERE OLD.state='pending' AND NEW.state='active';
  UPDATE dealerships SET state=NEW.state
    WHERE id=NEW.shop_id AND NEW.role='owner' AND OLD.state IN ('active','suspended') AND state=OLD.state;
  SELECT RAISE(ABORT,'shop_changed') WHERE NEW.role='owner' AND OLD.state IN ('active','suspended')
    AND changes()<>1;
  UPDATE dealership_memberships SET state=NEW.state,
    verified_by=CASE WHEN NEW.state='active' THEN NEW.actor_id ELSE verified_by END,
    accepted_by=NEW.invited_by
    WHERE id=NEW.id AND dealership_id=NEW.shop_id AND user_id=NEW.user_id AND state=OLD.state
      AND NEW.state IN ('active','suspended','ended');
  SELECT RAISE(ABORT,'member_changed') WHERE NEW.state IN ('active','suspended','ended') AND changes()<>1;
  INSERT INTO partner_application_history VALUES
    (NEW.id,NEW.version,NEW.state,NEW.changed_ms,NEW.actor_kind,NEW.actor_id,NEW.reason);
END;

-- A suspension followed by a restoration must not revive an older Access assertion.
CREATE TRIGGER partner_session_fresh BEFORE INSERT ON partner_sessions
WHEN EXISTS(SELECT 1 FROM partner_applications WHERE id=NEW.membership_id)
BEGIN
  SELECT RAISE(ABORT,'reauth_required') WHERE NOT EXISTS (
    SELECT 1 FROM partner_applications a JOIN partner_applications o ON o.shop_id=a.shop_id AND o.role='owner'
    WHERE a.id=NEW.membership_id AND a.state='active' AND o.state='active'
      AND max(a.changed_ms,o.changed_ms)<=NEW.verified_at_ms
  );
END;
