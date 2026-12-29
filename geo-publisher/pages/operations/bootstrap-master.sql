-- Bind the verified Access issuer and subject once on a new database.
INSERT INTO platform_accounts (id, issuer, subject, role, state, issued_by)
SELECT 'platform:' || lower(hex(randomblob(16))), issuer, subject, 'master', 'active', NULL
FROM (SELECT ? AS issuer, ? AS subject)
WHERE NOT EXISTS (SELECT 1 FROM platform_accounts)
  AND issuer GLOB 'https://?*.cloudflareaccess.com'
  AND substr(issuer, 9, length(issuer)-length('https://.cloudflareaccess.com')) NOT GLOB '*[^a-z0-9-]*'
  AND subject GLOB '????????-????-????-????-????????????'
  AND length(replace(subject, '-', '')) = 32
  AND subject NOT GLOB '*[^a-fA-F0-9-]*'
RETURNING id, role, state;
