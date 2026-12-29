-- Install only for the SMS-enabled inbox. Do not enqueue historical inquiries.
CREATE TABLE IF NOT EXISTS consultation_sms (
  consultation_id INTEGER NOT NULL REFERENCES consultations(id) ON DELETE CASCADE,
  recipient INTEGER NOT NULL CHECK (recipient IN (1,2)),
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','sending','accepted','failed','unknown')),
  batch TEXT,
  attempted_at INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (consultation_id, recipient)
) STRICT;
CREATE INDEX IF NOT EXISTS consultation_sms_due ON consultation_sms (recipient, state, attempted_at);
CREATE INDEX IF NOT EXISTS consultation_sms_batch ON consultation_sms (batch) WHERE batch IS NOT NULL;

DROP TRIGGER IF EXISTS consultation_sms_received;
CREATE TRIGGER consultation_sms_received AFTER INSERT ON consultations
WHEN NOT EXISTS (SELECT 1 FROM partner_listings WHERE listing_id=NEW.listing_id)
BEGIN
  INSERT INTO consultation_sms (consultation_id, recipient) VALUES (NEW.id,1), (NEW.id,2);
END;
