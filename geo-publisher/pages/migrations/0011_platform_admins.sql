CREATE TABLE platform_admin_grants (
  id TEXT PRIMARY KEY,
  issuer TEXT NOT NULL,
  email TEXT NOT NULL COLLATE NOCASE,
  display_name TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0,1)),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  issued_by TEXT NOT NULL REFERENCES platform_accounts(id),
  issued_at INTEGER NOT NULL,
  changed_by TEXT NOT NULL REFERENCES platform_accounts(id),
  changed_at INTEGER NOT NULL,
  reason TEXT NOT NULL CHECK (length(trim(reason)) BETWEEN 1 AND 200),
  UNIQUE (issuer, email)
) STRICT;

CREATE TABLE platform_admin_history (
  grant_id TEXT NOT NULL REFERENCES platform_admin_grants(id),
  version INTEGER NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('issue','suspend','restore')),
  actor_id TEXT NOT NULL REFERENCES platform_accounts(id),
  changed_at INTEGER NOT NULL,
  reason TEXT NOT NULL,
  PRIMARY KEY (grant_id, version)
) STRICT;

CREATE TRIGGER platform_admin_issue AFTER INSERT ON platform_admin_grants
BEGIN
  SELECT RAISE(ABORT, 'invalid_admin_issue') WHERE NEW.enabled <> 1 OR NEW.version <> 1
    OR NEW.issued_by <> NEW.changed_by OR NEW.issued_at <> NEW.changed_at
    OR EXISTS (SELECT 1 FROM platform_accounts WHERE id = NEW.id)
    OR NOT EXISTS (SELECT 1 FROM platform_permissions
      WHERE id = NEW.issued_by AND issuer = NEW.issuer AND can_manage_admins);
  INSERT INTO platform_admin_history VALUES (NEW.id, 1, 'issue', NEW.issued_by, NEW.issued_at, NEW.reason);
END;

CREATE TRIGGER platform_admin_link BEFORE INSERT ON platform_accounts
WHEN EXISTS (SELECT 1 FROM platform_admin_grants WHERE id = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'invalid_admin_link') WHERE NEW.role <> 'admin' OR NEW.state <> 'active'
    OR NOT EXISTS (SELECT 1 FROM platform_admin_grants WHERE id = NEW.id AND enabled = 1
      AND issuer = NEW.issuer AND issued_by = NEW.issued_by);
END;

CREATE TRIGGER platform_admin_change AFTER UPDATE ON platform_admin_grants
BEGIN
  SELECT RAISE(ABORT, 'invalid_admin_change') WHERE NEW.id <> OLD.id OR NEW.issuer <> OLD.issuer
    OR NEW.email <> OLD.email OR NEW.display_name <> OLD.display_name
    OR NEW.issued_by <> OLD.issued_by OR NEW.issued_at <> OLD.issued_at
    OR NEW.version <> OLD.version + 1 OR NEW.enabled = OLD.enabled
    OR NOT EXISTS (SELECT 1 FROM platform_permissions
      WHERE id = NEW.changed_by AND issuer = NEW.issuer AND can_manage_admins);
  UPDATE platform_accounts SET state = CASE NEW.enabled WHEN 1 THEN 'active' ELSE 'suspended' END
    WHERE id = NEW.id AND role = 'admin' AND issuer = NEW.issuer;
  DELETE FROM consultation_push_devices WHERE NEW.enabled = 0 AND actor IN (NEW.email, NEW.id);
  INSERT INTO platform_admin_history VALUES (NEW.id, NEW.version,
    CASE NEW.enabled WHEN 1 THEN 'restore' ELSE 'suspend' END, NEW.changed_by, NEW.changed_at, NEW.reason);
END;
