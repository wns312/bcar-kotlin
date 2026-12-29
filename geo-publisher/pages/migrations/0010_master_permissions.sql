DROP VIEW platform_permissions;

CREATE VIEW platform_permissions AS
SELECT id, issuer, subject,
       role = 'master' AS can_manage_admins,
       role IN ('master', 'admin') AS can_review
FROM platform_accounts
WHERE state = 'active';
