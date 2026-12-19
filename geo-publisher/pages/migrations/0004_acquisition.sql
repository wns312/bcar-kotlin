-- Historical visits retain their original classification without inventing evidence.
ALTER TABLE visits ADD COLUMN source_tag TEXT;
ALTER TABLE visits ADD COLUMN medium_tag TEXT;
ALTER TABLE visits ADD COLUMN referrer_host TEXT;
ALTER TABLE visits ADD COLUMN signal TEXT CHECK (signal IN ('utm', 'ad', 'referral', 'direct'));
